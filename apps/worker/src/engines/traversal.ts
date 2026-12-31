import { createHash } from 'node:crypto';
import type { Frame, Page } from 'playwright';
import type {
  ActionId,
  ActionOutcome,
  CourseState,
  EngineResult,
  EvidenceId,
  FindingLocation,
  PostconditionCheck,
  ProviderContext,
  ReasonCode,
  RuleId,
  StateId,
  SurfaceInfo,
  TraversalAction,
} from '@cqa/shared';
import { contentRoot } from '../adapters/content-root.js';
import { parseDragItem, parseMediaItem, performDrag, resolveDragEnd } from '../adapters/drag.js';
import { TRAVERSAL_RULES, newId, nowIso, sanitizeText, sanitizeUrl } from '@cqa/core';
import { type CandidateAction, GenericHtmlAdapter } from '../adapters/generic-html.js';
import { type StateSnapshot, shownStorylineLayers, snapshotState, surfaceScan } from '../adapters/dom-scripts.js';
import type { BlockedConnection } from '../net/egress-proxy.js';
import { blocksScrolledIntoView, controlsSettled } from '../adapters/rise.js';
import { type RiseQuestion, answerRiseKnowledgeChecks, loadRiseQuestions } from '../adapters/rise-answers.js';
import { isAbort } from './capture.js';
import type { KeyboardPassInput } from './keyboard.js';
import { type NewCheck, type NewFinding, assertionKey, check, dedupe, finding, hostOf, truncate } from './helpers.js';

/** `assisted`: a step from a reviewer's behavior rule, not something the course itself offers a learner. */
type Candidate = CandidateAction & { rawHref?: string; assisted?: boolean };
const viaOf = (path: readonly Candidate[]): 'natural' | 'assisted' => (path.some((p) => p.assisted) ? 'assisted' : 'natural');

interface Node {
  state: CourseState;
  snap: StateSnapshot;
  path: Candidate[];
}

/** How to reach a screen again, for re-checking it at another viewport. */
export interface ReplayPath {
  stateId: StateId;
  steps: Array<{ kind: TraversalAction['kind']; locator?: string; rawHref?: string; description: string; /** Where to drop it, when the step is a drag. */ dragTo?: string; /** Rule steps click what the learner sees even when a transparent layer sits on top (Storyline answer text). */ force?: boolean }>;
}

export interface TraversalOutput extends EngineResult {
  states: CourseState[];
  replay: ReplayPath[];
  actions: TraversalAction[];
  failedTransitions: number;
  inaccessibleFrames: number;
  unsupportedSurfaces: number;
  budgetsReached: ReasonCode[];
  /** Plain notes on what the walk did to get past screens (for the report). */
  walkAids?: string[];
}

const POST_TIMEOUT_MS = 1_500;

const KIND_PRIORITY: Record<TraversalAction['kind'], number> = {
  select_tab: 0,
  expand: 1,
  collapse: 1,
  open_dialog: 2,
  close_dialog: 3,
  next: 4,
  back: 5,
  click: 6,
  key_press: 6,
  scroll: 6,
  wait: 6,
  navigate: 7,
};
const SETTLE_IDLE_MS = 1_500;
const STABLE_QUIET_MS = 600;
const STABLE_MAX_MS = 8_000;
/** How long a slide may keep its Next hidden or disabled (narration, entrance animations) before the walk gives up on it. */
const NEXT_WAIT_MS = 150_000;
/** The same for the first slide, where no Next may ever come (a one-slide course). */
const FIRST_SLIDE_NEXT_WAIT_MS = 30_000;
/** How long a replay presses one slide's Next before giving up on reaching the slide after it. */
const REPLAY_NEXT_WAIT_MS = 60_000;
/** How long Next may stay locked before automatic answers try the slide's own controls (hotspots, reveal buttons). */
const REVEAL_AFTER_MS = 12_000;
/** How many other answer choices automatic answers try when the first one does not unlock Next. */
const MAX_ANSWER_TRIES = 5;
/** How long one slide's hotspots may take to open one after another. */
const REVEAL_MAX_MS = 240_000;
/** Player and course-frame controls that never unlock a slide: they are not clicked when revealing. */
const PLAYER_CHROME = /^(play|pause|replay|help|glossary|resources?|resorces|menu|transcript|sidebar|skip|back|previous|prev|close|exit|submit|volume|captions|settings)/i;

/** Which rule judges an action of this kind. */
function ruleForKind(kind: TraversalAction['kind']): RuleId {
  if (kind === 'close_dialog') return 'NAV-003';
  if (kind === 'select_tab' || kind === 'expand' || kind === 'open_dialog') return 'NAV-001';
  return 'NAV-002';
}

const strictKey = (s: StateSnapshot) => JSON.stringify(s);
const structuralKey = (s: StateSnapshot) => JSON.stringify({ ...s, textHash: '' });

/**
 * Bounded, read-only, state-aware exploration. States are identified by a
 * signature (URL without query, lesson ID, open dialogs, selected tabs,
 * expanded sections, visible-text hash). Each state is restored by reloading
 * the target and replaying its action path before siblings are explored.
 */
export class Traversal {
  readonly id = 'bounded-traversal';
  readonly version = '1.0.0';
  readonly rules = TRAVERSAL_RULES;
  private readonly adapter = new GenericHtmlAdapter();
  private readonly gated = new WeakSet<object>();
  private readonly unanswered = new WeakSet<object>();
  private readonly riseAnswered = new WeakSet<object>();
  private riseQuestions?: Promise<RiseQuestion[] | undefined>;
  private readonly riseAnsweredBlocks = new Set<string>();
  private readonly riseNotedBlocks = new Set<string>();
  private riseLoadFailures = 0;
  private readonly revealedAfterNext = new WeakSet<object>();
  /** How many slides each unrecognized control was found on. */
  private readonly frameControls = new Map<string, number>();
  /** In-slide buttons that took the learner to another slide (a branch), found while revealing a slide's controls. */
  private readonly branches = new WeakMap<object, Candidate[]>();
  /** Slides (lessonIds) the walk has already reached. A click that lands on one of these went back, not down a branch. */
  private readonly seenLessons = new Set<string>();
  /** NAV-004 results from reveal clicks, added to the walk's checks at the end. */
  private readonly layerChecks: NewCheck[] = [];
  private viewportName: string | undefined;

  constructor(
    private readonly deps: {
      targetUrl: string;
      rootState: CourseState;
      deadline: number;
      blocked: () => readonly BlockedConnection[];
      excludeResourceTypes?: readonly string[];
      /**
       * Slide-player courses (Storyline): move from slide to slide with Next only and leave in-slide controls to the
       * functional tests. Every control is still inventoried. Without this, layers and tabs of one slide use up the state
       * budget and every extra click needs the whole path replayed.
       */
      navigationOnly?: boolean;
      /**
       * Scrolling courses (Rise): follow Continue buttons and links between lessons and leave in-page controls to the
       * functional tests, which test each on a fresh copy of the screen. Exploring them too uses up the run's time.
       */
      walkOnly?: boolean;
      /** Rules that say how to get past a screen (answer a question, then continue). Performed in order when the walk reaches the screen. */
      /** Answer a question that blocks progress when no rule covers the screen. */
      autoAnswer?: boolean;
      gates?: ReadonlyArray<{ title: string; unitMatch: string; items: ReadonlyArray<{ label: string; locator?: string }>; ordered: boolean }>;
      /** Called once per reached state while the page shows it (per-state content checks). */
      onStateReady?: (state: CourseState, reproductionSteps: string[], pathKey: string, via: 'natural' | 'assisted') => Promise<void>;
      /** Storyline: the layers (positions among the slide's non-base layers) seen showing on a slide. */
      onLayersShown?: (lessonId: string, positions: number[]) => void;
      /** Rise: blocks seen on screen after the walk answered the lesson's knowledge checks (those that "require a correct answer" hide what follows). */
      onBlocksSeen?: (blockIds: string[], stateId: string) => void;
      /** Called with every control found on a state (including the ones that will not be clicked), so interactions can be inventoried. */
      onActions?: (state: CourseState, candidates: readonly CandidateAction[]) => void;
      /** Keyboard activation of recognized controls (Phase 3); optional. */
      keyboardPass?: (input: KeyboardPassInput) => Promise<{ checks: NewCheck[]; findings: NewFinding[] }>;
    },
  ) {}

