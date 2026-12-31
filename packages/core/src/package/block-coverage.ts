import type { AuthoringToolInfo } from './authoring.js';
import type { PackageIssue } from './inspect.js';
import { riseBlockLabel, riseBlockSupport } from './rise-blocks.js';

/**
 * PKG-014: which of the course's blocks the scan can test. Rise only: a block the scan has no test for, or does not
 * know, is listed for a reviewer and is never counted as passed.
 */
export function checkBlockCoverage(tool: AuthoringToolInfo | undefined): PackageIssue[] {
  const blocks = tool?.tool === 'rise' ? (tool.outline ?? []).filter((e) => e.kind === 'block') : [];
  if (!blocks.length) return [{ ruleId: 'PKG-014', outcome: 'not_applicable', detail: tool?.tool === 'rise' ? 'The course data lists no blocks.' : 'Only Rise courses list their blocks by kind.' }];
  const groups = new Map<string, { name: string; support: 'tested' | 'static' | 'not_tested' | 'unknown'; tests?: string[]; count: number }>();
  for (const b of blocks) {
    const kind = b.blockKind ?? { type: b.detail };
    const e = riseBlockSupport(kind);
    const name = e?.name ?? riseBlockLabel(kind);
    const g = groups.get(name) ?? { name, support: e?.support ?? 'unknown', tests: e?.tests, count: 0 };
    g.count++;
    groups.set(name, g);
  }
  const list = (s: string) => [...groups.values()].filter((g) => g.support === s);
  const say = (gs: Array<{ name: string; count: number; tests?: string[] }>, withTests = false) => gs.map((g) => `${g.name} (${g.count}${withTests && g.tests?.length ? `, ${g.tests.join(', ')}` : ''})`).join(', ');
  const tested = list('tested');
  const plain = list('static');
  const untested = list('not_tested');
  const unknown = list('unknown');
  const parts = [
    tested.length ? `The scan has a test for: ${say(tested, true)}.` : '',
    plain.length ? `Content only, covered by the accessibility, layout and spelling checks: ${say(plain)}.` : '',
    untested.length ? `The scan has no test for these, check by hand: ${say(untested)}.` : '',
    unknown.length ? `Not a kind the scan knows, check by hand: ${say(unknown)}.` : '',
  ].filter(Boolean);
  const gaps = untested.reduce((n, g) => n + g.count, 0) + unknown.reduce((n, g) => n + g.count, 0);
  return [
    gaps
      ? { ruleId: 'PKG-014', outcome: 'needs_review', title: `${gaps} of ${blocks.length} blocks ${gaps === 1 ? 'is a kind' : 'are kinds'} the scan has no test for`, detail: parts.join(' ') }
      : { ruleId: 'PKG-014', outcome: 'passed', detail: `Every block is a kind the scan has a test for, or shows content only. Whether each test ran is in the scan's results. ${parts.join(' ')}` },
  ];
}
