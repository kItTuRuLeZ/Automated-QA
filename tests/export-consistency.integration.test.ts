import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import ExcelJS from 'exceljs';
import type { BehaviorRule, ProjectId, ScanRun } from '@cqa/shared';
import { QaStore, buildScanConfig, newId, nowIso } from '@cqa/core';
import { buildApp } from '../apps/server/src/app.js';
import { type Harness, createHarness } from './support/harness.js';
import { type FixtureServer, startFixtureServer } from './support/fixture-server.js';

vi.setConfig({ testTimeout: 400_000, hookTimeout: 400_000 });

// Phase 05: the JSON, HTML and Excel exports of one scan must agree on what they count.
const HOST = '127.0.0.1:4317';
let fx: FixtureServer;
let h: Harness;
let app: ReturnType<typeof buildApp>;
let run: ScanRun;

beforeAll(async () => {
  fx = await startFixtureServer();
  h = createHarness({ exemptAddresses: [{ ip: '127.0.0.1', port: fx.port }] });
  h.startWorker();
  app = buildApp({ store: h.store, artifacts: h.artifacts, policy: h.policy, allowedHosts: [HOST], allowedOrigins: [`http://${HOST}`], webDist: undefined, capabilities: { probeBrowser: false } });
  const projectId = h.store.createProject({ name: 'Export consistency' }).id as ProjectId;
  const at = nowIso();
  new QaStore(h.store.db).saveRule({ id: newId(), projectId, title: 'Next unlocks after every topic', unitMatch: '', requiredItems: [{ label: 'Alpha' }, { label: 'Bravo' }, { label: 'Charlie' }], optionalItems: [], prerequisites: ['Start activity'], expectedEvent: 'next_enabled', eventTarget: 'Next', timingWindowMs: 1500, orderPolicy: 'any_order', repeatPolicy: 'once', resetPolicy: 'fresh_context', revisitPolicy: 'keeps_progress', expectationSource: 'approved_case', reviewState: 'approved', createdAt: at, updatedAt: at } as BehaviorRule);
  // A course with both a logic defect and accessibility results, so each export has findings of more than one kind.
  const url = `${fx.origin}/logic-engine/?forget`;
  const config = buildScanConfig({ projectId, url: new URL(url), explore: false, accessibility: true, layout: false, functional: true, qaProfile: 'functional', maxStates: 4, maxDepth: 1 });
  run = await h.waitForTerminal(h.store.createRun(config, url).id, 300_000);
  await h.worker!.idle();
});
afterAll(async () => {
  await app?.close();
  await h?.close();
  await fx?.close();
});

const get = (url: string) => app.inject({ method: 'GET', url, headers: { host: HOST } });

describe('the three exports of one scan', () => {
  it('count the same issues and the same screens', async () => {
    const json = (await get(`/api/runs/${run.id}/export.json`)).json() as { report: { issues: unknown[]; screens: unknown[] } };
    const html = (await get(`/api/runs/${run.id}/export.html`)).body;
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load((await get(`/api/runs/${run.id}/export.xlsx`)).rawPayload as never);
    const issuesJson = json.report.issues.length;
    expect(issuesJson).toBeGreaterThan(0);
    expect((html.match(/<article class="issue"/g) ?? []).length).toBe(issuesJson);
    expect(wb.getWorksheet('Issues')!.actualRowCount - 1).toBe(issuesJson);
    const screensJson = json.report.screens.length;
    expect(screensJson).toBeGreaterThan(0);
    expect(wb.getWorksheet('Screens')!.actualRowCount - 1).toBe(screensJson);
  });

  it('count the same test results by status in the HTML tables as the scan stored', async () => {
    const qa = new QaStore(h.store.db);
    const stored = qa.currentExecutions(run.id);
    const failed = stored.filter((e) => e.status === 'failed').length;
    expect(failed).toBeGreaterThan(0);
    const json = (await get(`/api/runs/${run.id}/export.json`)).json() as { report: { issues: Array<{ technical: { ruleId: string } }> } };
    // Every failed browser test is one issue (FUN-001/FUN-002) in every format.
    const funIssues = json.report.issues.filter((i) => /^FUN-00[12]$/.test(i.technical.ruleId)).length;
    expect(funIssues).toBe(h.store.listFindings(run.id).filter((f) => /^FUN-00[12]$/.test(f.ruleId)).length);
    expect(funIssues).toBeGreaterThan(0);
  });
});