  async explore(ctx: ProviderContext, onState: (state: CourseState) => void): Promise<TraversalOutput> {
    const started = Date.now();
    const page = ctx.page as Page;
    const { budgets, redaction } = ctx.config;
    const viewportName = ctx.viewport.name;
    this.viewportName = viewportName;
    // The page itself, or the frame that holds the lesson when the page is only a wrapper (see content-root.ts).
    let cur: Page = page;
    const refresh = async () => {
      cur = (await contentRoot(page)) as unknown as Page;
    };
    const san = (u: string) => sanitizeUrl(u, redaction);

    const checks: NewCheck[] = [];
    const findings: NewFinding[] = [];
    const coverage: EngineResult['coverage'] = [];
    const errors: EngineResult['errors'] = [];
    const actions: TraversalAction[] = [];
    const budgetsReached = new Set<ReasonCode>();
    let failedTransitions = 0;
    let inaccessibleFrames = 0;
    let unsupportedSurfaces = 0;

    // Runtime problems observed while exploring, attributed to the action that triggered them.
    let collecting = false;
    let observed: Array<{ kind: 'exception' | 'request'; text: string; url?: string; resourceType?: string }> = [];
    page.on('pageerror', (e) => collecting && observed.push({ kind: 'exception', text: sanitizeText(e.message, redaction) }));
    page.on('response', (r) => {
      if (!collecting || r.request().isNavigationRequest() || r.status() < 400 || r.headers()['x-cqa-blocked'] === '1') return;
      if (this.deps.excludeResourceTypes?.includes(r.request().resourceType())) return;
      observed.push({ kind: 'request', url: san(r.url()), text: `${san(r.url())} (HTTP ${r.status()})`, resourceType: r.request().resourceType() });
    });
    page.on('requestfailed', (r) => {
      if (!collecting || r.isNavigationRequest() || isAbort(r.failure()?.errorText) || this.deps.blocked().some((b) => b.host === hostOf(r.url()))) return;
      if (this.deps.excludeResourceTypes?.includes(r.resourceType())) return;
      observed.push({ kind: 'request', url: san(r.url()), text: `${san(r.url())} (${r.failure()?.errorText ?? 'failed'})`, resourceType: r.resourceType() });
    });

    const settle = async () => {
      await page.waitForLoadState('load', { timeout: budgets.navigationTimeoutMs }).catch(() => undefined);
      await page.waitForLoadState('networkidle', { timeout: SETTLE_IDLE_MS }).catch(() => undefined);
      // SPAs (for example Rise) keep rendering after network idle; wait until visible content stops changing.
      const stableUntil = Date.now() + STABLE_MAX_MS;
      let last = '';
      let stableSince = Date.now();
      while (Date.now() < stableUntil) {
        await refresh();
        const s = await cur.evaluate(snapshotState).catch(() => undefined);
        const key = s ? strictKey(s) : '';
        if (key !== last) {
          last = key;
          stableSince = Date.now();
        } else if (Date.now() - stableSince >= STABLE_QUIET_MS && key) break;
        await page.waitForTimeout(150);
      }
    };
    // Every look at a Storyline slide also notes which of its layers are showing, so a layer that opened counts as seen.
    const snap = async (): Promise<StateSnapshot> => {
      const s = await cur.evaluate(snapshotState);
      if (this.deps.navigationOnly && s.lessonId && this.deps.onLayersShown) {
        const shown = await cur.evaluate(shownStorylineLayers).catch(() => [] as number[]);
        if (shown.length) this.deps.onLayersShown(s.lessonId, shown);
      }
      return s;
    };
    const timeLeft = () => this.deps.deadline - Date.now() > 0;

    const execute = async (a: Candidate) => {
      if (a.kind === 'navigate') {
        const dest = a.rawHref ?? a.href!;
        if ((cur as unknown) !== page && typeof (cur as any).goto === 'function') {
          try {
            await (cur as any).goto(dest, { waitUntil: 'load', timeout: budgets.navigationTimeoutMs });
          } catch {
            await page.goto(dest, { waitUntil: 'load', timeout: budgets.navigationTimeoutMs });
          }
        } else {
          await page.goto(dest, { waitUntil: 'load', timeout: budgets.navigationTimeoutMs });
        }
      }
      else if ((a as Candidate & { dragTo?: string }).dragTo) await performDrag(page, cur, a.locator!, (a as Candidate & { dragTo?: string }).dragTo!);
      else {
        const loc = cur.locator(a.locator!).first();
        // Storyline's transparent assistive buttons sit under a graphic layer that takes the pointer; they are still the control the learner uses.
        const isShadow = await loc.evaluate((el) => el.classList.contains('acc-shadow-el'), undefined, { timeout: Math.min(2_000, budgets.actionTimeoutMs) }).catch(() => false);
        const shadow = a.adapter === 'gate-rule' || isShadow;
        if (shadow) (a as Candidate & { force?: boolean }).force = true;
        // A pointer click at a shadow button's position can land on whatever the slide draws there (another layer, the
        // frame's Back arrow). Activating the button itself is what a keyboard or screen reader user does, and reaches its trigger.
        if (isShadow) await loc.evaluate((el) => (el as HTMLElement).click(), undefined, { timeout: budgets.actionTimeoutMs });
        else await loc.click({ timeout: budgets.actionTimeoutMs, force: shadow });
      }
      await settle();
    };

    const restore = async (node: Node): Promise<boolean> => {
      try {
        await page.goto(this.deps.targetUrl, { waitUntil: 'load', timeout: budgets.navigationTimeoutMs });
        await settle();
        // The opening page is the page the target address loads; text that changes on its own (timers, video players) must not make it "unrestorable".
        if (node.path.length === 0) return true;
        for (const step of node.path) {
          // A slide's Next can stay hidden or inert while its narration plays, on a replay as on the first visit:
          // press it again until the slide changes, for a bounded time.
          const from = this.deps.navigationOnly && step.kind === 'next' ? (await snap()).lessonId : undefined;
          await execute(step).catch((err) => {
            if (!from) throw err;
          });
          for (const stopAt = Date.now() + REPLAY_NEXT_WAIT_MS; from && (await snap()).lessonId === from && Date.now() < stopAt; ) {
            await page.waitForTimeout(1_500);
            await execute(step).catch(() => undefined);
          }
        }
        const now = await snap();
        return strictKey(now) === strictKey(node.snap) || structuralKey(now) === structuralKey(node.snap);
      } catch {
        return false;
      }
    };

    const describePath = (path: Candidate[]) => [
      `Open ${san(this.deps.targetUrl)} in Chromium with a ${ctx.viewport.width}×${ctx.viewport.height} CSS-pixel viewport.`,
      ...path.map((p) => stepText(p)),
    ];

    const screenshot = async (caption: string, stateId: StateId): Promise<EvidenceId | undefined> => {
      try {
        const bytes = await page.screenshot({ type: 'png', timeout: 10_000 });
        const artifactId = await ctx.evidence.writeArtifact({ kind: 'screenshot', mime: 'image/png', bytes });
        return (await ctx.evidence.addEvidence({ kind: 'screenshot', artifactId, caption, stateId, viewportName, capturedAt: nowIso(), redacted: false })).id;
      } catch {
        return undefined;
      }
    };

    // ---- root ----
    // Reload the target so the root snapshot reflects a clean, settled page.
    await page.goto(this.deps.targetUrl, { waitUntil: 'load', timeout: budgets.navigationTimeoutMs });
    await settle();
    const rootSnap = await snap();
    const root: Node = {
      state: { ...this.deps.rootState, signature: signatureOf(rootSnap), lessonId: rootSnap.lessonId ?? undefined, lessonTitle: rootSnap.lessonTitle, openDialogs: rootSnap.dialogs, selectedTabs: rootSnap.selectedTabs },
      snap: rootSnap,
      path: [],
    };
    const nodes = new Map<string, Node>([[strictKey(rootSnap), root]]);
    const states: CourseState[] = [root.state];
    const pages = new Set([pageKey(rootSnap.url)]);
    onState(root.state);
    await this.deps.onStateReady?.(root.state, describePath([]), pathKeyOf([]), 'natural');
    const queue: Node[] = [root];
    const followed = new Set<string>();
    let stop = false;
    let emptyRetries = 0;

    const addFinding = (ruleId: RuleId, node: Node, f: Parameters<typeof finding>[2], location?: Partial<FindingLocation>) =>
      findings.push(finding(ruleId, { stateId: node.state.id, url: node.state.url, lessonId: node.state.lessonId, viewportName, browser: 'chromium', ...location }, f));

    while (queue.length && !stop) {
      const node = queue.shift()!;
      if (node.snap.lessonId) this.seenLessons.add(node.snap.lessonId);
      if (!timeLeft()) {
        budgetsReached.add('budget_runtime');
        break;
      }
      if (node.state.depth >= budgets.maxDepth) {
        budgetsReached.add('budget_depth');
        coverage.push({ reason: 'budget_depth', detail: `State at depth ${node.state.depth} was not explored further (max depth ${budgets.maxDepth}).`, stateId: node.state.id });
        continue;
      }
      // Already showing this state (it was just reached by the click that created it)? Then no replay is needed.
      const here = await snap().catch(() => undefined);
      const sameSlide = Boolean(this.deps.navigationOnly && here?.lessonId && here.lessonId === node.snap.lessonId);
      const alreadyHere = Boolean(here) && node.path.length > 0 && (sameSlide || strictKey(here!) === strictKey(node.snap) || structuralKey(here!) === structuralKey(node.snap));
      if (!alreadyHere && !(await restore(node))) {
        failedTransitions++;
        coverage.push({ reason: 'state_unreachable', detail: `Could not restore state "${node.state.title ?? node.state.url}" by replaying its action path.`, stateId: node.state.id });
        continue;
      }

      // ---- surfaces: frames and canvas ----
      const surfaces = await this.inspectSurfaces(page, ctx, cur);
      node.state.surfaces = [{ kind: 'document' }, ...surfaces.frames, ...surfaces.canvases.map(() => ({ kind: 'canvas' as const, reason: 'unsupported_surface' as const }))];
      onState(node.state);
      const uninspected = surfaces.frames.filter((f) => f.reason);
      inaccessibleFrames += uninspected.length;
      // A frame the scanner cannot open is a limit of the scanner, not something a person decided: 'unsupported', never a pass.
      checks.push(check('COV-002', uninspected.length ? 'unsupported' : surfaces.frames.length ? 'passed' : 'not_applicable', 0, [], { stateId: node.state.id, viewportName, itemsEvaluated: surfaces.frames.length, ...(uninspected.length ? { reason: uninspected[0]!.reason, reasonDetail: `${uninspected.length} frame(s) not inspected.` } : {}) }));
      for (const f of uninspected) {
        addFinding('COV-002', node, {
          title: `Frame not inspected: ${f.frameUrl || '(no URL)'}`,
          observed: `${f.frameUrl || 'An embedded frame'} was not inspected (${f.reason}).`,
          expected: 'Frame content is reviewed manually; automated checks did not cover it.',
          evidenceIds: [],
          reproductionSteps: describePath(node.path),
          remediation: 'Review the frame content manually, or widen the scan scope if the frame belongs to the course.',
          targetKey: `${f.frameUrl}|${f.reason}`,
          stateKey: '',
        }, { frameUrl: f.frameUrl });
      }
      unsupportedSurfaces += surfaces.canvases.length;
      checks.push(check('COV-003', surfaces.canvases.length ? 'unsupported' : 'passed', 0, [], { stateId: node.state.id, viewportName, itemsEvaluated: surfaces.canvases.length, ...(surfaces.canvases.length ? { reason: 'unsupported_surface' as const, reasonDetail: `${surfaces.canvases.length} canvas surface(s) drawn as pixels.` } : {}) }));
      for (const c of surfaces.canvases) {
        addFinding('COV-003', node, {
          title: `Canvas content not inspectable (${c.width}×${c.height})`,
          observed: `A ${c.width}×${c.height} canvas is visible. Its contents are drawn as pixels and cannot be checked through the DOM.`,
          expected: 'Canvas-rendered content is reviewed manually.',
          evidenceIds: [],
          reproductionSteps: describePath(node.path),
          remediation: 'Review this content manually. Platform adapters for canvas-based tools are planned for Phase 7.',
          targetKey: c.locator,
          stateKey: '',
        }, { selector: c.locator });
      }

      // ---- get past a gated screen (a quiz question) using the reviewer's rule ----
      await this.passGate(node, page, cur, settle, snap, execute, coverage, describePath);

      // A Rise lesson builds its blocks a moment after opening. List its controls only once they are there and have been scrolled past.
      if (this.deps.walkOnly) {
        await cur.waitForSelector('[data-block-id]', { timeout: 5_000 }).catch(() => undefined);
        await blocksScrolledIntoView(cur).catch(() => undefined);
        await controlsSettled(cur);
        if (this.deps.autoAnswer) {
          await this.answerRiseChecks(node, page, cur, settle, snap, execute, coverage, describePath);
          const after = await blocksScrolledIntoView(cur).catch(() => undefined);
          if (after?.length) this.deps.onBlocksSeen?.(after, node.state.id);
        }
      }

      // ---- discover actions ----
      let candidates = (await this.adapter.discoverActions({ ...ctx, page: cur, state: node.state })) as Candidate[];
      // Single-page apps can still be drawing when the content looks stable. If nothing was found, look again a couple of
      // times before concluding there are no controls (bounded per run so static pages are not slowed down much).
      for (let attempt = 0; candidates.length === 0 && attempt < 3 && emptyRetries < 12 && timeLeft(); attempt++) {
        emptyRetries++;
        await page.waitForTimeout(2_000);
        await settle();
        candidates = (await this.adapter.discoverActions({ ...ctx, page: cur, state: node.state })) as Candidate[];
      }
      // Controls found on several slides belong to the course frame (its own Back button, Help), not to one slide's activity.
      if (this.deps.navigationOnly) for (const l of new Set(candidates.filter((c) => c.reason === 'ambiguous_action' && c.locator).map((c) => c.locator!))) this.frameControls.set(l, (this.frameControls.get(l) ?? 0) + 1);
      // Slide players often show or enable Next only after the slide's narration or animation; wait for it instead of ending the walk.
      // The first slide too: its Launch or Start button can appear only after an entrance animation. It waits less, so a
      // one-slide course without a Next does not hold the scan.
      if (this.deps.navigationOnly) {
        const waitUntil = Math.min(this.deps.deadline, Date.now() + (node.path.length > 0 ? NEXT_WAIT_MS : FIRST_SLIDE_NEXT_WAIT_MS));
        const revealAt = Date.now() + REVEAL_AFTER_MS;
        let waited = false;
        let revealed = false;
        let answerTries = 0;
        let lastAnswer = Date.now();
        while (!candidates.some((c) => !c.reason && c.kind === 'next') && Date.now() < waitUntil) {
          waited = true;
          // A question can appear only once the slide's narration reaches it; look for one again (runs once per screen).
          if (!this.gated.has(node)) await this.passGate(node, page, cur, settle, snap, execute, coverage, describePath);
          // Answered but Next is still locked: the course may want the right answer. Try the other choices in turn.
          else if (this.deps.autoAnswer && answerTries < MAX_ANSWER_TRIES && Date.now() - lastAnswer >= 6_000 && !(await mediaPlaying(cur))) {
            answerTries++;
            lastAnswer = Date.now();
            if (!(await this.answerAgain(node, page, cur, answerTries, settle))) answerTries = MAX_ANSWER_TRIES;
          }
          // "Click each hotspot to continue": with automatic answers on, open every in-slide control once so Next unlocks.
          // Not while the slide's own narration plays: its controls usually appear, or start responding, only after it.
          if (this.deps.autoAnswer && !revealed && Date.now() >= revealAt && !(await mediaPlaying(cur))) {
            revealed = true;
            await this.revealAll(
              node,
              page,
              () => cur,
              candidates,
              coverage,
              snap,
              async () => ((await this.adapter.discoverActions({ ...ctx, page: cur, state: node.state })) as Candidate[]).some((c) => !c.reason && c.kind === 'next'),
              () => restore(node),
            );
          } else await page.waitForTimeout(2_000);
          await refresh();
          // Branch buttons found while revealing are walked like Next, each from this slide restored afresh.
          const branches = this.branches.get(node) ?? [];
          candidates = [...((await this.adapter.discoverActions({ ...ctx, page: cur, state: node.state })) as Candidate[]).filter((c) => !branches.some((b) => b.locator === c.locator)), ...branches];
        }
        // The slide now looks different (Next appeared); compare later clicks against what it shows now, so no replay is needed.
        if (waited) {
          const now = await snap().catch(() => undefined);
          if (now) {
            node.snap = now;
            if (!nodes.has(strictKey(now))) nodes.set(strictKey(now), node);
          }
        }
      }
      this.deps.onActions?.(node.state, candidates);
      const skipped = candidates.filter((c) => c.reason);
      // In-page interactions first; links last, so site navigation does not consume the state budget before the content is explored.
      // Branch buttons go before the slide's own Next: once Next moves on the loop stops (see below), and a branch left
      // after it would never be walked.
      const branchList = this.branches.get(node) ?? [];
      const isBranch = (c: Candidate) => branchList.some((b) => b.locator === c.locator);
      const runnable = candidates
        .filter((c) => !c.reason && (!this.deps.navigationOnly || c.kind === 'next') && (!this.deps.walkOnly || c.kind === 'next' || c.kind === 'navigate'))
        .sort((x, y) => KIND_PRIORITY[x.kind] - KIND_PRIORITY[y.kind] || Number(isBranch(y)) - Number(isBranch(x)));
      for (const s of skipped) actions.push(toAction(ctx.runId, s, 'skipped'));
      const unsafe = skipped.filter((s) => s.reason === 'unsafe_action');
      const ambiguous = skipped.filter((s) => s.reason === 'ambiguous_action');
      checks.push(check('COV-001', unsafe.length || ambiguous.length ? 'needs_review' : 'passed', 0, [], { stateId: node.state.id, viewportName, itemsEvaluated: skipped.length }));
      for (const u of dedupe(unsafe, (x) => x.targetDescription)) {
        addFinding('COV-001', node, {
          title: `Not clicked (unsafe): ${u.targetDescription}`,
          observed: `${u.targetDescription} was not clicked: ${u.reasonDetail}.`,
          expected: 'Destructive or state-changing controls are verified manually.',
          evidenceIds: [],
          reproductionSteps: describePath(node.path),
          remediation: 'Test this control manually.',
          targetKey: u.targetDescription,
          stateKey: '',
        }, { selector: u.locator, elementDescription: u.targetDescription });
      }
      if (ambiguous.length) {
        addFinding('COV-001', node, {
          title: 'Controls not exercised because their behavior is not recognized',
          observed: `${ambiguous.length} control(s) were not clicked: ${ambiguous.slice(0, 8).map((a) => a.targetDescription).join(', ')}${ambiguous.length > 8 ? ', …' : ''}.`,
          expected: 'Unrecognized controls are reviewed manually or covered by a platform adapter.',
          evidenceIds: [],
          reproductionSteps: describePath(node.path),
          remediation: 'Review these controls manually. Their content is unverified.',
          targetKey: 'ambiguous',
          stateKey: '',
        });
      }

      // ---- execute actions ----
      for (const cand of runnable) {
        if (stop) break;
        if (!timeLeft()) {
          budgetsReached.add('budget_runtime');
          actions.push(toAction(ctx.runId, { ...cand, reason: 'budget_runtime' }, 'not_attempted'));
          continue;
        }
        // The lesson menu is on every lesson: following a destination once is enough, and each repeat would replay the route to get back here.
        if (this.deps.walkOnly && cand.kind === 'navigate' && cand.rawHref) {
          if (followed.has(cand.rawHref)) continue;
          followed.add(cand.rawHref);
        }
        if (cand.kind === 'navigate' && cand.rawHref && !pages.has(pageKey(cand.rawHref)) && pages.size >= budgets.maxPages) {
          budgetsReached.add('budget_pages');
          actions.push(toAction(ctx.runId, { ...cand, reason: 'budget_pages' }, 'not_attempted'));
          continue;
        }
        const current = await snap().catch(() => undefined);
        // A slide keeps animating after it was captured; still on the same slide means no replay is needed.
        if (current && this.deps.navigationOnly && current.lessonId && current.lessonId === node.snap.lessonId && strictKey(current) !== strictKey(node.snap)) {
          node.snap = current;
          if (!nodes.has(strictKey(current))) nodes.set(strictKey(current), node);
        }
        if (!current || strictKey(current) !== strictKey(node.snap)) {
          if (!(await restore(node))) {
            failedTransitions++;
            actions.push(toAction(ctx.runId, { ...cand, reason: 'state_unreachable', reasonDetail: 'The parent state could not be restored.' }, 'not_attempted'));
            continue;
          }
        }

        const ruleId = ruleForKind(cand.kind);
        const before = await snap();
        const t0 = Date.now();
        observed = [];
        collecting = true;
        try {
          await execute(cand);
        } catch (err) {
          collecting = false;
          failedTransitions++;
          const raw = (err as Error).message;
          const detail = raw.includes("Timeout") ? `The control did not become clickable within ${budgets.actionTimeoutMs} ms (it may be disabled until media or an animation finishes, or covered by another element).` : truncate(raw, 200);
          actions.push(toAction(ctx.runId, { ...cand, reason: 'engine_error', reasonDetail: detail, durationMs: Date.now() - t0 }, 'failed'));
          checks.push(check(ruleId, 'error', Date.now() - t0, [], { stateId: node.state.id, viewportName, reason: 'engine_error', reasonDetail: `Could not perform ${cand.targetDescription}: ${detail}` }));
          continue;
        }
        let after = await snap();
        // A slide's own Next can ignore clicks while its entrance animation plays; still on the same slide means try again shortly.
        for (let again = 0; this.deps.navigationOnly && cand.kind === 'next' && before.lessonId && after.lessonId === before.lessonId && again < 3 && timeLeft(); again++) {
          await page.waitForTimeout(2_000);
          try {
            await execute(cand);
          } catch {
            break;
          }
          after = await snap();
        }
        // Next is shown but does nothing until the slide's activity is done (a trigger condition): do the activity, then try again.
        if (this.deps.navigationOnly && this.deps.autoAnswer && cand.kind === 'next' && before.lessonId && after.lessonId === before.lessonId && !this.revealedAfterNext.has(node) && timeLeft()) {
          this.revealedAfterNext.add(node);
          await this.passGate(node, page, cur, settle, snap, execute, coverage, describePath);
          for (const stopAt = Date.now() + 120_000; Date.now() < stopAt && (await mediaPlaying(cur)); ) await page.waitForTimeout(1_000);
          const fresh = (await this.adapter.discoverActions({ ...ctx, page: cur, state: node.state })) as Candidate[];
          const moved = async () => {
            await execute(cand).catch(() => undefined);
            const s = await snap();
            return s.lessonId !== before.lessonId ? s : undefined;
          };
          await this.revealAll(node, page, () => cur, fresh, coverage, snap, async () => Boolean(await moved().then((s) => s && (after = s))));
          if (after.lessonId === before.lessonId) {
            await execute(cand).catch(() => undefined);
            after = await snap();
          }
        }
        let postOk = await this.verify(cur, cand.postconditions ?? [], before, after);
        let retried = false;
        // A defect must reproduce: before reporting a recognized control as broken, restore the state and try once more.
        collecting = false; // reloading for the retry must not attribute page-load problems to this action
        // The first attempt keeps its own picture, so a pass on the retry still shows what went wrong the first time.
        const canRetry = !postOk && ruleId !== 'NAV-002' && timeLeft();
        const firstShot = canRetry ? await screenshot(`First attempt, before the retry: ${stepText(cand)}`, node.state.id) : undefined;
        if (canRetry && (await restore(node))) {
          collecting = true;
          retried = true;
          try {
            await execute(cand);
            after = await snap();
            postOk = await this.verify(cur, cand.postconditions ?? [], before, after);
          } catch {
            postOk = false;
          }
        }
        collecting = false;
        const duration = Date.now() - t0;
        const changed = strictKey(after) !== strictKey(before);

        // Resolve the resulting state: known, new, or over budget.
        let target: Node | undefined = changed ? nodes.get(strictKey(after)) : node;
        let createdNew = false;
        if (changed && !target) {
          if (states.length >= budgets.maxStates) {
            budgetsReached.add('budget_states');
            coverage.push({ reason: 'budget_states', detail: `Stopped after reaching ${budgets.maxStates} states.`, stateId: node.state.id });
            stop = true;
          } else {
            const id = newId<StateId>();
            const title = (await page.title().catch(() => '')) || undefined;
            target = {
              snap: after,
              path: [...node.path, cand],
              state: {
                id,
                runId: ctx.runId,
                url: san(after.url),
                title,
                signature: signatureOf(after),
                lessonId: after.lessonId ?? undefined,
                lessonTitle: after.lessonTitle,
                openDialogs: after.dialogs,
                selectedTabs: after.selectedTabs,
                depth: node.state.depth + 1,
                pathFromRoot: [],
                surfaces: [{ kind: 'document' }],
                viewportName,
                capturedAt: nowIso(),
              },
            };
            nodes.set(strictKey(after), target);
            if (after.lessonId) this.seenLessons.add(after.lessonId);
            states.push(target.state);
            pages.add(pageKey(after.url));
            createdNew = true;
          }
        }

        const outcome: ActionOutcome = postOk ? 'succeeded' : ruleId === 'NAV-002' ? 'no_observable_change' : 'failed';
        const action = toAction(ctx.runId, { ...cand, durationMs: duration, toStateId: target?.state.id }, outcome);
        actions.push(action);
        if (createdNew && target) {
          target.state.pathFromRoot = [...(node.state.pathFromRoot ?? []), action.id];
          const shot = await screenshot(`State reached by ${stepText(cand)}`, target.state.id);
          void shot;
          onState(target.state);
          await this.deps.onStateReady?.(target.state, describePath(target.path), pathKeyOf(target.path), viaOf(target.path));
          // A slide reached with Next is explored at once, while the browser is still on it; everything else waits its turn.
          if ((this.deps.navigationOnly || this.deps.walkOnly) && cand.kind === 'next') queue.unshift(target);
          else queue.push(target);
        }

        const stateForResult = target ?? node;
        // Same grain as the finding's own target: one finding can span several screens, and each must be able to match it.
        const checkKey = assertionKey('control', ruleId, cand.targetDescription, cand.expectedPostcondition ?? '');
        if (postOk) {
          checks.push(check(ruleId, 'passed', duration, retried && firstShot ? [firstShot] : [], { stateId: node.state.id, viewportName, targetKey: checkKey, reasonDetail: retried ? 'Passed on the second attempt; the first attempt did not show the expected result in time.' : undefined, ...(retried ? { attempt: 2, firstAttemptOutcome: 'failed' as const } : {}) }));
        } else {
          const shot = await screenshot(`After ${stepText(cand)}`, stateForResult.state.id);
          const ev = [...(shot ? [shot] : []), ...(firstShot ? [firstShot] : [])];
          const repro = [...describePath(node.path), stepText(cand), `Expected: ${cand.expectedPostcondition}`];
          if (ruleId === 'NAV-002') {
            checks.push(check(ruleId, 'needs_review', duration, ev, { stateId: node.state.id, viewportName }));
            addFinding('NAV-002', node, {
              title: `No observable change after ${cand.targetDescription}`,
              observed: `Activating ${cand.targetDescription} did not change the URL, dialogs, selections, or visible content.`,
              expected: `${cand.expectedPostcondition} This may be intended (for example a gated or final screen).`,
              evidenceIds: ev,
              reproductionSteps: repro,
              remediation: 'Check whether the control should do something at this point in the course.',
              targetKey: cand.targetDescription,
              checkKey,
            }, { selector: cand.locator, elementDescription: cand.targetDescription });
          } else {
            checks.push(check(ruleId, 'failed', duration, ev, { stateId: node.state.id, viewportName, reasonDetail: controlKeyOf(cand), targetKey: checkKey }));
            addFinding(ruleId, node, {
              title: ruleId === 'NAV-003' ? `Dialog did not close with ${cand.targetDescription}` : `${capitalizeFirst(cand.targetDescription)} did not work as expected`,
              observed: `After activating ${cand.targetDescription}, the expected result was not observed within ${POST_TIMEOUT_MS} ms, on two separate attempts.`,
              expected: cand.expectedPostcondition ?? '',
              evidenceIds: ev,
              reproductionSteps: repro,
              remediation: ruleId === 'NAV-003' ? 'Make the close control hide the dialog and return focus to the page.' : 'Fix the control so it updates its state (aria-selected / aria-expanded) and shows the content it controls.',
              targetKey: cand.targetDescription,
              checkKey,
            }, { selector: cand.locator, elementDescription: cand.targetDescription });
          }
        }

        // Runtime problems triggered by this action.
        for (const o of dedupe(observed, (x) => x.url ?? x.text)) {
          const where = stateForResult;
          const ev = await ctx.evidence.addEvidence({ kind: o.kind === 'exception' ? 'console_entry' : 'network_entry', caption: o.kind === 'exception' ? 'Uncaught exception during exploration' : 'Failed request during exploration', data: { text: o.text, resourceType: o.resourceType ?? null, afterAction: cand.targetDescription }, stateId: where.state.id, viewportName, capturedAt: nowIso(), redacted: true });
          const repro = [...describePath(node.path), stepText(cand)];
          if (o.kind === 'exception') {
            addFinding('RUN-002', where, {
              title: `Uncaught JavaScript exception: ${truncate(o.text, 120)}`,
              observed: o.text,
              expected: 'Interacting with the course does not throw uncaught exceptions.',
              evidenceIds: [ev.id],
              reproductionSteps: [...repro, 'Open the developer tools console to see the exception.'],
              remediation: 'Fix the script error, or guard the failing code path.',
              targetKey: o.text.split('\n')[0],
              stateKey: 'initial', // same key as the initial capture: one problem, several occurrences
            });
          } else {
            addFinding('RUN-004', where, {
              title: `${o.resourceType ?? 'Resource'} request failed after ${cand.targetDescription}`,
              observed: `${o.text} failed after ${cand.targetDescription}.`,
              expected: 'Resources requested during interaction load successfully.',
              evidenceIds: [ev.id],
              reproductionSteps: [...repro, 'Open the developer tools Network panel.'],
              remediation: 'Restore the missing resource or remove the reference to it.',
              targetKey: o.url ?? o.text,
              stateKey: 'initial',
              severity: o.resourceType && ['document', 'script', 'stylesheet'].includes(o.resourceType) ? 'high' : 'medium',
            });
          }
        }
        // Storyline stacks several copies of a Next image (one per button state); once one moved on, the rest lead to the same slide.
        // Branch buttons lead to different slides, so each one is still walked.
        if (this.deps.navigationOnly && cand.kind === 'next' && postOk && changed && after.lessonId !== before.lessonId && !this.branches.get(node)?.some((b) => b.locator === cand.locator)) break;
      }

      // ---- keyboard activation of controls whose mouse action worked ----
      if (this.deps.keyboardPass && !stop && timeLeft()) {
        const worked = runnable.filter((c) => actions.some((a) => a.outcome === 'succeeded' && a.fromStateId === node.state.id && a.locator === c.locator && a.kind === c.kind));
        if (worked.length) {
          try {
            const kb = await this.deps.keyboardPass({
              page,
              ctx,
              state: node.state,
              repro: describePath(node.path),
              candidates: worked,
              restore: () => restore(node),
              snap,
              verify: (post, b, a) => this.verify(cur, post, b, a),
            });
            checks.push(...kb.checks);
            findings.push(...kb.findings);
          } catch (err) {
            if (ctx.signal.aborted) throw err;
            checks.push(check('KBD-004', 'error', 0, [], { stateId: node.state.id, viewportName, reason: 'engine_error', reasonDetail: truncate((err as Error).message, 200) }));
          }
        }
      }
    }

    // NAV-004 judges only reveal clicks on Storyline slides. A walk with none says so instead of leaving the check unrun.
    if (!this.layerChecks.length) {
      checks.push(
        check('NAV-004' as RuleId, 'not_applicable', 0, [], {
          stateId: root.state.id,
          viewportName,
          reasonDetail: this.deps.navigationOnly ? 'The walk did not need to click any slide controls to unlock Next, so no hotspot was checked.' : 'Only Storyline slides are checked for hotspots that open layers.',
        }),
      );
    }

    if (this.deps.keyboardPass) {
      for (const ruleId of ['KBD-003', 'KBD-004'] as const) {
        if (!checks.some((c) => c.ruleId === ruleId)) {
          checks.push(
            check(ruleId, 'not_applicable', 0, [], {
              stateId: root.state.id,
              viewportName,
              reasonDetail: ruleId === 'KBD-003' ? 'No recognized dialog opener worked with the mouse in the states reached.' : 'No recognized tab, expandable section, or dialog opener worked with the mouse in the states reached.',
            }),
          );
        }
      }
    }

    // A control that worked in other states but not here is inconsistent rather than proven broken
    // (often timing in animated players): downgrade to a manual-review item instead of a defect.
    const controlKey = (description?: string, locator?: string) => `${description ?? ''}|${locator ?? ''}`;
    const workedSomewhere = new Set(actions.filter((a) => a.outcome === 'succeeded').map((a) => controlKey(a.targetDescription, a.locator)));
    for (const f of findings) {
      if ((f.ruleId === 'NAV-001' || f.ruleId === 'NAV-003') && workedSomewhere.has(controlKey(f.location.elementDescription, f.location.selector))) {
        f.type = 'manual_review';
        f.severity = 'low';
        f.confidence = 'low';
        f.title = `Inconsistent: ${f.title}`;
        f.observed += ' The same control worked in other states of this scan, so this may be timing rather than a defect. Confirm manually.';
      }
    }
    for (const c of checks) {
      if ((c.ruleId === 'NAV-001' || c.ruleId === 'NAV-003') && c.outcome === 'failed' && c.reasonDetail && workedSomewhere.has(c.reasonDetail)) {
        c.outcome = 'needs_review';
        c.reasonDetail = `Inconsistent: ${c.reasonDetail.split('|')[0]} worked in other states.`;
      } else if (c.outcome === 'failed' && c.reasonDetail?.includes('|')) {
        c.reasonDetail = undefined;
      }
    }

    // The waits inside a slide (for Next, narration, reveals) give up quietly when the scan's time runs out, so a walk
    // that ended with no time left stopped at the runtime limit, whatever was or was not still queued.
    if (!timeLeft()) budgetsReached.add('budget_runtime');
    // Anything still queued when exploration stopped was reached but not explored.
    for (const n of queue) coverage.push({ reason: [...budgetsReached][0] ?? 'budget_states', detail: `State "${n.state.title ?? n.state.url}" was reached but not explored.`, stateId: n.state.id });

    // ---- COV-004 budgets ----
    const reached = [...budgetsReached];
    checks.push(check('COV-004', reached.length ? 'needs_review' : 'passed', 0, [], { stateId: root.state.id, viewportName }));
    if (reached.length) {
      findings.push(
        finding('COV-004', { stateId: root.state.id, url: root.state.url, viewportName, browser: 'chromium' }, {
          title: `Exploration stopped at a scan budget (${reached.map(budgetLabel).join(', ')})`,
          observed: `Reached ${states.length} state(s) and attempted ${actions.filter((a) => a.outcome !== 'skipped' && a.outcome !== 'not_attempted').length} action(s) before hitting: ${reached.map(budgetLabel).join(', ')}.`,
          expected: 'Content beyond the budget is unverified. Increase the budget or scan sections separately for more coverage.',
          evidenceIds: [],
          reproductionSteps: describePath([]),
          remediation: 'Raise the relevant budget in the scan configuration if more coverage is needed.',
          targetKey: reached.sort().join(','),
        }),
      );
    }

    // ---- requests blocked during exploration (beyond those reported at initial capture) ----
    void errors;
    return {
      engine: this.id,
      engineVersion: this.version,
      checkResults: [...checks, ...this.layerChecks],
      findings,
      coverage,
      errors,
      durationMs: Date.now() - started,
      states,
      walkAids: this.riseAnsweredBlocks.size ? [`Answered ${this.riseAnsweredBlocks.size} Rise knowledge check(s) with the answers stored in the course, so the walk could pass a Continue button that waits for correct answers. Those answers were not judged; whether the course marks them correctly needs an answer key.`] : undefined,
      replay: states.map((st) => {
        const n = [...nodes.values()].find((x) => x.state.id === st.id);
        return { stateId: st.id, steps: (n?.path ?? []).map((c) => ({ kind: c.kind, locator: c.locator, rawHref: c.rawHref, description: c.targetDescription, dragTo: (c as Candidate & { dragTo?: string }).dragTo, force: c.adapter === 'gate-rule' || (c as Candidate & { force?: boolean }).force || undefined })) };
      }),
      actions: actions.map(stripInternal),
      failedTransitions,
      inaccessibleFrames,
      unsupportedSurfaces,
      budgetsReached: reached,
    };
  }

