/**
 * The readiness score and sign-off verdict shown at the top of a report.
 *
 * It is worked out the same way every time, from the problems to fix and from what the scan could not cover:
 *
 * - Start at 100.
 * - Take off 30 for each learner blocker (a critical or high problem to fix), 5 for each medium one, 2 for each low one.
 * - A scan with any learner blocker scores 49 at most: "Sign-off blocked".
 * - Any other problem to fix caps the score at 89: "Needs fixes".
 * - With nothing to fix, things to check by hand or parts of the course the scan did not cover cap it at 94: "Check before sign-off".
 * - Only a scan with nothing to fix, nothing to check and nothing left uncovered scores above 94: "Ready for sign-off".
 * - A scan that failed or was cancelled gets no score, and neither does a rerun of part of the course (one test or one screen).
 *
 * The score never hides a showstopper and never claims a course is ready when part of it was not checked.
 */
export type SignOff = 'blocked' | 'needs_fixes' | 'check_first' | 'ready' | 'no_result' | 'part_only';

export interface ReadinessInput {
  status: 'completed' | 'partial' | 'failed' | 'cancelled' | string;
  /** Problems to fix, by priority. Critical and high are learner blockers. */
  fix: { critical: number; high: number; medium: number; low: number };
  /** Things a person must check, and parts the scan did not cover (screens not reached, checks that could not run). */
  toCheck: number;
  gaps: number;
  /** Set for a targeted rerun: it checked only part of the course, so it is never scored as a whole. */
  partOnly?: boolean;
}

export interface Readiness {
  /** 0 to 100, or undefined when the scan gave no result. */
  score?: number;
  signOff: SignOff;
  label: string;
}

const LABEL: Record<SignOff, string> = { blocked: 'Sign-off blocked', needs_fixes: 'Needs fixes', check_first: 'Check before sign-off', ready: 'Ready for sign-off', no_result: 'No result', part_only: 'Part of the course only' };

export function readiness(r: ReadinessInput): Readiness {
  if (r.status === 'failed' || r.status === 'cancelled') return { signOff: 'no_result', label: LABEL.no_result };
  if (r.partOnly) return { signOff: 'part_only', label: LABEL.part_only };
  const blockers = r.fix.critical + r.fix.high;
  const raw = Math.max(0, 100 - 30 * blockers - 5 * r.fix.medium - 2 * r.fix.low);
  const signOff: SignOff = blockers > 0 ? 'blocked' : r.fix.medium + r.fix.low > 0 ? 'needs_fixes' : r.toCheck > 0 || r.gaps > 0 || r.status === 'partial' ? 'check_first' : 'ready';
  const cap = { blocked: 49, needs_fixes: 89, check_first: 94, ready: 100, no_result: 0, part_only: 0 }[signOff];
  return { score: Math.min(raw, cap), signOff, label: LABEL[signOff] };
}
