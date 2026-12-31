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
import { riseCourseFiles } from './support/rise-course.js';

vi.setConfig({ testTimeout: 400_000, hookTimeout: 120_000 });

const HOST = '127.0.0.1:4317';
const hdr = { host: HOST, 'x-qa-request': '1' };

let h: Harness;
let app: ReturnType<typeof buildApp>;
let pkgServer: http.Server;
let qa: QaStore;
let projectId = '';

beforeAll(async () => {
  const probe = http.createServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  const pkgPort = (probe.address() as AddressInfo).port;
  await new Promise((r) => probe.close(r));
  h = createHarness({ exemptAddresses: [{ ip: '127.0.0.1', port: pkgPort }] });
  const dir = mkdtempSync(path.join(tmpdir(), 'cqa-rise-'));
  pkgServer = createPackageServer({ root: dir, port: pkgPort });
  await new Promise<void>((r) => pkgServer.listen(pkgPort, '127.0.0.1', r));
  app = buildApp({ store: h.store, artifacts: h.artifacts, policy: h.policy, allowedHosts: [HOST], allowedOrigins: [`http://${HOST}`], packages: { dir, port: pkgPort } });
  qa = new QaStore(h.store.db);
  projectId = h.store.createProject({ name: 'Rise course' }).id;
  h.startWorker();
});
afterAll(async () => {
  await app?.close();
  await new Promise((r) => pkgServer?.close(r));
  await h?.close();
});

async function scan(): Promise<ScanRun> {
  const up = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/packages?filename=rise.zip`, headers: { ...hdr, 'content-type': 'application/zip' }, payload: makeZip(riseCourseFiles()) });
  expect(up.statusCode, up.body).toBe(201);
  const res = await app.inject({ method: 'POST', url: `/api/packages/${(up.json() as { id: string }).id}/scans`, headers: { ...hdr, 'content-type': 'application/json' }, payload: { acknowledgeLocalExecution: true, qaProfile: 'full', explore: true, functional: true, autoAnswer: true, accessibility: false, layout: false, scorm: { enabled: false } } });
  expect(res.statusCode, res.body).toBe(201);
  const run = await h.waitForTerminal((res.json() as { runs: ScanRun[] }).runs[0]!.id, 380_000);
  await h.worker!.idle();
  return run;
}

describe('a Rise course with a working and a broken copy of each tested block', () => {
  it('passes each working block, fails each broken one, and lists the blocks it does not test', async () => {
    const run = await scan();
    expect(run.coverage?.platform).toBe('rise');
    const units = qa.listUnits(run.id);
    expect(units.filter((u) => u.kind === 'lesson').map((u) => [u.sourceId, Boolean(u.visitedAt)])).toEqual([
      ['L1', true],
      ['L2', true],
      ['L3', true],
    ]);
    // The blocks after the knowledge check appear only once it is answered correctly; they still count as seen.
    const block = (id: string) => units.find((u) => u.sourceId === id)!;
    for (const id of ['b-after', 'b-lg', 'b-new']) expect(block(id).visitedAt, id).toBeTruthy();

    // Each tested block: passed on its working copy, failed on its broken copy.
    const executions = qa.currentExecutions(run.id);
    const interactions = qa.listInteractions(run.id);
    const resultFor = (testId: string, blockId: string) => {
      const ids = new Set(interactions.filter((i) => i.locator?.includes(blockId)).map((i) => i.id));
      return executions.filter((e) => e.definitionId === testId && e.instanceId && ids.has(e.instanceId)).map((e) => e.status);
    };
    expect(resultFor('TAB-01', 'b-tabs')).toEqual(['passed']);
    expect(resultFor('TAB-01', 'x-tabs')).toEqual(['failed']);
    expect(resultFor('ACC-01', 'b-acc')).toEqual(['passed']);
    expect(resultFor('ACC-01', 'x-acc')).toEqual(['failed']);
    expect(resultFor('FLP-01', 'b-flash')).toEqual(['passed']);
    expect(resultFor('FLP-01', 'x-flash')).toEqual(['failed']);
    expect(resultFor('IMG-01', 'b-img')).toEqual(['passed']);
    expect(resultFor('IMG-01', 'x-img')).toEqual(['failed']);

    // The blocks the scan does not test, and the one it does not know, are listed for a reviewer and never passed.
    const pkg = h.store.listCheckResults(run.id).find((c) => c.ruleId === 'PKG-014');
    expect(pkg?.outcome).toBe('needs_review');
    const [finding] = h.store.listFindings(run.id).filter((f) => f.ruleId === 'PKG-014');
    expect(finding?.title).toBe('3 of 16 blocks are kinds the scan has no test for');
    const said = finding!.occurrences.map((o) => o.observed).join(' ');
    expect(said).toMatch(/The scan has no test for these, check by hand: .*Labeled graphic \(1\)/);
    expect(said).toMatch(/Knowledge check: multiple choice \(judged only with an answer-key rule\) \(1\)/);
    expect(said).toMatch(/Not a kind the scan knows, check by hand: interactive \/ hologram \(1\)/);
  });
});