  private async verify(page: Page, post: PostconditionCheck[], before: StateSnapshot, after: StateSnapshot): Promise<boolean> {
    const deadline = Date.now() + POST_TIMEOUT_MS;
    let latest = after;
    for (;;) {
      const results = await Promise.all(post.map((p) => this.evalPost(page, p, before, latest)));
      if (results.every(Boolean)) return true;
      if (Date.now() > deadline) return false;
      await page.waitForTimeout(150);
      latest = await page.evaluate(snapshotState).catch(() => latest);
    }
  }

  private async evalPost(page: Page, p: PostconditionCheck, before: StateSnapshot, after: StateSnapshot): Promise<boolean> {
    try {
      switch (p.type) {
        case 'attribute_equals':
          return (await page.locator(p.locator).first().getAttribute(p.attribute, { timeout: 500 })) === p.value;
        case 'property_true':
          return await page.locator(p.locator).first().evaluate((el, prop) => Boolean((el as unknown as Record<string, unknown>)[prop]), p.property, { timeout: 500 });
        case 'visible':
          return await page.locator(p.locator).first().isVisible();
        case 'hidden':
          return !(await page.locator(p.locator).first().isVisible());
        case 'dialog_count_increases':
          return after.dialogs.length > before.dialogs.length;
        case 'signature_changes':
          return strictKey(after) !== strictKey(before);
        case 'url_changes':
          return after.url !== before.url;
      }
    } catch {
      return false;
    }
  }

