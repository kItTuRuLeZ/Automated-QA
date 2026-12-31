/**
 * What the scan can do with each kind of Rise 360 block, in one place. A block's kind is the type, family and variant
 * its export gives it (for example `interactive / interactive / tabs`).
 *
 * - `tested`: the scan has a test of its own for this block, which can pass or fail when the block is reached.
 * - `static`: the block shows content only (text, images, dividers). Seeing it on screen is all there is to check, and
 *   the accessibility, layout and spelling checks cover what it shows.
 * - `not_tested`: the block has controls the scan does not test. A reviewer checks it by hand.
 * Any kind not listed here is unknown to the scan, and reported as such, never as passed.
 */
export type RiseBlockSupport = 'tested' | 'static' | 'not_tested';

export interface RiseBlockKind {
  type?: string;
  family?: string;
  variant?: string;
}

interface Entry {
  /** What a reviewer calls the block. */
  name: string;
  support: RiseBlockSupport;
  /** The tests that cover it, for `tested`. */
  tests?: string[];
}

/** Matched on type, then family, then variant; the most specific entry that matches wins. */
const CATALOG: Array<{ type: string; family?: string; variant?: string } & Entry> = [
  // Content only.
  { type: 'text', name: 'Text', support: 'static' },
  { type: 'list', name: 'List', support: 'static' },
  { type: 'image', name: 'Image', support: 'static' },
  { type: 'divider', name: 'Divider', support: 'static' },
  { type: 'chart', name: 'Chart', support: 'static' },
  { type: 'custom', family: 'mondrian', name: 'Custom layout', support: 'static' },
  { type: 'interactive', family: 'interactive', variant: 'timeline', name: 'Timeline', support: 'static' },
  // Blocks with a test of their own.
  { type: 'divider', family: 'continue', name: 'Continue button', support: 'tested', tests: ['the lesson walk'] },
  { type: 'interactive', family: 'interactive', variant: 'tabs', name: 'Tabs', support: 'tested', tests: ['TAB-01'] },
  { type: 'interactive', family: 'interactive', variant: 'accordion', name: 'Accordion', support: 'tested', tests: ['ACC-01'] },
  { type: 'interactive', family: 'flashcard', name: 'Flashcards', support: 'tested', tests: ['FLP-01'] },
  { type: 'interactive', family: 'buttons', name: 'Button', support: 'not_tested' },
  { type: 'multimedia', family: 'multimedia', variant: 'video', name: 'Video', support: 'tested', tests: ['VID-01'] },
  { type: 'multimedia', family: 'multimedia', variant: 'audio', name: 'Audio', support: 'tested', tests: ['AUD-01'] },
  // Knowledge checks: the walk answers them only to get past them. They are judged (MCQ, MSQ) only with a reviewer's answer-key rule.
  { type: 'knowledgeCheck', variant: 'multiple choice', name: 'Knowledge check: multiple choice (judged only with an answer-key rule)', support: 'not_tested' },
  { type: 'knowledgeCheck', variant: 'multiple response', name: 'Knowledge check: multiple response (judged only with an answer-key rule)', support: 'not_tested' },
  // Controls the scan does not test.
  { type: 'knowledgeCheck', variant: 'fillin', name: 'Knowledge check: fill in the blank', support: 'not_tested' },
  { type: 'knowledgeCheck', variant: 'matching', name: 'Knowledge check: matching', support: 'not_tested' },
  { type: 'interactive', family: 'interactive', variant: 'labeled graphic', name: 'Labeled graphic', support: 'not_tested' },
  { type: 'interactive', family: 'interactive', variant: 'process', name: 'Process', support: 'not_tested' },
  { type: 'interactive', family: 'interactive', variant: 'scenario', name: 'Scenario', support: 'not_tested' },
  { type: 'interactive', family: 'interactive', variant: 'sorting activity', name: 'Sorting activity', support: 'not_tested' },
  { type: 'interactive', family: 'interactive', variant: 'sorting', name: 'Sorting activity', support: 'not_tested' },
  { type: 'gallery', name: 'Gallery', support: 'not_tested' },
  { type: 'multimedia', family: 'multimedia', variant: 'embed', name: 'Embedded content', support: 'not_tested' },
  { type: 'multimedia', family: 'multimedia', variant: 'attachment', name: 'Attachment', support: 'not_tested' },
  { type: 'multimedia', family: 'multimedia', variant: 'code', name: 'Code snippet', support: 'not_tested' },
  { type: 'storyline', name: 'Storyline block', support: 'not_tested' },
];

const norm = (s?: string) => (s ?? '').trim().toLowerCase();

/** The catalog entry for a block kind, or undefined when the scan does not know it. */
export function riseBlockSupport(kind: RiseBlockKind): Entry | undefined {
  let best: (typeof CATALOG)[number] | undefined;
  let bestScore = -1;
  for (const e of CATALOG) {
    if (norm(e.type) !== norm(kind.type)) continue;
    if (e.family !== undefined && norm(e.family) !== norm(kind.family)) continue;
    if (e.variant !== undefined && norm(e.variant) !== norm(kind.variant)) continue;
    const score = (e.family !== undefined ? 1 : 0) + (e.variant !== undefined ? 2 : 0);
    if (score > bestScore) {
      best = e;
      bestScore = score;
    }
  }
  // An interactive block whose variant is not listed is unknown: its type alone says nothing about its controls.
  if (best && norm(kind.type) === 'interactive' && best.variant === undefined && best.family === undefined) return undefined;
  return best;
}

/** How a block kind is written for a reviewer when the scan does not know it. */
export function riseBlockLabel(kind: RiseBlockKind): string {
  const parts = [kind.type, kind.family, kind.variant].map((x) => x?.trim()).filter((x): x is string => Boolean(x));
  return [...new Set(parts)].join(' / ') || 'block';
}
