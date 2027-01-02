import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { BehaviorRule, ProjectId, RuleItem } from '@cqa/shared';
import { QaStore, buildScanConfig, newId, nowIso } from '@cqa/core';
import { type Harness, createHarness } from './support/harness.js';
import { type FixtureServer, startFixtureServer } from './support/fixture-server.js';

/**
 * Phase 04: each part of a behavior rule that the scan now uses (prerequisites, reset policy, a frame, drags, media,
 * leaving and coming back, once or every time, a reset control) is tested on a working copy (it passes) and a broken one
 * (it fails), and a rule nobody approved never gives a verdict.
 */
vi.setConfig({ testTimeout: 300_000, hookTimeout: 120_000 });

let fx: FixtureServer;
let h: Harness;
let qa: QaStore;

beforeAll(async () => {
  fx = await startFixtureServer();
  h = createHarness({ exemptAddresses: [{ ip: '127.0.0.1', port: fx.port }] });
  qa = new QaStore(h.store.db);
  h.startWorker();
});
afterAll(async () => {
  await h?.close();
  await fx?.close();
});

const topics: RuleItem[] = [{ label: 'Alpha' }, { label: 'Bravo' }, { label: 'Charlie' }];
const chips: RuleItem[] = [{ label: 'drag: Chip One -> Zone A' }, { label: 'drag: Chip Two -> Zone B' }];

function rule(projectId: string, over: Partial<BehaviorRule>): BehaviorRule {
  const at = nowIso();
  return { id: newId<string & { __brand: 'rule' }>(), projectId, title: 'Next unlocks after every topic', unitMatch: '', requiredItems: topics, optionalItems: [], prerequisites: ['Start activity'], expectedEvent: 'next_enabled', eventTarget: 'Next', timingWindowMs: 1500, orderPolicy: 'any_order', repeatPolicy: 'once', resetPolicy: 'fresh_context', expectationSource: 'approved_case', reviewState: 'approved', createdAt: at, updatedAt: at, ...over } as BehaviorRule;
}

async function scan(path: string, over: Partial<BehaviorRule>, query = '') {
  const project = h.store.createProject({ name: `Rule engine ${path}${query}` });
  qa.saveRule(rule(project.id, over));
  const url = `${fx.origin}/${path}/${query}`;
  const config = buildScanConfig({ projectId: project.id as ProjectId, url: new URL(url), explore: false, accessibility: false, layout: false, functional: true, qaProfile: 'functional', maxStates: 4, maxDepth: 1 });
  const run = await h.waitForTerminal(h.store.createRun(config, url).id, 280_000);
  await h.worker!.idle();
  const execs = qa.currentExecutions(run.id);
  const one = (id: string) => {
    const e = execs.filter((x) => x.definitionId === id && x.instanceId?.startsWith('rule:') !== true);
    const mine = execs.filter((x) => x.definitionId === id);
    return (e.length ? e : mine)[0]!;
  };
  return { run, one, findings: () => h.store.listFindings(run.id).filter((f) => f.ruleId === 'FUN-002') };
}

describe('prerequisites', () => {
  it('are done before each test, so a screen that needs a Start press is tested (positive, omission, duplicate)', async () => {
    const { one } = await scan('logic-engine', {});
    for (const id of ['LOG-01', 'LOG-02', 'LOG-03', 'LOG-04']) expect(one(id).status, `${id}: ${one(id).reason ?? one(id).actual}`).toBe('passed');
    expect(one('LOG-01').trace.some((t) => /Prerequisite: Activate "Start activity"/.test(t.detail))).toBe(true);
  });

  it('one that cannot be done leaves the test blocked, never failed', async () => {
    const { one, findings } = await scan('logic-engine', { prerequisites: ['Begin the quest'] });
    expect(one('LOG-01').status).toBe('blocked');
    expect(one('LOG-01').reason).toMatch(/prerequisite "Begin the quest" could not be done/);
    expect(findings()).toEqual([]);
  });
});

describe('rules inside a frame', () => {
  it('finds the items and the event in the frame', async () => {
    const { one } = await scan('logic-frame', {});
    expect(one('LOG-01').status, one('LOG-01').reason).toBe('passed');
    expect(one('LOG-01').trace.some((t) => /inside a frame/.test(t.detail))).toBe(true);
  });
});

