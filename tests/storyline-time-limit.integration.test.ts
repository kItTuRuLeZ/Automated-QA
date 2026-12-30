import { mkdtempSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ScanRun } from '@cqa/shared';
import { QaStore } from '@cqa/core';
import { buildApp } from '../apps/server/src/app.js';
import { createPackageServer } from '../apps/server/src/package-server.js';
import { type Harness, createHarness } from './support/harness.js';
import { makeZip } from './support/packages.js';
import { storylineCourseFiles } from './support/storyline-course.js';

vi.setConfig({ testTimeout: 300_000, hookTimeout: 120_000 });

const HOST = '127.0.0.1:4317';
const hdr = { host: HOST, 'x-qa-request': '1' };

let h: Harness;
let app: ReturnType<typeof buildApp>;
let pkgServer: http.Server;
let qa: QaStore;

beforeAll(async () => {
  const probe = http.createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  const pkgPort = (probe.address() as AddressInfo).port;
  await new Promise((r) => probe.close(r));
  h = createHarness({ exemptAddresses: [{ ip: '127.0.0.1', port: pkgPort }] });
  const dir = mkdtempSync(path.join(tmpdir(), 'cqa-storyline-limit-'));
  pkgServer = createPackageServer({ root: dir, port: pkgPort });
  await new Promise<void>((r) => pkgServer.listen(pkgPort, '127.0.0.1', r));
  app = buildApp({ store: h.store, artifacts: h.artifacts, policy: h.policy, allowedHosts: [HOST], allowedOrigins: [`http://${HOST}`], packages: { dir, port: pkgPort } });
  qa = new QaStore(h.store.db);
});
afterAll(async () => {
  await app?.close();
  await new Promise((r) => pkgServer?.close(r));
  await h?.close();
});

describe('a Storyline walk that runs out of time', () => {
  it('says the scan stopped at its time limit, not that no control led to the slides it did not reach', async () => {
    const projectId = h.store.createProject({ name: 'Storyline time limit' }).id;
    const up = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/packages?filename=story.zip`, headers: { ...hdr, 'content-type': 'application/zip' }, payload: makeZip(storylineCourseFiles()) });
    expect(up.statusCode, up.body).toBe(201);
    const res = await app.inject({ method: 'POST', url: `/api/packages/${(up.json() as { id: string }).id}/scans`, headers: { ...hdr, 'content-type': 'application/json' }, payload: { acknowledgeLocalExecution: true, qaProfile: 'full', explore: true, functional: true, autoAnswer: true, accessibility: false, layout: false, scorm: { enabled: false } } });
    expect(res.statusCode, res.body).toBe(201);
    const runId = (res.json() as { runs: ScanRun[] }).runs[0]!.id;
    // Far too little time for the whole course: the walk gets past the first slides and then the clock runs out.
    h.store.db.prepare("UPDATE scan_runs SET config_json = json_set(config_json, '$.budgets.maxRuntimeMs', 25000) WHERE id = ?").run(runId);
    h.startWorker();
    await h.waitForTerminal(runId, 240_000);
    await h.worker!.idle();

    const slides = qa.listUnits(runId).filter((u) => u.kind === 'slide');
    const missed = slides.filter((u) => !u.visitedAt);
    expect(missed.length).toBeGreaterThan(1);
    for (const u of missed.filter((x) => x.title !== 'Bonus')) expect(u.notReachedReason).toMatch(/stopped at one of its limits/);
    const cov4 = h.store.listCheckResults(runId).find((c) => c.ruleId === 'COV-004');
    expect(cov4?.outcome).toBe('needs_review');
  });
});
