import { createHash } from 'node:crypto';
import type { CourseState, InteractionInstance, InteractionType, RunStage } from '@cqa/shared';
import { type NewUnit, type QaStore, finalStage, isCountingUnit, isPrimaryUnit, summarizeCoverage, unitForState, unitId } from '@cqa/core';
import type { CandidateAction } from './adapters/generic-html.js';

/**
 * Writes what the worker is really doing into the durable run record: stage, the current unit, discovered and visited
 * units, detected interactions, and a heartbeat. The interface only ever shows what is stored here, so a refresh, a
 * reconnect or a second browser sees the same run.
 */
export class RunRecorder {
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private launchUnitId: string | undefined;
  /** Storyline slides (by source id) no other slide leads to: a learner reaches them only from the menu. */
  readonly menuOnly = new Set<string>();
  private finalized = false;

  constructor(
    private readonly qa: QaStore,
    readonly runId: string,
  ) {}

  begin(): void {
    this.qa.ensureProgress(this.runId, 'queued');
    this.qa.touchHeartbeat(this.runId);
    this.heartbeatTimer = setInterval(() => {
      try {
        this.qa.touchHeartbeat(this.runId);
      } catch {
        /* the database may already be closed during shutdown */
      }
    }, 1_000);
    this.heartbeatTimer.unref?.();
  }

  stop(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
  }

  stage(stage: RunStage, activity?: string): void {
    if (this.finalized) return;
    this.qa.setStage(this.runId, stage, activity);
    this.qa.appendEvent(this.runId, 'stage_changed', { stage, activity });
  }

  note(text: string): void {
    this.qa.appendEvent(this.runId, 'note', { text });
  }

  /** Units known before any browser visit (package manifest, authoring export). */
  seedUnits(units: NewUnit[], launchUnitId?: string): void {
    this.launchUnitId = launchUnitId;
    if (units.length === 0) return;
    const { added, revision } = this.qa.addUnits(this.runId, units);
    for (const u of added) this.qa.appendEvent(this.runId, 'unit_discovered', { unitId: u.id, title: u.title, kind: u.kind, source: u.source, revision });
    this.qa.recount(this.runId);
  }

  /** A browser is showing this state. Records the visit against the unit the state belongs to. */
  stateReached(state: CourseState, via?: 'natural' | 'assisted'): void {
    const known = this.qa.listUnits(this.runId);
    const hit = unitForState(state, known);
    let unitId = hit.existingId;
    if (!unitId && hit.unit) {
      const unit = { ...hit.unit, parentId: this.launchUnitId };
      const { added, revision } = this.qa.addUnits(this.runId, [unit]);
      unitId = unit.id;
      for (const u of added) this.qa.appendEvent(this.runId, 'unit_discovered', { unitId: u.id, title: u.title, kind: u.kind, source: u.source, revision });
    }
    if (!unitId) return;
    this.qa.markVisited(this.runId, unitId, state.id, via);
    const unit = this.qa.getUnit(this.runId, unitId);
    this.qa.appendEvent(this.runId, 'unit_entered', { unitId, title: unit?.title, stateId: state.id, depth: state.depth, url: state.url });
    this.qa.setActivity(this.runId, `Checking ${unit?.title ?? 'a screen'}`, { unitId });
    this.qa.recount(this.runId);
  }

  /** Rise blocks a browser scrolled into view on this state. Only blocks the course lists are recorded; seen is not tested. */
  blocksSeen(blockIds: readonly string[], stateId: string): void {
    let changed = false;
    for (const id of blockIds) changed = this.qa.markVisited(this.runId, unitId('block', id), stateId) || changed;
    if (changed) this.qa.recount(this.runId);
  }

  /** The unit the most recent state belongs to, so later checks can be attached to it. */
  unitOf(state: CourseState): string | undefined {
    const hit = unitForState(state, this.qa.listUnits(this.runId));
    return hit.existingId ?? hit.unit?.id;
  }

  /** Records the controls the adapter found on a state as interaction instances. Unrecognized controls are kept, with no capabilities. */
  actionsDiscovered(state: CourseState, candidates: readonly CandidateAction[]): void {
    const unitId = this.unitOf(state);
    if (!unitId) return;
    const items: Array<Omit<InteractionInstance, 'runId'>> = [];
    for (const c of candidates) {
      const m = mapCandidate(c);
      if (!m) continue;
      const id = `i-${createHash('sha1').update(`${unitId}|${m.type}|${c.locator ?? ''}|${c.targetDescription}`).digest('hex').slice(0, 12)}`;
      items.push({ id, unitId, type: m.type, label: c.targetDescription, locator: c.locator, confidence: m.capabilities.length ? 'high' : 'low', capabilities: m.capabilities, detectedBy: c.adapter, stateId: state.id });
    }
    const added = this.qa.addInteractions(this.runId, items);
    if (added.length) {
      this.qa.appendEvent(this.runId, 'interaction_discovered', { unitId, count: added.length, types: [...new Set(added.map((a) => a.type))] });
      this.qa.recount(this.runId);
    }
  }

  private readonly layersSeen = new Set<string>();