describe('leaving and coming back (revisit)', () => {
  it('keeps progress: passes when the course saves it, fails when it forgets', async () => {
    const good = await scan('logic-engine', { revisitPolicy: 'keeps_progress' });
    expect(good.one('LOG-06').status, good.one('LOG-06').reason).toBe('passed');
    const bad = await scan('logic-engine', { revisitPolicy: 'keeps_progress' }, '?forget');
    expect(bad.one('LOG-06').status).toBe('failed');
    expect(bad.one('LOG-06').reason).toMatch(/progress made before leaving the screen was lost/);
  });

  it('starts over: passes when the course forgets, fails when it keeps progress', async () => {
    const good = await scan('logic-engine', { revisitPolicy: 'starts_over' }, '?forget');
    expect(good.one('LOG-06').status, good.one('LOG-06').reason).toBe('passed');
    const bad = await scan('logic-engine', { revisitPolicy: 'starts_over' });
    expect(bad.one('LOG-06').status).toBe('failed');
  });

  it('is not tested when the rule does not say what should happen', async () => {
    const { one } = await scan('logic-engine', {});
    expect(one('LOG-06').status).toBe('not_applicable');
    expect(one('LOG-06').reason).toMatch(/does not say what leaving the screen and coming back does/);
  });
});

describe('once or every time (frequency)', () => {
  const msg = { expectedEvent: 'message_shown' as const, eventTarget: 'All topics reviewed' };
  it('a message that should appear once passes, and fails when it appears again', async () => {
    const good = await scan('logic-engine', msg, '?transient');
    expect(good.one('LOG-07').status, good.one('LOG-07').reason).toBe('passed');
    const bad = await scan('logic-engine', msg, '?transient&twice');
    expect(bad.one('LOG-07').status).toBe('failed');
    expect(bad.one('LOG-07').reason).toMatch(/happened again/);
  });

  it('a message that never goes away cannot show a repeat, so a person checks it', async () => {
    const { one } = await scan('logic-engine', msg);
    expect(one('LOG-07').status).toBe('manual_review_required');
    expect(one('LOG-07').reason).toMatch(/still showing from the first time/);
  });

  it('a message that should appear every time passes when it does, and fails when it does not', async () => {
    const good = await scan('logic-engine', { ...msg, repeatPolicy: 'repeatable' }, '?transient&twice');
    expect(good.one('LOG-07').status, good.one('LOG-07').reason).toBe('passed');
    const bad = await scan('logic-engine', { ...msg, repeatPolicy: 'repeatable' }, '?transient');
    expect(bad.one('LOG-07').status).toBe('failed');
  });

  it('is not judged for an event that cannot be counted', async () => {
    const { one } = await scan('logic-engine', {});
    expect(one('LOG-07').status).toBe('not_applicable');
  });
});

describe('the reset control', () => {
  it('is not tested for a rule with one item: there is no partial progress to clear', async () => {
    const { one } = await scan('logic-engine', { resetControl: 'Start over', requiredItems: [{ label: 'Alpha' }] });
    expect(one('LOG-08').status).toBe('not_applicable');
  });

  it('passes when it clears progress, and fails when it only clears the display', async () => {
    const good = await scan('logic-engine', { resetControl: 'Start over' });
    expect(good.one('LOG-08').status, good.one('LOG-08').reason).toBe('passed');
    const bad = await scan('logic-engine', { resetControl: 'Start over' }, '?badreset');
    expect(bad.one('LOG-08').status).toBe('failed');
    expect(bad.one('LOG-08').reason).toMatch(/did not clear the progress/);
  });
});

describe('reset policy between scenarios', () => {
  it('"reload" keeps what the course saved in the browser, so later tries are not clean: they are blocked, never a defect', async () => {
    const { one, findings } = await scan('logic-engine', { resetPolicy: 'reload' });
    // LOG-02 runs several omission scenarios; after the first, saved progress carries over and the screen is not clean.
    const e = one('LOG-02');
    expect(e.trace.some((t) => /Reset policy "reload"/.test(t.detail))).toBe(true);
    expect(e.status).toBe('blocked');
    expect(e.reason).toMatch(/could not start from a clean screen/);
    expect(findings()).toEqual([]);
  });

  it('"none" runs the tries one after another on the same screen, and never reports carried-over state as a defect', async () => {
    const { one, findings } = await scan('logic-engine', { resetPolicy: 'none' });
    expect(one('LOG-02').trace.some((t) => /Reset policy "none"/.test(t.detail))).toBe(true);
    expect(one('LOG-02').status).toBe('blocked');
    expect(findings()).toEqual([]);
  });

  it('"reload" on a course that saves nothing behaves like a fresh copy', async () => {
    const { one } = await scan('logic-engine', { resetPolicy: 'reload' }, '?forget');
    expect(one('LOG-02').status, one('LOG-02').reason).toBe('passed');
  });
});

