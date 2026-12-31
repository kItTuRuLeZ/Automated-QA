import { describe, expect, it } from 'vitest';
import type { AuthoringToolInfo, OutlineEntry } from '@cqa/core';
import { checkBlockCoverage } from '../packages/core/src/package/block-coverage.js';
import { riseBlockSupport } from '../packages/core/src/package/rise-blocks.js';

const block = (id: string, type: string, family?: string, variant?: string): OutlineEntry => ({ kind: 'block', id, title: id, titleIsFallback: false, parentId: 'l1', detail: type, blockKind: { type, family, variant } });
const rise = (outline: OutlineEntry[]): AuthoringToolInfo => ({ tool: 'rise', product: 'Rise 360', runtimePaths: [], vendorHosts: [], facts: [], scenarios: [], adapterVersion: 't', outline });

describe('what the scan can do with each Rise block', () => {
  it('knows the block kinds of a real export, by type, family and variant', () => {
    // The kinds in the CoBank export (Leadership Expectations), as its course data gives them.
    expect(riseBlockSupport({ type: 'interactive', family: 'interactive', variant: 'tabs' })?.support).toBe('tested');
    expect(riseBlockSupport({ type: 'interactive', family: 'flashcard', variant: 'flashcard' })?.support).toBe('tested');
    // Answered by the walk only to get past it; judged only with a reviewer's answer-key rule.
    expect(riseBlockSupport({ type: 'knowledgeCheck', family: 'knowledgeCheck', variant: 'multiple choice' })?.support).toBe('not_tested');
    expect(riseBlockSupport({ type: 'divider', family: 'continue', variant: 'continue' })?.support).toBe('tested');
    expect(riseBlockSupport({ type: 'divider', family: 'divider', variant: 'spacing divider' })?.support).toBe('static');
    expect(riseBlockSupport({ type: 'custom', family: 'mondrian', variant: 'mondrian' })?.support).toBe('static');
    expect(riseBlockSupport({ type: 'knowledgeCheck', family: 'knowledgeCheck', variant: 'fillin' })?.support).toBe('not_tested');
    expect(riseBlockSupport({ type: 'interactive', family: 'buttons', variant: 'button' })?.support).toBe('not_tested');
  });

  it('does not know an interactive block whose variant it has not seen', () => {
    expect(riseBlockSupport({ type: 'interactive', family: 'interactive', variant: 'hologram' })).toBeUndefined();
    expect(riseBlockSupport({ type: 'brand-new-type' })).toBeUndefined();
  });

  it('passes PKG-014 only when every block is tested or shows content only', () => {
    const [ok] = checkBlockCoverage(rise([block('a', 'text', 'text', 'paragraph'), block('b', 'interactive', 'interactive', 'tabs')]));
    expect(ok).toMatchObject({ ruleId: 'PKG-014', outcome: 'passed' });
    expect(ok!.detail).toContain('Tabs (1, TAB-01)');
  });

  it('lists blocks the scan does not test, and blocks it does not know, for a reviewer', () => {
    const [r] = checkBlockCoverage(
      rise([block('a', 'interactive', 'interactive', 'tabs'), block('b', 'interactive', 'interactive', 'labeled graphic'), block('c', 'interactive', 'interactive', 'labeled graphic'), block('d', 'interactive', 'interactive', 'hologram')]),
    );
    expect(r).toMatchObject({ ruleId: 'PKG-014', outcome: 'needs_review', title: '3 of 4 blocks are kinds the scan has no test for' });
    expect(r!.detail).toContain('The scan has no test for these, check by hand: Labeled graphic (2).');
    expect(r!.detail).toContain('Not a kind the scan knows, check by hand: interactive / hologram (1).');
  });

  it('does not apply to a course without Rise blocks', () => {
    expect(checkBlockCoverage(undefined)[0]!.outcome).toBe('not_applicable');
  });
});