  /** Storyline layers seen showing on a slide (positions among its layers, in the order its file lists them). */
  layersShown(lessonId: string, positions: readonly number[]): void {
    const fresh = positions.filter((i) => !this.layersSeen.has(`${lessonId}:${i}`));
    if (!fresh.length) return;
    const all = this.qa.listUnits(this.runId);
    const slide = all.find((u) => u.kind === 'slide' && u.sourceId === lessonId);
    if (!slide) return;
    const layers = all.filter((u) => u.kind === 'layer' && u.parentId === slide.id).sort((a, b) => a.order - b.order);
    // Until the slide itself is recorded as reached there is no state to tie the layer to; a later look tries again.
    const stateId = slide.visitedStateIds.at(-1);
    if (!stateId) return;
    let changed = false;
    for (const i of fresh) {
      this.layersSeen.add(`${lessonId}:${i}`);
      const layer = layers[i];
      if (layer) changed = this.qa.markVisited(this.runId, layer.id, stateId) || changed;
    }
    if (changed) this.qa.recount(this.runId);
  }

  /** The last primary screen a browser showed, in course order. */
  lastVisitedTitle(): string | undefined {
    const all = this.qa.listUnits(this.runId);
    return all.filter((u) => u.visitedAt && isPrimaryUnit(u, all)).sort((x, y) => y.order - x.order)[0]?.title;
  }

  /** Unreached units get a reason where one is known. */
  explainUnreached(reason: (unit: { title: string; sourceId?: string }) => string, opts: { stoppedEarly?: boolean } = {}): void {
    const all = this.qa.listUnits(this.runId);
    for (const u of all) if (!u.visitedAt && (isPrimaryUnit(u, all) || isCountingUnit(u, all))) this.qa.setNotReached(this.runId, u.id, reason(u));
    // A Rise block in a lesson that was reached (the lesson, or another of its blocks, was seen), which still never appeared on screen.
    const reached = new Set(all.filter((u) => u.visitedAt).flatMap((u) => [u.id, ...(u.kind === 'block' && u.parentId ? [u.parentId] : [])]));
    for (const u of all) {
      if (u.kind !== 'block' || u.visitedAt || u.notReachedReason || !u.parentId || !reached.has(u.parentId)) continue;
      this.qa.setNotReached(
        this.runId,
        u.id,
        // A run that was cancelled or hit a limit may simply not have got that far down the lesson.
        opts.stoppedEarly
          ? reason(u)
          : 'Its lesson was reached, but this block never appeared on screen. Rise hides the blocks after a knowledge check that requires a correct answer, or after a Continue button, until they are passed. Check it by hand.',
      );
    }
  }

  /**
   * Final bookkeeping. Idempotent: a second call does nothing, so a retry cannot double anything. Counters are
   * recomputed from rows, never added to.
   */
  finalize(runStatus: 'completed' | 'partial' | 'failed' | 'cancelled', detail?: string): RunStage {
    if (this.finalized) return this.qa.getProgress(this.runId)?.stage ?? 'failed';
    this.qa.failInterrupted(this.runId, runStatus === 'cancelled' ? 'The run was cancelled before this check finished.' : 'The run stopped before this check finished.');
    this.qa.recount(this.runId);
    const defs = new Map(this.qa.listDefinitions().map((d) => [d.id, d]));
    const coverage = summarizeCoverage({ units: this.qa.listUnits(this.runId), executions: this.qa.currentExecutions(this.runId), interactions: this.qa.listInteractions(this.runId), definitions: defs });
    const stage = finalStage({ runStatus, coverage });
    this.qa.setStage(this.runId, stage, detail);
    this.qa.appendEvent(this.runId, 'run_finalized', { stage, runStatus, statement: coverage.statement });
    this.finalized = true;
    this.stop();
    return stage;
  }
}

/** Which kind of interaction a discovered action is, and what automation can really do with it. */
export function mapCandidate(c: Pick<CandidateAction, 'kind' | 'reason' | 'targetDescription'>): { type: InteractionType; capabilities: string[] } | undefined {
  if (c.targetDescription.startsWith('flip card ')) return { type: 'flip_card', capabilities: ['activate', 'observe_flip'] };
  if (c.targetDescription.startsWith('zoom image ')) return { type: 'image_zoom', capabilities: ['activate', 'observe_dialog'] };
  if (c.targetDescription.startsWith('carousel ')) return { type: 'carousel', capabilities: ['activate', 'observe_slide'] };
  if (c.reason === 'not_applicable_to_surface' && c.targetDescription.startsWith('audio ')) return { type: 'audio', capabilities: ['activate', 'observe_playback'] };
  if (c.reason === 'not_applicable_to_surface' && c.targetDescription.startsWith('video ')) return { type: 'video', capabilities: ['activate', 'observe_playback'] };
  if (c.reason === 'out_of_scope') return { type: 'link', capabilities: [] };
  if (c.reason === 'unsafe_action' || c.reason === 'ambiguous_action') return { type: 'unknown_control', capabilities: [] };
  switch (c.kind) {
    case 'select_tab':
      return { type: 'tab', capabilities: ['activate', 'observe_selected'] };
    case 'expand':
    case 'collapse':
      return { type: c.targetDescription.startsWith('expandable section') ? 'accordion' : 'details', capabilities: ['activate', 'observe_expanded'] };
    case 'open_dialog':
      return { type: 'dialog', capabilities: ['activate', 'observe_dialog'] };
    case 'close_dialog':
      return undefined; // part of the dialog it closes
    case 'next':
      return { type: 'next', capabilities: ['activate', 'observe_navigation'] };
    case 'back':
      return { type: 'previous', capabilities: ['activate', 'observe_navigation'] };
    case 'navigate':
      return { type: 'link', capabilities: ['activate', 'observe_url'] };
    default:
      return undefined;
  }
}
