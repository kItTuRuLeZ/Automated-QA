import { describe, expect, it } from 'vitest';
import { readiness } from '@cqa/shared';

const none = { critical: 0, high: 0, medium: 0, low: 0 };

describe('readiness score and sign-off verdict', () => {
  it('a showstopper always blocks sign-off and scores under 50, however little else is wrong', () => {
    const r = readiness({ status: 'completed', fix: { ...none, high: 1 }, toCheck: 0, gaps: 0 });
    expect(r.signOff).toBe('blocked');
    expect(r.score).toBeLessThan(50);
  });

  it('only a scan with nothing to fix, check or cover is ready, and scores 100', () => {
    expect(readiness({ status: 'completed', fix: none, toCheck: 0, gaps: 0 })).toEqual({ score: 100, signOff: 'ready', label: 'Ready for sign-off' });
    expect(readiness({ status: 'completed', fix: none, toCheck: 1, gaps: 0 }).signOff).toBe('check_first');
    expect(readiness({ status: 'completed', fix: none, toCheck: 0, gaps: 3 }).score).toBe(94);
    expect(readiness({ status: 'partial', fix: none, toCheck: 0, gaps: 0 }).signOff).toBe('check_first');
  });

  it('smaller problems lower the score but stay under 90', () => {
    const r = readiness({ status: 'completed', fix: { ...none, medium: 1, low: 2 }, toCheck: 0, gaps: 0 });
    expect(r).toEqual({ score: 89, signOff: 'needs_fixes', label: 'Needs fixes' });
    expect(readiness({ status: 'completed', fix: { ...none, medium: 5 }, toCheck: 0, gaps: 0 }).score).toBe(75);
  });

  it('a rerun of one test or one screen is never scored as the whole course', () => {
    expect(readiness({ status: 'completed', fix: none, toCheck: 0, gaps: 0, partOnly: true })).toEqual({ signOff: 'part_only', label: 'Part of the course only' });
  });

  it('is never below 0, and a failed or cancelled scan has no score', () => {
    expect(readiness({ status: 'completed', fix: { ...none, critical: 9 }, toCheck: 0, gaps: 0 }).score).toBe(0);
    expect(readiness({ status: 'failed', fix: none, toCheck: 0, gaps: 0 }).score).toBeUndefined();
  });
});
