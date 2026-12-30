import type { Page } from 'playwright';
import { type OutlineEntry, storylineOutlineFromText, storylineSlideFiles } from '@cqa/core';
import { fetchText } from './course-text.js';

/** At most this many slide files are fetched; a course with more keeps the layers of the first ones only. */
const MAX_SLIDE_FILES = 500;
/** Slide files fetched at the same time. */
const PARALLEL = 4;

/**
 * A Storyline course opened from a link lists its scenes, slides and layers the same way an uploaded package does:
 * html5/data/js/data.js beside the player page, and each slide's own file. Every address is checked against the scan's
 * scope before it is fetched. Undefined when no player page in reach has a readable data.js.
 */
export async function storylineOutlineFromLink(
  page: Page,
  inScope: (url: string) => boolean,
  /** Stop fetching at this time (ms since epoch) or when the scan is cancelled; what was read by then is used. */
  limits: { deadline: number; signal?: AbortSignal },
): Promise<OutlineEntry[] | undefined> {
  const stop = () => Date.now() >= limits.deadline || Boolean(limits.signal?.aborted);
  // The player page can be the page itself or a frame in it (an LMS or review wrapper).
  const pages = [...new Set([page.url(), ...page.frames().map((f) => f.url())])].filter((u) => /^https?:/i.test(u));
  for (const at of pages) {
    if (stop()) return undefined;
    let base: URL;
    try {
      base = new URL('.', at);
    } catch {
      continue;
    }
    const dataUrl = new URL('html5/data/js/data.js', base).href;
    if (!inScope(dataUrl)) continue;
    const dataText = await fetchText(page, dataUrl, inScope);
    if (!dataText) continue;
    const files = storylineSlideFiles(dataText).slice(0, MAX_SLIDE_FILES);
    if (!files.length && !/globalProvideData\(\s*'data'/.test(dataText)) continue;
    const texts = new Map<string, string>();
    const queue = [...files];
    const worker = async () => {
      for (let rel = queue.shift(); rel !== undefined && !stop(); rel = queue.shift()) {
        let url: string;
        try {
          url = new URL(rel, base).href;
        } catch {
          continue;
        }
        // A slide file must stay in the course's folder, as it does inside a package.
        if (!url.startsWith(base.href)) continue;
        const t = await fetchText(page, url, inScope);
        if (t) texts.set(rel, t);
      }
    };
    await Promise.all(Array.from({ length: PARALLEL }, worker));
    // Slides whose file was not read by the deadline are still listed; only their layers are missing.
    const outline = storylineOutlineFromText(dataText, (rel) => texts.get(rel));
    if (outline?.length) return outline;
  }
  return undefined;
}
