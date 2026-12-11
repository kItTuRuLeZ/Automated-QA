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
    expect(run.status).toBe('completed');
    // Every scene, slide and layer the export lists, including the layers kept in each slide's own file.
    expect(units.filter((u) => u.kind === 'scene')).toHaveLength(2);
    expect(slides.map((u) => u.title)).toEqual(SLIDES.map((s) => s.title));
    expect(layers.map((u) => u.parentId)).toEqual(SLIDES.flatMap((s) => (s.layers ?? []).map(() => slides.find((x) => x.sourceId === s.id)!.id)));
    // The walk got past the late Next, the hotspots and the question gate, and took both paths of the branch.
    const reached = slides.filter((u) => u.visitedAt).map((u) => u.title);
    expect(reached).toEqual(['Launch', 'Welcome', 'Hotspots', 'Question', 'Choose a path', 'Path A', 'Path B', 'Summary']);
    // All of it the way a learner would: Next, hotspots, answers and branch buttons, no reviewer rule.
    expect(new Set(slides.filter((u) => u.visitedAt).map((u) => u.visitedVia))).toEqual(new Set(['natural']));
    // Every layer that opened counts as seen: the three hotspot layers, and both answer feedback layers (the first try is wrong).
    expect(layers.filter((u) => u.visitedAt).map((u) => u.title)).toEqual(layers.map((u) => u.title));
    // NAV-004: each hotspot clicked to unlock Next was seen opening its layer.
    const nav4 = h.store.listCheckResults(run.id).filter((c) => c.ruleId === 'NAV-004');
    expect(nav4.length).toBeGreaterThanOrEqual(3);
    expect(nav4.every((c) => c.outcome === 'passed')).toBe(true);
    // The slide only the menu reaches is not reached, and says why in plain words.
    const bonus = slides.find((u) => u.title === 'Bonus')!;
    expect(bonus.visitedAt).toBeUndefined();
    expect(bonus.notReachedReason).toMatch(/reaches it only from the course menu/);
    // Both paths were taken by their own buttons, each from the branch slide restored afresh.
    const branchClicks = h.store.listActions(run.id).filter((a) => a.targetDescription.startsWith('Branch:'));
    expect(branchClicks.map((a) => [a.targetDescription, a.outcome])).toEqual([
      ['Branch: button "Path A"', 'succeeded'],
      ['Branch: button "Path B"', 'succeeded'],
    ]);
    // Never "complete" or a clean finish while a slide was missed.
    const cov = (await app.inject({ method: 'GET', url: `/api/runs/${run.id}/coverage`, headers: { host: HOST } })).json().coverage;
    expect(cov.visit).toMatchObject({ numerator: 8, denominator: 9 });
    expect(qa.getProgress(run.id)!.stage).toBe('completed_with_gaps');
  });
});