  /**
   * Clicks each in-slide control the walk does not recognize, once, the way a learner opens every hotspot before Next
   * unlocks. Player buttons are left alone. The clicks become part of the node's path, so replays repeat them.
   */
  private async revealAll(
    node: Node,
    page: Page,
    /** The page or frame showing the course now. A restore (going back after a branch) can replace it. */
    curOf: () => Page,
    candidates: readonly Candidate[],
    coverage: EngineResult['coverage'],
    snap: () => Promise<StateSnapshot>,
    nextShown: () => Promise<boolean>,
    /** Brings the browser back to this slide. Given, a control that leaves the slide is kept as a branch and revealing goes on. */
    back?: () => Promise<boolean>,
  ): Promise<void> {
    const steps: Candidate[] = [];
    const pending = dedupe(
      candidates.filter((c) => {
        const name = /"(.*)"/.exec(c.targetDescription)?.[1]?.trim() ?? '';
        return c.reason === 'ambiguous_action' && c.locator && name && (this.frameControls.get(c.locator) ?? 0) < 2 && !PLAYER_CHROME.test(name.replace(/\.(png|jpe?g|gif|svg|webp)$/i, ''));
      }),
      (c) => c.locator!,
    );
    // Hotspots often unlock one at a time, after the previous one's narration. A click that changes nothing is tried
    // again later; one that opens content is kept and not repeated (repeating would restart its narration).
    const until = Math.min(this.deps.deadline, Date.now() + REVEAL_MAX_MS);
    const playing = () => mediaPlaying(curOf());
    while (pending.length && Date.now() < until) {
      let opened = false;
      let left = false;
      for (const c of [...pending]) {
        if (Date.now() >= until) break;
        const cur = curOf();
        const before = strictKey(await snap());
        const layersBefore = this.deps.navigationOnly ? await cur.evaluate(shownStorylineLayers).catch(() => undefined) : undefined;
        const t0 = Date.now();
        const loc = cur.locator(c.locator!).first();
        // Activate the button itself: a pointer click at its position can land on a graphic drawn over it (or the frame's
        // Back arrow), and shadow buttons can sit outside the viewport.
        const clicked = await loc.evaluate((el) => (el as HTMLElement).click(), undefined, { timeout: 2_000 }).then(() => true, () => loc.click({ timeout: 2_000, force: true }).then(() => true, () => false));
        if (!clicked) continue;
        await page.waitForTimeout(1_500);
        // It left the slide (a course-frame Back or menu button): stop; the walk restores the slide from its path.
        const now = await snap().catch(() => undefined);
        if (now?.lessonId && node.snap.lessonId && now.lessonId !== node.snap.lessonId) {
          // A button on the slide itself that moves on to a slide not reached yet is a branch: keep it to walk like Next,
          // come back, and go on. One that lands on a slide already reached went back (or to the menu): not a branch.
          // Controls of the course frame were left out above (found on several slides), so this is the slide's own.
          if (back && this.seenLessons.has(now.lessonId)) {
            pending.splice(pending.indexOf(c), 1);
            if (steps.length) node.path = [...node.path, ...steps.splice(0)];
            if (await back()) {
              opened = true;
              break;
            }
          } else if (back) {
            pending.splice(pending.indexOf(c), 1);
            const found = this.branches.get(node) ?? [];
            found.push({ ...c, kind: 'next', reason: undefined, reasonDetail: undefined, targetDescription: `Branch: ${c.targetDescription}` } as Candidate);
            this.branches.set(node, found);
            // Reveal clicks made so far are part of reaching this slide's current look; replays repeat them.
            if (steps.length) node.path = [...node.path, ...steps.splice(0)];
            if (await back()) {
              opened = true;
              break;
            }
          }
          left = true;
          break;
        }
        // A hotspot that opens starts its narration (or at least changes the slide); a locked one does neither.
        const narrating = await playing();
        if (!narrating && strictKey(await snap()) === before) continue;
        // NAV-004: the click did something. Did a layer of the slide open? Only a layer seen opening passes; any other
        // change cannot be judged from outside, and says so.
        if (layersBefore) {
          const after = await cur.evaluate(shownStorylineLayers).catch(() => undefined);
          const opened = after?.some((i) => !layersBefore.includes(i));
          const where = node.state.lessonTitle ?? node.state.title ?? node.state.url;
          this.layerChecks.push(
            opened
              ? check('NAV-004' as RuleId, 'passed', Date.now() - t0, [], { stateId: node.state.id, viewportName: this.viewportName, targetKey: c.locator })
              : check('NAV-004' as RuleId, 'inconclusive', Date.now() - t0, [], { stateId: node.state.id, viewportName: this.viewportName, targetKey: c.locator, reason: 'unsupported_surface', reasonDetail: `Clicking ${c.targetDescription} on "${where}" changed the slide, but no layer was seen opening, so whether it opens its layer could not be judged.` }),
          );
        }
        // The next hotspot usually unlocks when this one's narration ends.
        for (const stopAt = Math.min(until, Date.now() + 90_000); narrating && Date.now() < stopAt && (await playing()); ) await page.waitForTimeout(1_000);
        await page.waitForTimeout(1_000);
        pending.splice(pending.indexOf(c), 1);
        steps.push({ ...c, kind: 'click', adapter: 'gate-rule', force: true, targetDescription: `Automatic reveal: ${c.targetDescription}`, reason: undefined, reasonDetail: undefined } as Candidate);
        opened = true;
        break;
      }
      if (left || (await nextShown())) break;
      if (!opened) await page.waitForTimeout(3_000);
    }
    if (steps.length) {
      node.path = [...node.path, ...steps];
      coverage.push({ reason: 'ambiguous_action', detail: `Next stayed locked on "${node.state.lessonTitle ?? node.state.title ?? node.state.url}", so the scan clicked ${steps.length} of its controls once each to unlock it. Their content was not checked.`, stateId: node.state.id });
    }
  }

