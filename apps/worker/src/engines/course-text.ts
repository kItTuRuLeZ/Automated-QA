import type { Page } from 'playwright';
import type { RuleId } from '@cqa/shared';
import { LINK_TEXT_RULES, type TextIssue, type TextItem, checkText, riseText, storylineText, decodeStorylineData, storylineSlideList, unreadSlideIssues } from '@cqa/core';
import { type NewCheck, type NewFinding, check, finding } from './helpers.js';

/**
 * Spelling and wording of a course scanned from a link (TXT-003, TXT-004), checked once per scan.
 * Rise and Storyline courses are read from their own course data, fetched from the course's address, so lessons and
 * slides the walk did not reach are checked too. Other courses are checked on the visible text of the screens the walk
 * reached, and say so. The course data is untrusted: it is decoded as data only and never runs as code.
 */
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_SLIDES = 400;
const MAX_REDIRECTS = 3;
const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const MAX_SCREEN_CHARS = 200_000;

export interface ScreenText {
  where: string;
  text: string;
}

/** Visible text of the current screen, from the page and every frame in it (HTML courses often show pages in frames). */
export async function visibleScreenText(page: Page): Promise<string> {
  const parts: string[] = [];
  for (const frame of page.frames()) {
    const t = await frame.evaluate(() => (document.body ? document.body.innerText : '')).catch(() => '');
    if (t && t.trim()) parts.push(t);
  }
  return parts.join('\n').slice(0, MAX_SCREEN_CHARS);
}

/**
 * Fetches a course file. Addresses outside the scan's scope (course data is untrusted and may name any host) are not
 * fetched. Redirects are followed one at a time, so each address is checked before it is requested.
 */
