import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectId } from '@cqa/shared';
import { QaStore, buildScanConfig, summarizeCoverage } from '@cqa/core';
import { type Harness, createHarness } from './support/harness.js';

let h: Harness;
let qa: QaStore;
let runId = '';

beforeAll(() => {
  h = createHarness();
  qa = new QaStore(h.store.db);
  const projectId = h.store.createProject({ name: 'Visited via' }).id;
  runId = h.store.createRun(buildScanConfig({ projectId: projectId as ProjectId, url: new URL('https://course.example.com/') }), 'https://course.example.com/').id;
  qa.addUnits(runId, ['a', 'b', 'c', 'd', 'e'].map((id, order) => ({ id, kind: 'slide' as const, title: `Slide ${id}`, titleIsFallback: false, source: 'authoring_export' as const, confidence: 'high' as const, order })));
});
afterAll(async () => {
  await h?.close();
});

describe('how a slide was reached', () => {
  it('keeps a natural visit natural, records an assisted one, and lets a later natural visit win', () => {
    qa.markVisited(runId, 'a', 's1', 'natural');
    qa.markVisited(runId, 'a', 's2', 'assisted');
    qa.markVisited(runId, 'b', 's3', 'assisted');
    qa.markVisited(runId, 'c', 's4', 'assisted');
    qa.markVisited(runId, 'c', 's5', 'natural');
    qa.markVisited(runId, 'd', 's6');
    const by = new Map(qa.listUnits(runId).map((u) => [u.id, u]));
    expect(by.get('a')!.visitedVia).toBe('natural');
    expect(by.get('b')!.visitedVia).toBe('assisted');
    expect(by.get('c')!.visitedVia).toBe('natural');
    // Not said (an older caller): no split is claimed.
    expect(by.get('d')!.visitedVia).toBeUndefined();
    expect(by.get('d')!.visitedAt).toBeDefined();
    expect(by.get('e')!.visitedVia).toBeUndefined();
  });

  it('says in the coverage statement how many were reached only with a behavior rule', () => {
    const c = summarizeCoverage({ units: qa.listUnits(runId), executions: [], interactions: [], definitions: new Map() });
    expect(c.visit).toMatchObject({ numerator: 4, denominator: 5 });
    expect(c.visitedAssisted).toBe(1);
    expect(c.statement).toMatch(/1 of them was reached only with a behavior rule, not the way a learner would\./);
  });
});
