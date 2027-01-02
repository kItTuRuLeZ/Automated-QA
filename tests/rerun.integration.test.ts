import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 600_000, hookTimeout: 120_000 });
import type { BehaviorRule, ProjectId, RuleItem, ScanRun } from '@cqa/shared';
import { QaStore, buildScanConfig, compareRuns, newId, nowIso } from '@cqa/core';
import { buildApp } from '../apps/server/src/app.js';
import { type Harness, createHarness } from './support/harness.js';
import { type FixtureServer, startFixtureServer } from './support/fixture-server.js';

// Targeted rerun (Phase 05): one failed test, or one screen, run again as a new scan linked to the old one.
const HOST = '127.0.0.1:4317';
let fx: FixtureServer;
let h: Harness;
let qa: QaStore;
let app: ReturnType<typeof buildApp>;

beforeAll(async () => {
  fx = await startFixtureServer();
  h = createHarness({ exemptAddresses: [{ ip: '127.0.0.1', port: fx.port }] });
  qa = new QaStore(h.store.db);
  h.startWorker();
  app = buildApp({ store: h.store, artifacts: h.artifacts, policy: h.policy, allowedHosts: [HOST], allowedOrigins: [`http://${HOST}`], webDist: undefined, capabilities: { probeBrowser: false } });
});
afterAll(async () => {
  await app?.close();
  await h?.close();
  await fx?.close();
});

const topics: RuleItem[] = [{ label: 'Alpha' }, { label: 'Bravo' }, { label: 'Charlie' }];
const post = (url: string, payload: unknown) => app.inject({ method: 'POST', url, headers: { host: HOST, 'x-qa-request': '1', 'content-type': 'application/json' }, payload: payload as object });

async function firstScan(flags: string): Promise<{ run: ScanRun; projectId: ProjectId }> {
  fx.setRerunFlags(flags);
  const projectId = h.store.createProject({ name: `Rerun ${flags || 'fixed'} ${newId()}` }).id as ProjectId;
  const at = nowIso();
  qa.saveRule({ id: newId(), projectId, title: 'Next unlocks after every topic', unitMatch: '', requiredItems: topics, optionalItems: [], prerequisites: ['Start activity'], expectedEvent: 'next_enabled', eventTarget: 'Next', timingWindowMs: 1500, orderPolicy: 'any_order', repeatPolicy: 'once', resetPolicy: 'fresh_context', revisitPolicy: 'keeps_progress', expectationSource: 'approved_case', reviewState: 'approved', createdAt: at, updatedAt: at } as BehaviorRule);
  const url = `${fx.origin}/logic-rerun/`;
  const config = buildScanConfig({ projectId, url: new URL(url), explore: false, accessibility: true, layout: false, functional: true, qaProfile: 'functional', maxStates: 4, maxDepth: 1 });
  const run = await h.waitForTerminal(h.store.createRun(config, url).id, 280_000);
  await h.worker!.idle();
  return { run, projectId };
}

async function rerun(priorId: string, body: { executionId?: string; unitId?: string }): Promise<ScanRun> {
  const res = await post(`/api/runs/${priorId}/rerun`, body);
  expect(res.statusCode, res.body).toBe(201);
  const run = await h.waitForTerminal((res.json() as ScanRun).id, 280_000);
  await h.worker!.idle();
  return run;
}

const failedLog06 = (runId: string) => qa.currentExecutions(runId).find((e) => e.definitionId === 'LOG-06' && e.status === 'failed');

describe('rerun one failed test', () => {
  it('runs only that test, and says "still failing" when the course is unchanged', async () => {
    const { run } = await firstScan('forget');
    const e = failedLog06(run.id);
    expect(e, 'LOG-06 should fail on a course that forgets progress').toBeDefined();
    const again = await rerun(run.id, { executionId: e!.id });
    expect(again.retestOfRunId).toBe(run.id);
    expect(again.config.focus?.items.map((i) => i.caseId)).toEqual(['LOG-06']);
    const ids = new Set(qa.currentExecutions(again.id).map((x) => x.definitionId));
    expect([...ids]).toEqual(['LOG-06']);
    const cmp = compareRuns(h.store, run.id, again.id)!;
    const f = cmp.findings.find((x) => x.title.startsWith('LOG-06'));
    expect(f?.status).toBe('persistent');
    // The earlier scan is never changed.
    expect(failedLog06(run.id)).toBeDefined();
  });

  it('says "fixed" when the course was fixed in between, and other results are not retested', async () => {
    const { run } = await firstScan('forget');
    const e = failedLog06(run.id)!;
    fx.setRerunFlags('');
    const again = await rerun(run.id, { executionId: e.id });
    expect(qa.currentExecutions(again.id).find((x) => x.definitionId === 'LOG-06')?.status).toBe('passed');
    const cmp = compareRuns(h.store, run.id, again.id)!;
    expect(cmp.findings.find((x) => x.title.startsWith('LOG-06'))?.status).toBe('resolved');
    // Findings the rerun did not look at (accessibility ran in the first scan only) are never called fixed.
    for (const f of cmp.findings.filter((x) => !x.title.startsWith('LOG-06'))) expect(f.status, f.title).not.toBe('resolved');
  });
});

