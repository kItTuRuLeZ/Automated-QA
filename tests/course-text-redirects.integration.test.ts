import { mkdtempSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type Browser, type Page, chromium } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ScanScope } from '@cqa/shared';
import { NetworkPolicy } from '@cqa/core';
import { EgressProxy, chromiumLaunchOptions } from '@cqa/worker';
import { checkCourseText } from '../apps/worker/src/engines/course-text.js';

// The spelling check fetches course files itself, so the scan's scope must hold on every redirect, not only on the first address.

const provide = (name: string, data: unknown) => `window.globalProvideData('${name}', '${JSON.stringify(data)}');`;
const slideList = (...ids: string[]) => provide('data', { scenes: [{ title: 'S', slides: ids.map((id) => ({ id, title: id, html5url: `html5/data/js/${id}.js` })) }] });
const slide = (text: string) => provide('slide', { layers: [{ objects: [{ vartext: { blocks: [{ spans: [{ text }] }] } }] }] });

type Route = { body: string } | { redirect: string; status?: number };
let routes: Record<string, Route> = {};
let courseHits: string[] = [];
let outsideHits: string[] = [];
let privateHits: string[] = [];
let servers: http.Server[] = [];
let origin = '';
let outside = '';
let unreachable = '';
let scope: ScanScope;
let policy: NetworkPolicy;
let proxy: EgressProxy;
let browser: Browser;
let page: Page;
let tmp = '';

async function serve(handler: http.RequestListener): Promise<number> {
  const s = http.createServer(handler);
  servers.push(s);
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  return (s.address() as AddressInfo).port;
}

beforeAll(async () => {
  const coursePort = await serve((req, res) => {
    courseHits.push(req.url ?? '');
    const r = routes[req.url ?? ''];
    if (!r) return void res.writeHead(404).end();
    if ('redirect' in r) return void res.writeHead(r.status ?? 302, { Location: r.redirect }).end();
    res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(r.body);
  });
  // Another site the network policy would allow (as it does public sites), but outside this scan's scope.
  const outsidePort = await serve((req, res) => {
    outsideHits.push(req.url ?? '');
    res.writeHead(200).end(slide('Text with a speling mistake.'));
  });
  // A private address the network policy refuses.
  const privatePort = await serve((req, res) => {
    privateHits.push(req.url ?? '');
    res.writeHead(200).end(slide('Text with a speling mistake.'));
  });
  origin = `http://127.0.0.1:${coursePort}`;
  outside = `http://127.0.0.1:${outsidePort}`;
  unreachable = `http://127.0.0.1:${privatePort}`;
  policy = new NetworkPolicy({ exemptAddresses: [{ ip: '127.0.0.1', port: coursePort }, { ip: '127.0.0.1', port: outsidePort }] });
  scope = { allowedOrigins: [origin], allowedPathPrefixes: ['/course/'], subrequestPolicy: 'public_allowed', allowedPorts: [coursePort] };
  proxy = new EgressProxy({ policy, scope, maxTotalBytes: 50_000_000, onBlocked: () => undefined });
  tmp = mkdtempSync(path.join(tmpdir(), 'cqa-text-'));
  browser = await chromium.launch(chromiumLaunchOptions({ port: await proxy.start(), username: proxy.username, password: proxy.password }, tmp));
  page = await browser.newPage();
});

afterAll(async () => {
  await browser?.close();
  await proxy?.stop();
  await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))));
  servers = [];
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  routes = {};
  courseHits = [];
  outsideHits = [];
  privateHits = [];
});

const inScope = (u: string) => policy.inScope(new URL(u), scope).ok;
const run = (platform: 'storyline' | 'rise', allow = inScope) => checkCourseText({ page, courseUrl: `${origin}/course/story.html`, platform, screens: [], inScope: allow });
const JS = '/course/html5/data/js';
const spelling = (r: Awaited<ReturnType<typeof run>>) => ({
  found: r.findings.filter((f) => f.ruleId === 'TXT-003').map((f) => f.title),
  gaps: r.checks.filter((c) => c.ruleId === 'TXT-003' && c.outcome === 'not_tested').map((c) => c.reasonDetail),
});