export async function fetchText(page: Page, url: string, inScope: (url: string) => boolean): Promise<string | undefined> {
  try {
    let at = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!inScope(at)) return undefined;
      const res = await page.request.get(at, { timeout: 20_000, maxRedirects: 0 });
      try {
        const location = res.headers()['location'];
        if (REDIRECTS.has(res.status()) && location) {
          // Headers arrive as Latin-1; servers that send accented addresses unescaped send them as UTF-8.
          at = new URL(Buffer.from(location, 'latin1').toString('utf8'), at).href;
          continue;
        }
        if (!res.ok()) return undefined;
        const body = await res.body();
        return body.length > MAX_FILE_BYTES ? undefined : body.toString('utf8');
      } finally {
        // Otherwise the response is kept in memory until the scan's browser closes.
        await res.dispose();
      }
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** Decoded Rise course data from runtime-data.js beside the course page. */
async function riseCourse(page: Page, courseUrl: string, inScope: (url: string) => boolean): Promise<unknown> {
  const src = await fetchText(page, new URL('runtime-data.js', courseUrl).href, inScope);
  const m = src ? /__jsonp\(\s*"runtime-data\.js"\s*,\s*"([A-Za-z0-9+/=]+)"/.exec(src) : null;
  if (!m) return undefined;
  try {
    return (JSON.parse(Buffer.from(m[1]!, 'base64').toString('utf8')) as { course?: unknown }).course;
  } catch {
    return undefined;
  }
}

/** Storyline slide files, fetched up front so the shared reader can work on them as files. */
async function storylineFiles(page: Page, courseUrl: string, inScope: (url: string) => boolean): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const dataRel = 'html5/data/js/data.js';
  const data = await fetchText(page, new URL(dataRel, courseUrl).href, inScope);
  if (!data) return files;
  files.set(dataRel, data);
  const slides = storylineSlideList(decodeStorylineData(data)).slice(0, MAX_SLIDES);
  const queue = [...new Set(slides.map((s) => s.file))];
  const worker = async () => {
    for (let rel = queue.shift(); rel !== undefined; rel = queue.shift()) {
      // Slides past the cap, refused or unreadable are reported as not read, never as passed.
      const body = await fetchText(page, new URL(rel, courseUrl).href, inScope);
      if (body) files.set(rel, body);
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  return files;
}

export interface CourseTextInput {
  page: Page;
  courseUrl: string;
  platform: 'storyline' | 'rise' | 'unknown' | undefined;
  screens: readonly ScreenText[];
  /** The scan's scope check, applied to every course file fetched. */
  inScope: (url: string) => boolean;
}

export async function checkCourseText(input: CourseTextInput): Promise<{ checks: NewCheck[]; findings: NewFinding[] }> {
  const { page, courseUrl, platform, inScope } = input;
  let items: TextItem[] = [];
  let source = '';
  // Set when the course data could not be read: the reached screens are checked instead, and the gap is recorded.
  let unreadable = '';
  let gaps: TextIssue[] = [];
  if (platform === 'rise') {
    const course = await riseCourse(page, courseUrl, inScope);
    if (course !== undefined) {
      items = riseText(course);
      source = "Rise's course data (every lesson)";
    } else unreadable = "Rise's course data (runtime-data.js) could not be read";
  } else if (platform === 'storyline') {
    const files = await storylineFiles(page, courseUrl, inScope);
    const sl = storylineText((rel) => files.get(rel));
    if (sl.read) {
      items = sl.items;
      source = `Storyline's slide data (${sl.read} of ${sl.slides} slides)`;
      gaps = unreadSlideIssues(LINK_TEXT_RULES, sl.unread, sl.slides);
    } else unreadable = "Storyline's slide data could not be read";
  }
  if (!items.length) {
    items = input.screens.filter((s) => s.text.trim()).map((s) => ({ where: s.where, text: s.text }));
    source = `the visible text of ${items.length} reached screen(s)`;
  }
  if (unreadable) {
    const detail = items.length
      ? `${unreadable}, so only the text shown on the ${items.length} screen(s) the scan reached was checked. Screens it did not reach, and text drawn as pictures, were not.`
      : `${unreadable}, and no text was found on the screens the scan reached, so the course text was not checked.`;
    gaps = [LINK_TEXT_RULES.spelling, LINK_TEXT_RULES.wording].map((ruleId) => ({ ruleId, outcome: 'not_tested', reason: 'state_unreachable', detail }));
  }
  if (!items.length) {
    if (gaps.length) return toResults(gaps, courseUrl);
    const detail = 'No course text was found on the reached screens, so there was nothing to spell-check.';
    return { checks: [LINK_TEXT_RULES.spelling, LINK_TEXT_RULES.wording].map((id) => check(id as RuleId, 'not_applicable', 0, [], { reasonDetail: detail })), findings: [] };
  }
  return toResults([...checkText(items, source, LINK_TEXT_RULES), ...gaps], courseUrl);
}

const REMEDIATION: Record<string, string> = {
  'TXT-003': 'Correct the word in the authoring tool, or mark it "Not a real issue" if it is spelled as intended.',
  'TXT-004': 'Make the wording consistent in the authoring tool, then re-publish.',
};

/** One check per rule (needs review beats passed) and one finding per issue, as the package checks record them. */
export function toResults(issues: readonly TextIssue[], courseUrl: string): { checks: NewCheck[]; findings: NewFinding[] } {
  const checks: NewCheck[] = [];
  const findings: NewFinding[] = [];
  for (const id of [LINK_TEXT_RULES.spelling, LINK_TEXT_RULES.wording]) {
    const list = issues.filter((i) => i.ruleId === id);
    if (!list.length) continue;
    const review = list.filter((i) => i.outcome === 'needs_review');
    const passed = list.find((i) => i.outcome === 'passed');
    if (review.length || passed) checks.push(check(id as RuleId, review.length ? 'needs_review' : 'passed', 0, [], { itemsEvaluated: list.length, reasonDetail: passed?.detail }));
    // What could not be read is its own result, so a pass on the rest never stands for the whole course.
    for (const g of list.filter((i) => i.outcome === 'not_tested')) checks.push(check(id as RuleId, 'not_tested', 0, [], { reason: g.reason ?? 'state_unreachable', reasonDetail: g.detail }));
    for (const i of review) {
      const where = /\(([^()]*)\)$/.exec(i.title ?? '')?.[1];
      findings.push(
        finding(id as RuleId, { url: courseUrl as never, screenLabel: where }, {
          title: i.title ?? id,
          observed: i.detail,
          expected: id === 'TXT-003' ? 'Words are in the English dictionary' : 'Wording is consistent',
          evidenceIds: [],
          reproductionSteps: [`Open ${courseUrl}.`, where ? `Go to ${where}.` : 'Find the text quoted above.', 'Read the text quoted above.'],
          remediation: REMEDIATION[id]!,
          targetKey: i.title ?? i.detail,
          stateKey: '',
        }),
      );
    }
  }
  return { checks, findings };
}
