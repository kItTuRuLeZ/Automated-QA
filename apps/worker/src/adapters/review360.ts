import type { Page } from 'playwright';
import { isReview360ContentUrl } from '@cqa/core';

/**
 * Opens a Review 360 review page and waits for the frame that shows the published course.
 * Returns the frame's address, or undefined when no course appeared in time (a wrong or removed
 * link, or a review that needs a Review 360 sign-in). The review page itself is not checked.
 */
export async function findReview360Course(page: Page, url: string, timeoutMs: number): Promise<string | undefined> {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs }).catch(() => undefined);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !page.isClosed()) {
    const fromFrames = page.frames().map((f) => f.url()).find(isReview360ContentUrl);
    if (fromFrames) return fromFrames;
    // The frame element may carry the address before its document starts loading.
    const fromDom = await page
      .evaluate(() => Array.from(document.querySelectorAll('iframe')).map((f) => (f as HTMLIFrameElement).src))
      .then((srcs) => srcs.find(isReview360ContentUrl))
      .catch(() => undefined);
    if (fromDom) return fromDom;
    await page.waitForTimeout(500);
  }
  return undefined;
}