describe('rerun one screen', () => {
  it('runs every test on that screen again, and only those', async () => {
    const { run } = await firstScan('forget');
    const unitId = failedLog06(run.id)!.unitId!;
    const again = await rerun(run.id, { unitId });
    expect(again.config.focus?.items.map((i) => i.caseId)).toEqual([undefined]);
    const execs = qa.currentExecutions(again.id);
    expect(execs.length).toBeGreaterThan(3);
    expect(execs.every((x) => x.scope === 'functional')).toBe(true);
    expect(execs.find((x) => x.definitionId === 'LOG-06')?.status).toBe('failed');
  });

  it('refuses a test result from another scan, and a file check', async () => {
    const { run } = await firstScan('forget');
    const other = await firstScan('forget');
    expect((await post(`/api/runs/${run.id}/rerun`, { executionId: failedLog06(other.run.id)!.id })).statusCode).toBe(404);
    expect((await post(`/api/runs/${run.id}/rerun`, {})).statusCode).toBe(400);
  });
});

describe('after a rerun', () => {
  it('a retest of the rerun checks the whole course again with the full scan\'s settings', async () => {
    const { run } = await firstScan('forget');
    const again = await rerun(run.id, { executionId: failedLog06(run.id)!.id });
    const res = await post(`/api/runs/${again.id}/retest`, {});
    expect(res.statusCode, res.body).toBe(201);
    const full = res.json() as ScanRun;
    expect(full.config.focus).toBeUndefined();
    expect(full.config.engines.accessibility).toBe(true);
    expect(full.config.engines.functional).toBe(true);
    h.store.requestCancel(full.id);
  });

  it('a rerun item that finds nothing to run is reported as not tested, never as clean', async () => {
    const { run } = await firstScan('forget');
    const unit = qa.listUnits(run.id).find((u) => u.id === failedLog06(run.id)!.unitId)!;
    const cfg = { ...run.config, focus: { label: 'A screen that is gone', items: [{ caseId: 'LOG-06', title: 'No such screen', order: 999 }] } };
    const r = await h.waitForTerminal(h.store.createRun(cfg, h.store.getRunTargetUrl(run.id)!, run.id).id, 280_000);
    await h.worker!.idle();
    expect(unit).toBeDefined();
    expect(qa.currentExecutions(r.id)).toEqual([]);
    const fun = h.store.listCheckResults(r.id).filter((c) => c.ruleId === 'FUN-001');
    expect(fun.some((c) => c.outcome === 'not_tested' && /No such screen/.test(c.reasonDetail ?? ''))).toBe(true);
  });
});

describe('finish what a stopped scan left unfinished', () => {
  it('runs only the tests the scan did not finish, and refuses when nothing was left', async () => {
    const { run } = await firstScan('');
    expect((await post(`/api/runs/${run.id}/rerun`, { unfinished: true })).statusCode).toBe(400);
    const count = async () => (await app.inject({ method: 'GET', url: `/api/runs/${run.id}/unfinished`, headers: { host: HOST } })).json().count;
    expect(await count()).toBe(0); // so the report does not offer to finish anything
    // A value that is not exactly true is not a request to finish unfinished tests.
    expect((await post(`/api/runs/${run.id}/rerun`, { unfinished: 'yes' })).statusCode).toBe(400);
    // As a worker that stopped mid-test leaves it: the test that was running becomes an error.
    const e = qa.currentExecutions(run.id).find((x) => x.definitionId === 'LOG-03')!;
    qa.updateExecution(e.id, { status: 'error', reason: 'The worker stopped before this scan finished.' });
    expect(await count()).toBe(1);
    const again = await rerun(run.id, { unfinished: true });
    expect(again.config.focus?.label).toMatch(/did not finish/);
    const execs = qa.currentExecutions(again.id);
    expect([...new Set(execs.map((x) => x.definitionId))]).toEqual(['LOG-03']);
    expect(execs[0]!.status).toBe('passed');
    // It found its test, so it reports nothing as not tested.
    expect(h.store.listCheckResults(again.id).filter((c) => c.outcome === 'not_tested' && /rerun could not run/.test(c.reasonDetail ?? ''))).toEqual([]);
  });
});
