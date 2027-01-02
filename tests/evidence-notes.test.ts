import { describe, expect, it } from 'vitest';
import type { CheckResult, TestExecution } from '@cqa/shared';
import { NO_EVIDENCE_NOTE, statusFromChecks, withEvidenceNote } from '@cqa/core';

const exec = (over: Partial<TestExecution>): TestExecution => ({ id: 'e1', runId: 'r1', definitionId: 'NAV-01', definitionVersion: 1, attempt: 1, status: 'failed', trace: [], evidenceIds: [], scope: 'functional', ...over });

describe('every failure has evidence, or says why it has none', () => {
  it('a failure saved with no evidence and no reason gets the stated capture failure', () => {
    expect(withEvidenceNote(exec({})).evidenceNote).toBe(NO_EVIDENCE_NOTE);
  });

  it('a failure with its own reason for having no evidence keeps that reason', () => {
    expect(withEvidenceNote(exec({ evidenceNote: 'The screenshot could not be taken: the page had already closed' })).evidenceNote).toMatch(/already closed/);
  });

  it('a failure with evidence carries no capture note, and other statuses are left alone', () => {
    expect(withEvidenceNote(exec({ evidenceIds: ['ev1'], evidenceNote: 'stale' })).evidenceNote).toBeUndefined();
    expect(withEvidenceNote(exec({ status: 'passed' })).evidenceNote).toBeUndefined();
    expect(withEvidenceNote(exec({ status: 'error' })).evidenceNote).toBe(NO_EVIDENCE_NOTE);
  });

  it('a failed file check says what failed, not just that something did', () => {
    const c = (over: Partial<CheckResult>): CheckResult => ({ id: 'c' as never, runId: 'r1' as never, ruleId: 'PKG-003' as never, outcome: 'failed', durationMs: 0, evidenceIds: [], executedAt: '' as never, ...over }) as CheckResult;
    const r = statusFromChecks([c({ reasonDetail: 'imsmanifest.xml names a launch file that is not in the package' })]);
    expect(r.status).toBe('failed');
    expect(r.reason).toMatch(/PKG-003: imsmanifest.xml names a launch file/);
  });
});

describe('a screenshot that cannot be taken', () => {
  it('is reported with the reason, and never as a saved picture', async () => {
    const { chromium } = await import('playwright');
    const { capture } = await import('../apps/worker/src/engines/functional.js');
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.close();
      let saved = 0;
      const input = { run: { config: { viewports: [{ name: 'desktop' }] } }, evidence: { writeArtifact: async () => { saved++; return 'a1'; }, addEvidence: async () => { saved++; return { id: 'ev1' }; } } } as never;
      const r = await capture(page, input, undefined, 'x');
      expect(r.id).toBeUndefined();
      expect(r.why).toMatch(/already closed/);
      expect(saved).toBe(0);
    } finally {
      await browser.close();
    }
  });
});