  /**
   * Answers the question again with choice number `choice` (0 is the first): dismisses the feedback ("Try again",
   * "Close"), picks that choice and presses Submit. Returns false when there is no such choice or no Submit.
   */
  private async answerAgain(node: Node, page: Page, cur: Page, choice: number, settle: () => Promise<void>): Promise<boolean> {
    const dismiss = cur.locator('role=button[name=/^(try again|retry|ok|okay|close|continue|got it)\\b/i] >> visible=true').first();
    if (await dismiss.count().catch(() => 0)) {
      await dismiss.click({ timeout: 2_000, force: true }).catch(() => undefined);
      await page.waitForTimeout(1_000);
    }
    const options = 'input[type="radio"],input[type="checkbox"],[role="radio"],[role="checkbox"] >> visible=true';
    if ((await cur.locator(options).count().catch(() => 0)) <= choice) return false;
    const submit = await resolveItem(cur, { label: 'Submit' });
    if (!submit) return false;
    try {
      await cur.locator(options).nth(choice).click({ timeout: 3_000, force: true });
      await page.waitForTimeout(500);
      await cur.locator(submit).first().click({ timeout: 3_000, force: true });
    } catch {
      return false;
    }
    await settle();
    node.path = [
      ...node.path,
      { fromStateId: node.state.id, kind: 'click', locator: `${options} >> nth=${choice}`, adapter: 'gate-rule', force: true, targetDescription: `Automatic answer: choice ${choice + 1}` } as Candidate,
      { fromStateId: node.state.id, kind: 'click', locator: submit, adapter: 'gate-rule', force: true, targetDescription: 'Automatic answer: Submit' } as Candidate,
    ];
    return true;
  }