describe('drag and drop', () => {
  const drag = { requiredItems: chips, prerequisites: [] };
  it('correct drops fire the event; a wrong target and an empty spot do not (positive, negative, omission)', async () => {
    const { one } = await scan('logic-drag', drag);
    for (const id of ['DND-01', 'DND-02', 'DND-03', 'LOG-01', 'LOG-02']) expect(one(id).status, `${id}: ${one(id).reason ?? one(id).actual}`).toBe('passed');
    expect(one('DND-03').trace.some((t) => /away from every target/.test(t.detail))).toBe(true);
  });

  it('a course that accepts any zone fails the wrong-target check', async () => {
    const { one } = await scan('logic-drag', drag, '?anyzone');
    expect(one('DND-02').status).toBe('failed');
    expect(one('DND-01').status).toBe('passed');
  });

  it('a course that accepts a drop anywhere fails the outside check', async () => {
    const { one } = await scan('logic-drag', drag, '?anywhere');
    expect(one('DND-03').status).toBe('failed');
  });

  it('a drag that does nothing is never a pass for the wrong-target or outside checks', async () => {
    // The drag items name chips that are not on this screen's targets: nothing the scan does completes the rule.
    const { one } = await scan('logic-drag', { requiredItems: [{ label: 'drag: Chip One -> Zone B' }, { label: 'drag: Chip Two -> Zone A' }], prerequisites: [] });
    expect(one('DND-01').status).toBe('failed');
    expect(one('DND-02').status).toBe('blocked');
    expect(one('DND-03').status).toBe('blocked');
  });
});

describe('media gates', () => {
  const media = { requiredItems: [{ label: 'Open policy' }, { label: 'media: Play narration' }], prerequisites: [] };
  it('starting the narration is not enough, and its end unlocks Next', async () => {
    const { one } = await scan('logic-media-gate', media);
    expect(one('LOG-09').status, one('LOG-09').reason).toBe('passed');
    expect(one('MED-01').status, one('MED-01').reason).toBe('passed');
  });

  it('a course that unlocks on play fails LOG-09 and MED-01, and one that never unlocks fails MED-01', async () => {
    const early = await scan('logic-media-gate', media, '?early');
    expect(early.one('LOG-09').status).toBe('failed');
    expect(early.one('MED-01').status).toBe('failed');
    expect(early.one('MED-01').reason).toMatch(/before the media finished/);
    const never = await scan('logic-media-gate', media, '?never');
    expect(never.one('MED-01').status).toBe('failed');
    // Holding the media back proves nothing when finishing it does not work either.
    expect(never.one('LOG-09').status).toBe('blocked');
  });
});

describe('an unapproved or inferred rule never gives a verdict', () => {
  it('a draft rule on a broken course gives "needs review" for every new case, and no defect', async () => {
    const { one, findings } = await scan('logic-drag', { requiredItems: chips, prerequisites: [], reviewState: 'draft' }, '?anyzone');
    for (const id of ['DND-01', 'DND-02', 'DND-03']) expect(one(id).status, id).toBe('inconclusive');
    expect(one('DND-02').reason).toMatch(/Provisional.*draft/);
    expect(findings()).toEqual([]);
  });

  it('an inferred rule on a working course gives no pass', async () => {
    const { one } = await scan('logic-engine', { resetControl: 'Start over', revisitPolicy: 'keeps_progress', expectationSource: 'observed_hypothesis' });
    for (const id of ['LOG-01', 'LOG-06', 'LOG-08']) expect(one(id).status, id).toBe('inconclusive');
  });
});

describe('evidence and attempts (Phase 05)', () => {
  it('every try of a rule is recorded with its own trace and a screenshot after its last action', async () => {
    const { one } = await scan('logic-engine', {});
    const e = one('LOG-02');
    expect(e.status).toBe('passed');
    expect(e.attempts!.length).toBeGreaterThan(1);
    for (const a of e.attempts!) {
      expect(a.evidenceIds.length, a.name).toBe(1);
      expect(a.traceTo).toBeGreaterThan(a.traceFrom);
    }
    // The execution's own picture is the last try's, taken on the screen where that try ended.
    expect(e.evidenceIds[0]).toBe(e.attempts![e.attempts!.length - 1]!.evidenceIds[0]);
  });

  it('a failed rule has a screenshot of the failing try, and its finding links it', async () => {
    const { one, findings } = await scan('logic-engine', { revisitPolicy: 'keeps_progress' }, '?forget');
    const e = one('LOG-06');
    expect(e.status).toBe('failed');
    expect(e.evidenceIds.length).toBeGreaterThan(0);
    expect(e.evidenceNote).toBeUndefined();
    const ev = h.store.getEvidence(e.evidenceIds);
    expect(ev.some((x) => x.kind === 'screenshot')).toBe(true);
    expect(findings().every((f) => f.evidenceIds.length > 0)).toBe(true);
  });

  it('no failed result in these scans is left without evidence or a stated reason', async () => {
    for (const q of ['?forget', '?twice', '?badreset']) {
      const { run } = await scan('logic-engine', { resetControl: 'Start over', revisitPolicy: 'keeps_progress' }, q);
      for (const e of qa.currentExecutions(run.id).filter((x) => x.status === 'failed')) {
        expect(e.evidenceIds.length > 0 || Boolean(e.evidenceNote), `${q} ${e.definitionId}`).toBe(true);
      }
    }
  });
});