describe('course files fetched for the spelling check stay inside the scan scope', () => {
  it('follows a redirect that stays in scope, including a relative one', async () => {
    routes = { [`${JS}/data.js`]: { body: slideList('s1') }, [`${JS}/s1.js`]: { redirect: 'moved.js' }, [`${JS}/moved.js`]: { redirect: `${origin}${JS}/final.js` }, [`${JS}/final.js`]: { body: slide('Text with a speling mistake.') } };
    const r = spelling(await run('storyline'));
    expect(r.found).toEqual(['Possible misspelling: "speling" (Slide 1: s1)']);
    expect(r.gaps).toEqual([]);
  });

  it('never requests another site a slide redirects to, and reports the slide as not read', async () => {
    routes = { [`${JS}/data.js`]: { body: slideList('s1', 's2') }, [`${JS}/s1.js`]: { body: slide('All good here.') }, [`${JS}/s2.js`]: { redirect: `${outside}/s2.js` } };
    const r = spelling(await run('storyline'));
    expect(outsideHits).toEqual([]);
    expect(r.found).toEqual([]);
    expect(r.gaps).toEqual([expect.stringContaining('1 of 2 slides could not be read')]);
  });

  it('checks every hop, not only the first redirect', async () => {
    routes = { [`${JS}/data.js`]: { body: slideList('s1') }, [`${JS}/s1.js`]: { redirect: `${JS}/hop.js` }, [`${JS}/hop.js`]: { redirect: `${outside}/s1.js` } };
    const r = spelling(await run('storyline'));
    expect(courseHits).toContain(`${JS}/hop.js`);
    expect(outsideHits).toEqual([]);
    expect(r.gaps).toEqual([expect.stringContaining('could not be read')]);
  });

  it('never leaves scope and comes back', async () => {
    routes = { [`${JS}/data.js`]: { body: slideList('s1') }, [`${JS}/s1.js`]: { redirect: `${origin}/elsewhere/hop.js` }, '/elsewhere/hop.js': { redirect: `${origin}${JS}/final.js` }, [`${JS}/final.js`]: { body: slide('Text with a speling mistake.') } };
    const r = spelling(await run('storyline'));
    expect(courseHits).toContain(`${JS}/s1.js`);
    expect(courseHits).not.toContain('/elsewhere/hop.js');
    expect(r.found).toEqual([]);
    expect(r.gaps).toEqual([expect.stringContaining('could not be read')]);
  });

  it.each([301, 302, 303, 307, 308])('checks a redirect sent as %i', async (status) => {
    routes = { [`${JS}/data.js`]: { body: slideList('s1', 's2') }, [`${JS}/s1.js`]: { redirect: 'final.js', status }, [`${JS}/final.js`]: { body: slide('Text with a speling mistake.') }, [`${JS}/s2.js`]: { redirect: `${outside}/s2.js`, status } };
    const r = spelling(await run('storyline'));
    expect(r.found).toHaveLength(1);
    expect(outsideHits).toEqual([]);
    expect(r.gaps).toEqual([expect.stringContaining('1 of 2 slides could not be read')]);
  });

  it('follows an address with accented letters sent as plain UTF-8', async () => {
    // Node writes header values as Latin-1, so this puts the raw UTF-8 bytes on the wire.
    routes = { [`${JS}/data.js`]: { body: slideList('s1') }, [`${JS}/s1.js`]: { redirect: Buffer.from('caf\u00e9.js', 'utf8').toString('latin1') }, [`${JS}/caf%C3%A9.js`]: { body: slide('Text with a speling mistake.') } };
    expect(spelling(await run('storyline')).found).toHaveLength(1);
  });

  it('refuses a folder outside the allowed paths on the same site', async () => {
    routes = { [`${JS}/data.js`]: { body: slideList('s1') }, [`${JS}/s1.js`]: { redirect: '/other-course/s1.js' }, '/other-course/s1.js': { body: slide('Text with a speling mistake.') } };
    const r = spelling(await run('storyline'));
    expect(courseHits).toContain(`${JS}/s1.js`);
    expect(courseHits).not.toContain('/other-course/s1.js');
    expect(r.found).toEqual([]);
    expect(r.gaps).toEqual([expect.stringContaining('could not be read')]);
  });

  it("applies to the course's own list of slides and to Rise course data", async () => {
    routes = { [`${JS}/data.js`]: { redirect: `${outside}/data.js` }, '/course/runtime-data.js': { redirect: `${outside}/runtime-data.js` } };
    expect(spelling(await run('storyline')).gaps).toEqual([expect.stringContaining('could not be read')]);
    expect(spelling(await run('rise')).gaps).toEqual([expect.stringContaining('could not be read')]);
    expect(outsideHits).toEqual([]);
  });

  it('follows three redirects and gives up after that, reporting the slide as not read', async () => {
    const chain = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${JS}/${i ? `h${i}` : 's1'}.js`, { redirect: i === n - 1 ? 'final.js' : `h${i + 1}.js` }]));
    const ends = { [`${JS}/data.js`]: { body: slideList('s1') }, [`${JS}/final.js`]: { body: slide('Text with a speling mistake.') } };
    routes = { ...ends, ...chain(3) };
    expect(spelling(await run('storyline')).found).toHaveLength(1);
    routes = { ...ends, ...chain(4) };
    const r = spelling(await run('storyline'));
    expect(r.found).toEqual([]);
    expect(r.gaps).toHaveLength(1);
  });

  it('a redirect address that is not valid is reported as not read', async () => {
    routes = { [`${JS}/data.js`]: { body: slideList('s1') }, [`${JS}/s1.js`]: { redirect: 'http://[' } };
    expect(spelling(await run('storyline')).gaps).toHaveLength(1);
  });

  // The second layer: these fetches go through the scan's own proxy, so even with no scope check a private address is refused.
  it('the egress proxy refuses a redirect to a private address on its own', async () => {
    routes = { [`${JS}/data.js`]: { body: slideList('s1') }, [`${JS}/s1.js`]: { redirect: `${unreachable}/s1.js` } };
    const r = spelling(await run('storyline', () => true));
    expect(privateHits).toEqual([]);
    expect(r.gaps).toHaveLength(1);
  });
});
