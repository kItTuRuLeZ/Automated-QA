import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { type Browser, chromium } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { storylineOutlineFromLink } from '../apps/worker/src/engines/storyline-outline.js';
import { SLIDES, storylineCourseFiles } from './support/storyline-course.js';

// The test course served as a website, under /course/, the way a link scan meets it.
let server: http.Server;
let origin = '';
let browser: Browser;
const fetched: string[] = [];

beforeAll(async () => {
  const files = storylineCourseFiles();
  server = http.createServer((req, res) => {
    const p = decodeURIComponent((req.url ?? '/').split('?')[0]!);
    fetched.push(p);
    const body = p.startsWith('/course/') ? files[p.slice('/course/'.length)] : undefined;
    if (body === undefined) return void res.writeHead(404).end();
    res.writeHead(200, { 'content-type': p.endsWith('.html') ? 'text/html' : p.endsWith('.js') ? 'text/javascript' : 'application/octet-stream' }).end(body);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser?.close();
  await new Promise((r) => server?.close(r));
});

describe('the slide list of a Storyline course opened from a link', () => {
  it('lists every scene, slide and layer from the files behind the link', async () => {
    const page = await browser.newPage();
    await page.goto(`${origin}/course/story.html`);
    const outline = await storylineOutlineFromLink(page, (u) => u.startsWith(`${origin}/course/`), { deadline: Date.now() + 60_000 });
    await page.close();
    expect(outline).toBeDefined();
    expect(outline!.filter((e) => e.kind === 'scene')).toHaveLength(2);
    expect(outline!.filter((e) => e.kind === 'slide').map((e) => e.title)).toEqual(SLIDES.map((s) => s.title));
    // Layers live in each slide's own file, which was fetched too.
    expect(outline!.filter((e) => e.kind === 'layer')).toHaveLength(SLIDES.reduce((n, s) => n + (s.layers?.length ?? 0), 0));
    // The slide only the menu leads to is marked, so its reason can say so.
    expect(outline!.filter((e) => e.menuOnly).map((e) => e.title)).toEqual(['Bonus']);
  });

  it('stops fetching when the scan is cancelled', async () => {
    const page = await browser.newPage();
    await page.goto(`${origin}/course/story.html`);
    fetched.length = 0;
    const cancelled = new AbortController();
    cancelled.abort();
    const outline = await storylineOutlineFromLink(page, (u) => u.startsWith(`${origin}/course/`), { deadline: Date.now() + 60_000, signal: cancelled.signal });
    await page.close();
    expect(outline).toBeUndefined();
    expect(fetched.filter((p) => p.includes('/html5/'))).toEqual([]);
  });

  it('fetches nothing outside the scan scope', async () => {
    const page = await browser.newPage();
    await page.goto(`${origin}/course/story.html`);
    fetched.length = 0;
    // Only the player page is allowed: the data file is out of scope, so it is not fetched and there is no list.
    const outline = await storylineOutlineFromLink(page, (u) => u === `${origin}/course/story.html`, { deadline: Date.now() + 60_000 });
    await page.close();
    expect(outline).toBeUndefined();
    expect(fetched.filter((p) => p.includes('/html5/'))).toEqual([]);
  });
});