  /**
   * Rise: answers the screen's knowledge checks with the answers stored in the course, so a Continue button that waits
   * for correct answers unlocks. Once per screen; a reviewer's rule for the screen takes precedence. No verdict is made.
   */
  private async answerRiseChecks(
    node: Node,
    page: Page,
    cur: Page,
    settle: () => Promise<void>,
    snap: () => Promise<StateSnapshot>,
    execute: (a: Candidate) => Promise<void>,
    coverage: EngineResult['coverage'],
    describe: (p: Candidate[]) => string[],
  ): Promise<void> {
    if (this.riseAnswered.has(node) || this.gated.has(node)) return;
    this.riseAnswered.add(node);
    // A failed read (the frame was still loading, say) is tried again on later screens, a few times, then reported once.
    if (!this.riseQuestions || (this.riseLoadFailures > 0 && this.riseLoadFailures < 3 && (await this.riseQuestions) === undefined)) this.riseQuestions = loadRiseQuestions(cur);
    const questions = await this.riseQuestions;
    if (questions === undefined && ++this.riseLoadFailures === 3) {
      coverage.push({ reason: 'engine_error', detail: "The course's own data (runtime-data.js) could not be read, so Rise knowledge checks were answered only where a single question and a single Submit button were on screen.", stateId: node.state.id });
    }
    const { steps, skipped } = questions?.length ? await answerRiseKnowledgeChecks(cur, questions, settle, this.riseAnsweredBlocks) : { steps: [], skipped: [] };
    const where = node.state.lessonTitle ?? node.state.title ?? node.state.url;
    // One note per question block for the whole walk, not one per screen it stays visible on.
    for (const s of skipped) {
      if (this.riseNotedBlocks.has(s.blockId)) continue;
      this.riseNotedBlocks.add(s.blockId);
      coverage.push({ reason: 'ambiguous_action', detail: `${capitalizeFirst(s.why)} on "${where}" was not answered automatically, so the walk may stop there.`, stateId: node.state.id });
    }
    if (!steps.length) {
      // Nothing in the course data for this screen (a quiz lesson, or the data could not be read): fall back to the
      // general answerer, which answers one question with one Submit button.
      await this.passGate(node, page, cur, settle, snap, execute, coverage, describe, { riseFallback: true });
      return;
    }
    for (const s of steps) if (s.blockId) this.riseAnsweredBlocks.add(s.blockId);
    node.path = [...node.path, ...steps.map((s) => ({ fromStateId: node.state.id, kind: 'click', locator: s.locator, adapter: 'course-answers', targetDescription: s.description }) as Candidate)];
    node.snap = await snap();
  }

