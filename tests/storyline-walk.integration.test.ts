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
import { SLIDES, storylineCourseFiles } from './support/storyline-course.js';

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
  const dir = mkdtempSync(path.join(tmpdir(), 'cqa-storyline-'));
  pkgServer = createPackageServer({ root: dir, port: pkgPort });
  await new Promise<void>((r) => pkgServer.listen(pkgPort, '127.0.0.1', r));
  app = buildApp({ store: h.store, artifacts: h.artifacts, policy: h.policy, allowedHosts: [HOST], allowedOrigins: [`http://${HOST}`], packages: { dir, port: pkgPort } });
  qa = new QaStore(h.store.db);
  projectId = h.store.createProject({ name: 'Storyline walk' }).id;
  h.startWorker();
});
afterAll(async () => {
  await app?.close();
  await new Promise((r) => pkgServer?.close(r));
  await h?.close();
});

async function scan(body: Record<string, unknown> = {}): Promise<ScanRun> {
  const up = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/packages?filename=story.zip`, headers: { ...hdr, 'content-type': 'application/zip' }, payload: makeZip(storylineCourseFiles()) });
  expect(up.statusCode, up.body).toBe(201);
  const res = await app.inject({ method: 'POST', url: `/api/packages/${(up.json() as { id: string }).id}/scans`, headers: { ...hdr, 'content-type': 'application/json' }, payload: { acknowledgeLocalExecution: true, qaProfile: 'full', explore: true, functional: true, autoAnswer: true, accessibility: false, layout: false, scorm: { enabled: false }, ...body } });
  expect(res.statusCode, res.body).toBe(201);
  const run = await h.waitForTerminal((res.json() as { runs: ScanRun[] }).runs[0]!.id, 380_000);
  await h.worker!.idle();
  return run;
}

describe('a Storyline course with hotspots, a question gate, a branch and an unreachable slide', () => {
  it('lists every scene, slide and layer from the export, and accounts for each one', async () => {
    const run = await scan();
    const units = qa.listUnits(run.id);
    const slides = units.filter((u) => u.kind === 'slide');
    const layers = units.filter((u) => u.kind === 'layer');
    // eslint-disable-next-line no-console
    console.log('REPORT', JSON.stringify({ status: run.status, slides: slides.map((u) => [u.title, Boolean(u.visitedAt), u.notReachedReason?.slice(0, 120)]), layers: layers.map((u) => [u.title, Boolean(u.visitedAt)]) }, null, 1));
    expect(slides.map((u) => u.title)).toEqual(SLIDES.map((s) => s.title));
    expect(layers).toHaveLength(SLIDES.reduce((n, s) => n + (s.layers?.length ?? 0), 0));
  });
});
