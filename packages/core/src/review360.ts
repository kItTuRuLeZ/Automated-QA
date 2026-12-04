/**
 * Articulate Review 360 shares a course as a review page (360.articulate.com/review/content/<id>/review)
 * that shows the published course in a frame served from Articulate's content host. The scan opens that
 * frame's address directly, so the course itself is checked instead of the review page around it.
 */
export const REVIEW360_CONTENT_ORIGIN = 'https://articulateusercontent.com';

export function isReview360Url(url: URL | string): boolean {
  try {
    const u = typeof url === 'string' ? new URL(url) : url;
    return u.protocol === 'https:' && u.hostname === '360.articulate.com' && /^\/review\/content\/[^/]+/.test(u.pathname);
  } catch {
    return false;
  }
}

/** Whether a frame address is a Review 360 course copy (the published output Review 360 serves). */
export function isReview360ContentUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.origin === REVIEW360_CONTENT_ORIGIN && /^\/review\//.test(u.pathname);
  } catch {
    return false;
  }
}