  /** Performs a matching rule's items in order. The clicks become part of the node's path, so replays repeat them. */
  private async passGate(
    node: Node,
    page: Page,
    cur: Page,
    settle: () => Promise<void>,
    snap: () => Promise<StateSnapshot>,
    _execute: (a: Candidate) => Promise<void>,
    coverage: EngineResult['coverage'],
    _describe: (p: Candidate[]) => string[],
    opts: { riseFallback?: boolean } = {},
  ): Promise<void> {
    const gate = (this.deps.gates ?? []).find((g) => {
      const needle = g.unitMatch.trim().toLowerCase();
      if (!needle) return node.path.length === 0;
      const hay = [node.state.lessonTitle, node.state.title, node.state.lessonId].filter(Boolean).join(' | ').toLowerCase();
      return hay.includes(needle);
    });
    // Once per screen. (A rule that matches several screens, such as every quiz question, must run again on each.)
    if (this.gated.has(node)) return;
    let use = gate;
    // On Rise the course-data answerer goes first (after the lesson's blocks are drawn) and calls back here if it had nothing to answer.
    if (!use && this.deps.autoAnswer && (!this.deps.walkOnly || opts.riseFallback)) {
      // No rule for this screen: if it asks a question (answer choices and a Submit button), answer it so the walk can go on.
      const found = await cur.evaluate(() => {
        const v = (el: Element) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        const all = [...document.querySelectorAll('input[type="radio"],input[type="checkbox"],[role="radio"],[role="checkbox"]')];
        return { all: all.length, shown: all.filter(v).length };
      }).catch(() => ({ all: 0, shown: 0 }));
      const submit = found.all ? await resolveItem(cur, { label: 'Submit' }) : undefined;
      if (found.shown && submit) use = { title: 'Automatic answer', unitMatch: '', items: [{ label: '[first option]' }, { label: 'Submit' }], ordered: true };
      // Only once the choices are on screen: earlier they may simply not have appeared yet.
      // (On Rise, several knowledge checks on one screen each have a Submit; the course-data answerer reports those itself.)
      else if (found.shown && !this.unanswered.has(node) && !opts.riseFallback) {
        this.unanswered.add(node);
        coverage.push({ reason: 'ambiguous_action', detail: `"${node.state.lessonTitle ?? node.state.title ?? node.state.url}" has ${found.shown} answer choice(s) on screen but no single Submit button was found, so it was not answered automatically.`, stateId: node.state.id });
      }
    }
    if (!use) return;
    this.gated.add(node);
    const gateRule = use;
    // The scan's own automatic answer is what a learner does; only a reviewer's rule makes the visit assisted.
    const assisted = Boolean(gate);
    const steps: Candidate[] = [];
    for (const item of gateRule.items) {
      if (parseMediaItem(item.label)) {
        coverage.push({ reason: 'not_implemented', detail: `The rule "${gateRule.title}" needs media to finish, which the scan does not wait for while walking the course, so it could not get past "${node.state.title ?? node.state.url}" with it. The rule is still tested as written.`, stateId: node.state.id });
        return;
      }
      const drag = parseDragItem(item.label);
      if (drag) {
        const from = await resolveDragEnd(cur, drag.from);
        const to = await resolveDragEnd(cur, drag.to);
        if (!from || !to) {
          coverage.push({ reason: 'ambiguous_action', detail: `The rule "${gateRule.title}" could not find, or tell apart, ${!from ? `"${drag.from}"` : `"${drag.to}"`} on "${node.state.title ?? node.state.url}", so it could not drag "${drag.from}" to "${drag.to}".`, stateId: node.state.id });
          return;
        }
        try {
          await performDrag(page, cur, from, to);
        } catch {
          coverage.push({ reason: 'engine_error', detail: `The rule "${gateRule.title}" could not drag "${drag.from}" to "${drag.to}" on "${node.state.title ?? node.state.url}".`, stateId: node.state.id });
          return;
        }
        await settle();
        steps.push({ fromStateId: node.state.id, kind: 'click', locator: from, adapter: 'gate-rule', assisted, targetDescription: `${gateRule.title}: drag "${drag.from}" to "${drag.to}"`, dragTo: to } as Candidate);
        continue;
      }
      const selector = await resolveItem(cur, item);
      if (!selector) {
        coverage.push({ reason: 'ambiguous_action', detail: `The rule "${gateRule.title}" could not find or tell apart "${item.label}" on "${node.state.title ?? node.state.url}", so the scan could not get past this screen with it.`, stateId: node.state.id });
        return;
      }
      try {
        await cur.locator(selector).first().click({ timeout: 4_000, force: true });
      } catch {
        coverage.push({ reason: 'engine_error', detail: `The rule "${gateRule.title}" could not click "${item.label}" on "${node.state.title ?? node.state.url}".`, stateId: node.state.id });
        return;
      }
      await settle();
      steps.push({ fromStateId: node.state.id, kind: 'click', locator: selector, adapter: 'gate-rule', assisted, targetDescription: `${gateRule.title}: ${item.label}` } as Candidate);
    }
    if (steps.length) {
      node.path = [...node.path, ...steps];
      node.snap = await snap();
    }
  }

  private async inspectSurfaces(page: Page, ctx: ProviderContext, cur: Page): Promise<{ frames: SurfaceInfo[]; canvases: Array<{ locator: string; width: number; height: number }> }> {
    const frames: SurfaceInfo[] = [];
    // The frame showing the course is what the scan explores, so it is not "not inspected". The wrapper frames around it
    // (an LMS or SCORM driver page) hold the course frame; their own controls are not explored, as for the main page.
    const shown = new Set<Frame>();
    const curFrame: Frame | null = 'mainFrame' in cur ? null : (cur as unknown as Frame);
    for (let f = curFrame; f; f = f.parentFrame()) shown.add(f);
    for (const f of page.frames()) {
      if (f === page.mainFrame() || shown.has(f)) continue;
      const raw = f.url();
      // A SCORM driver's own helper pages (blank.html, AICCComm.html) show the learner nothing.
      if (/\/(blank|AICCComm)\.html?(\?|$)/i.test(raw)) continue;
      if (raw === 'about:blank' || raw === '') continue;
      if (raw === 'about:srcdoc') {
        frames.push({ kind: 'frame_same_origin', frameUrl: 'about:srcdoc' as SurfaceInfo['frameUrl'] & string, reason: 'not_implemented' });
        continue;
      }
      const frameUrl = sanitizeUrl(raw, ctx.config.redaction);
      let origin = '';
      try {
        origin = new URL(raw).origin;
      } catch {
        frames.push({ kind: 'frame_inaccessible', frameUrl, reason: 'inaccessible_frame' });
        continue;
      }
      if (!raw.startsWith('http')) {
        frames.push({ kind: 'frame_inaccessible', frameUrl, reason: 'inaccessible_frame' });
        continue;
      }
      if (!ctx.config.scope.allowedOrigins.includes(origin)) {
        frames.push({ kind: 'frame_cross_origin', frameUrl, reason: 'out_of_scope' });
        continue;
      }
      const ok = await Promise.race([f.evaluate(() => document.readyState).then(() => true, () => false), new Promise<boolean>((r) => setTimeout(() => r(false), 2_000))]);
      // In-scope, scriptable frames are reachable, but the generic adapter does not yet explore controls inside frames.
      frames.push(ok ? { kind: 'frame_same_origin', frameUrl, reason: 'not_implemented' } : { kind: 'frame_inaccessible', frameUrl, reason: 'inaccessible_frame' });
    }
    const { canvases } = await cur.evaluate(surfaceScan).catch(() => ({ canvases: [] }));
    return { frames, canvases };
  }
}

/**
 * Finds the one visible control a rule item names, and returns a selector that finds it again in a later replay. A
 * locator written by the reviewer is used as given. Names are matched as exact accessible names first, then as text.
 */
async function resolveItem(root: Page, item: { label: string; locator?: string }): Promise<string | undefined> {
  const visibleOnly = (sel: string) => `${sel} >> visible=true`;
  const one = async (sel: string) => (await root.locator(sel).count().catch(() => 0)) === 1;
  if (item.locator) return (await one(visibleOnly(item.locator))) ? visibleOnly(item.locator) : undefined;
  const q = item.label.replace(/"/g, '\\"');
  for (const sel of [`role=button[name="${q}"i]`, `role=radio[name="${q}"i]`, `role=checkbox[name="${q}"i]`, `role=link[name="${q}"i]`, `role=tab[name="${q}"i]`]) {
    if (await one(visibleOnly(sel))) return visibleOnly(sel);
  }
  // "[first option]" means the first answer choice on the screen, for rules that only need some answer given (any quiz question).
  if (/^\[first (option|answer)\]$/i.test(item.label.trim())) {
    const sel = visibleOnly('input[type="radio"],input[type="checkbox"],[role="radio"],[role="checkbox"]');
    return (await root.locator(sel).count().catch(() => 0)) > 0 ? `${sel} >> nth=0` : undefined;
  }
  // Players that draw an answer as graphics (Storyline) keep the real radio button or checkbox beside it, named by that text.
  const inputId = await root
    .evaluate((label) => {
      const want = label.toLowerCase();
      const hits = [...document.querySelectorAll('input[type="radio"],input[type="checkbox"]')].filter((i) => {
        const named = (i.getAttribute('aria-labelledby') ?? '').split(/\s+/).filter(Boolean).map((id) => document.getElementById(id)?.textContent ?? '').join(' ');
        return `${named} ${i.getAttribute('aria-label') ?? ''}`.toLowerCase().includes(want);
      });
      return hits.length === 1 && hits[0]!.id ? hits[0]!.id : null;
    }, item.label)
    .catch(() => null);
  if (inputId && (await one(visibleOnly(`[id="${inputId}"]`)))) return visibleOnly(`[id="${inputId}"]`);
  for (const sel of [`text="${q}"`, `text=${item.label}`]) {
    if (await one(visibleOnly(sel))) return visibleOnly(sel);
  }
  return undefined;
}

/** Whether narration, audio or video is playing on the page (slide players unlock controls when it ends). */
function mediaPlaying(root: Page): Promise<boolean> {
  return root.evaluate(() => [...document.querySelectorAll('audio,video')].some((m) => !(m as HTMLMediaElement).paused && !(m as HTMLMediaElement).ended)).catch(() => false);
}

function signatureOf(s: StateSnapshot): string {
  return createHash('sha256').update(JSON.stringify(s)).digest('hex');
}

function pageKey(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return url;
  }
}


function toAction(runId: TraversalAction['runId'], c: Candidate & { toStateId?: StateId; durationMs?: number }, outcome: ActionOutcome): TraversalAction & { rawHref?: string } {
  return { ...c, id: newId<ActionId>(), runId, outcome };
}

function stripInternal(a: TraversalAction & { rawHref?: string }): TraversalAction {
  const { rawHref: _drop, ...rest } = a;
  return rest;
}

function stepText(a: Candidate): string {
  switch (a.kind) {
    case 'select_tab':
      return `Select ${a.targetDescription}.`;
    case 'expand':
      return `Expand ${a.targetDescription}.`;
    case 'open_dialog':
      return `Activate ${a.targetDescription}.`;
    case 'close_dialog':
      return `Activate ${a.targetDescription}.`;
    case 'navigate':
      return `Follow ${a.targetDescription}${a.href ? ` (${a.href})` : ''}.`;
    default:
      return `Activate ${a.targetDescription}.`;
  }
}

function budgetLabel(r: ReasonCode): string {
  return { budget_states: 'maximum states', budget_depth: 'maximum depth', budget_pages: 'maximum pages', budget_runtime: 'runtime limit' }[r as string] ?? r;
}

function capitalizeFirst(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function controlKeyOf(a: { targetDescription: string; locator?: string }): string {
  return `${a.targetDescription}|${a.locator ?? ''}`;
}

/** Stable identity of how a screen was reached (descriptions of the actions, in order). */
export function pathKeyOf(path: Array<{ targetDescription: string }>): string {
  return path.map((p) => p.targetDescription).join(' > ');
}
