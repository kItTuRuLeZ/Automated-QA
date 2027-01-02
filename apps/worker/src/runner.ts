import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { type Browser, type LaunchOptions, chromium } from 'playwright';
import type { BrowserInfo, CheckResult, CheckResultId, CourseState, CoverageSummary, EngineResult, Evidence, EvidenceId, EvidenceSink, Finding, FindingId, ProviderContext, ReasonCode, RuleId, RunStatus, ScanRun } from '@cqa/shared';
import { DEFAULT_LAYOUT_SETTINGS, MAPPINGS, applyRetestOutcome, type ArtifactStore, type Logger, type NetworkPolicy, QaStore, TRAVERSAL_RULES, type Store, deriveMappedExecutions, isReview360Url, newId, nowIso, rulesForEngines, seedStarterLibrary, setUploadCourses, unitsFromOutline, unitsFromPackage } from '@cqa/core';
import { findReview360Course } from './adapters/review360.js';
import { createHash } from 'node:crypto';
import { ENGINE_VERSION, recordRunLevelCases, runFunctionalTests } from './engines/functional.js';
import { RunRecorder } from './recorder.js';
import { Traversal, type TraversalOutput } from './engines/traversal.js';
import { ContentChecks, type LinkAppearance } from './engines/content.js';
import { type ScreenText, checkCourseText, visibleScreenText } from './engines/course-text.js';
import { storylineOutlineFromLink } from './engines/storyline-outline.js';
import { harnessInitScript, riseLmsBypassScript } from './adapters/scorm-harness.js';
import { popupLaunchScript } from './adapters/popup-launch.js';
import { BrandChecks } from './engines/brand.js';
import { runScormScenarios } from './engines/scorm.js';
import { LinkChecker } from './engines/links.js';
import { AccessibilityChecks } from './engines/accessibility.js';
import { KeyboardChecks } from './engines/keyboard.js';
import { Annotator } from './engines/annotate.js';
import { LayoutChecks } from './engines/layout.js';
import { runViewportPasses } from './engines/viewport-pass.js';
import { InitialCapture } from './engines/capture.js';
import { type BlockedConnection, EgressProxy } from './net/egress-proxy.js';
import { classifyBrowserError } from './browser-errors.js';
import { blocksScrolledIntoView } from './adapters/rise.js';
import { contentRoot } from './adapters/content-root.js';

const require = createRequire(import.meta.url);
let axeCache: string | undefined;
/** axe-core source from the installed package, read once. */
function axeSource(): string {
  axeCache ??= readFileSync(require.resolve('axe-core/axe.min.js'), 'utf8');
  return axeCache;
}

const PLAYWRIGHT_VERSION = (require('playwright/package.json') as { version: string }).version;

export interface WorkerDeps {
  store: Store;
  artifacts: ArtifactStore;
  policy: NetworkPolicy;
  tmpRoot: string;
  log: Logger;
  workerId: string;
  /** Starts the scan browser. Tests replace it to simulate a missing or crashing browser. */
  launchBrowser?: (options: LaunchOptions) => Promise<Browser>;
  leaseMs?: number;
  heartbeatMs?: number;
}

/**
 * Chromium flags that keep traffic inside the egress proxy (the sandbox stays enabled), plus one that lets
 * course media start without a click. A learner has always clicked something (a launch button, Next) before
 * a course plays its narration or intro video; the scanner's clicks are not counted as that by Chromium, so
 * without this flag a course whose Next waits for a video to end stays locked on its first screen.
 */
export const CHROMIUM_ARGS = ['--disable-quic', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--webrtc-ip-handling-policy=disable_non_proxied_udp', '--autoplay-policy=no-user-gesture-required'];

/**
 * Launch options for scan browsers: sandbox on, all traffic through the
 * per-run egress proxy (including loopback, via '<-loopback>'), QUIC off,
 * and WebRTC restricted to proxied connections.
 */
export function chromiumLaunchOptions(proxy: { port: number; username: string; password: string }, downloadsPath: string): LaunchOptions {
  return {
    headless: true,
    chromiumSandbox: true,
    args: CHROMIUM_ARGS,
    proxy: { server: `http://127.0.0.1:${proxy.port}`, bypass: '<-loopback>', username: proxy.username, password: proxy.password },
    downloadsPath,
  };
}

type AbortReason = 'cancelled' | 'budget_runtime' | 'worker_lost' | 'browser_crashed';

/**
 * Executes one claimed run end to end. Always finishes the run with a terminal
 * status and cleans up the browser, proxy, and temp directory.
 */
export async function runScan(deps: WorkerDeps, run: ScanRun): Promise<RunStatus> {
  const qaStore = new QaStore(deps.store.db);
  seedStarterLibrary(qaStore);
  const rec = new RunRecorder(qaStore, run.id);
  rec.begin();
  let status: RunStatus;
  try {
    status = await runScanInner(deps, run, rec);
  } finally {
    rec.stop();
  }
  try {
    const finished = deps.store.getRun(run.id);
    const reason = status === 'cancelled' ? 'The scan was cancelled before reaching this.' : (finished?.coverage?.budgetsReached.length ?? 0) > 0 ? 'The scan stopped at one of its limits before reaching this.' : `No control the scanner could operate led here, so a browser never showed it.${rec.lastVisitedTitle() ? ` The furthest screen it reached was "${rec.lastVisitedTitle()}". A Next button that stays disabled until the learner answers a question or finishes an activity stops the scanner there; add a behavior rule for that screen, or review the later screens by hand.` : ''}`;
    // A Storyline slide no other slide leads to is reached only from the course menu, which the walk does not use.
    rec.explainUnreached((u) => (status !== 'cancelled' && u.sourceId && rec.menuOnly.has(u.sourceId) ? 'No other slide leads here; a learner reaches it only from the course menu, which the scan does not use. Check it by hand.' : reason), { stoppedEarly: status === 'cancelled' || (finished?.coverage?.budgetsReached.length ?? 0) > 0 });
    rec.finalize(status === 'completed' || status === 'partial' || status === 'failed' || status === 'cancelled' ? status : 'failed', finished?.statusDetail);
  } catch (err) {
    deps.log.error({ err, runId: run.id }, 'could not finalize run progress');
  }
  if (run.retestOfRunId) {
    try {
      applyRetestOutcome(deps.store, run.id);
    } catch (err) {
      console.error("retest outcome could not be applied", err);
    }
  }
  return status;
}

async function runScanInner(deps: WorkerDeps, run: ScanRun, rec: RunRecorder): Promise<RunStatus> {
  const { store, log } = deps;
  const leaseMs = deps.leaseMs ?? 30_000;
  const heartbeatMs = deps.heartbeatMs ?? 1_000;
  // The address the person gave. For a Review 360 review page it becomes the course frame's address once the page shows it.
  let targetUrl = store.getRunTargetUrl(run.id)!;
  const controller = new AbortController();
  const abort = (reason: AbortReason) => {
    if (!controller.signal.aborted) controller.abort(reason);
  };
  let browser: Browser | undefined;
  let proxy: EgressProxy | undefined;
  let closing = false;
  const tmpDir = path.join(deps.tmpRoot, run.id);
  const blocked: BlockedConnection[] = [];

  controller.signal.addEventListener('abort', () => {
    closing = true;
    // Closing the browser interrupts any in-flight navigation immediately.
    void browser?.close().catch(() => undefined);
    void proxy?.stop();
  });

  const heartbeat = setInterval(() => {
    try {
      const hb = store.heartbeat(run.id, deps.workerId, leaseMs);
      if (hb.cancelRequested) abort('cancelled');
      else if (hb.leaseLost) abort('worker_lost');
    } catch (err) {
      log.error({ err, runId: run.id }, 'heartbeat failed');
    }
  }, heartbeatMs);
  const runStartedAt = Date.now();
  // Traversal stops itself at the runtime budget; this hard stop is a backstop.
  const runtimeTimer = setTimeout(() => abort('budget_runtime'), run.config.budgets.maxRuntimeMs + 30_000);
  const profile = run.config.profile;
  const excludedRules = new Map((profile?.ruleExclusions ?? []).map((x) => [x.ruleId, x.reason]));
  const severityOverrides = new Map((profile?.severityOverrides ?? []).map((x) => [x.ruleId, x]));
  const ownedRules = rulesForEngines(run.config.engines).filter((r) => !excludedRules.has(r.id));
  // Rules a client profile switches off are shown as not applicable with the reason, never as passed.
  for (const rule of rulesForEngines(run.config.engines)) {
    const why = excludedRules.get(rule.id);
    if (why) store.insertCheckResult({ id: newId<CheckResultId>(), runId: run.id, ruleId: rule.id, outcome: 'not_applicable', reason: 'excluded_by_profile', reasonDetail: `Switched off by client profile "${profile?.name}": ${why}`, durationMs: 0, evidenceIds: [], executedAt: nowIso() });
  }

  // The 'disconnected' event can arrive after the failed navigation it caused, so also ask the browser directly.
  const stopIfAborted = () => {
    if (!closing && browser && !browser.isConnected()) abort('browser_crashed');
    if (controller.signal.aborted) throw new Error('aborted');
  };

  const persistCheckNotTested = (reason: ReasonCode, detail?: string) => {
    for (const rule of ownedRules) {
      store.insertCheckResult({ id: newId<CheckResultId>(), runId: run.id, ruleId: rule.id, outcome: 'not_tested', reason, reasonDetail: detail, durationMs: 0, evidenceIds: [], executedAt: nowIso() });
    }
  };

  try {
    rec.stage('validating', 'Checking the address and scan settings');
    // Re-validate at run time: DNS may differ from submission time.
    const decision = await deps.policy.validateTarget(targetUrl, run.config.scope);
    if (!decision.ok) {
      persistCheckNotTested(decision.reason, decision.detail);
      store.finishRun(run.id, { status: 'failed', reason: decision.reason, detail: decision.detail });
      log.warn({ runId: run.id, reason: decision.reason }, 'target rejected at run start; browser not launched');
      return 'failed';
    }
    if (store.isCancelRequested(run.id)) abort('cancelled');
    if (controller.signal.aborted) throw new Error('aborted');
    rec.stage('discovering', 'Opening the course and listing what it contains');
    // A package already tells us a lot about what it contains. List that before any browser visit.
    setUploadCourses(new Map());
    if (run.config.target.kind === 'package' && run.config.target.packageId) {
      const pkg = store.getPackage(run.config.target.packageId);
      // Findings name the logical course, not this uploaded copy, so they match across the course's versions (and only those).
      setUploadCourses(new Map(pkg ? [[pkg.id, pkg.courseKey]] : []));
      if (pkg) {
        const inv = unitsFromPackage(pkg.inspection, pkg.inspection.launchChoices.find((c) => c.key === run.config.target.launchEntry)?.key);
        rec.seedUnits(inv.units, inv.launchUnitId);
        for (const e of pkg.inspection.authoringTool?.outline ?? []) if (e.menuOnly) rec.menuOnly.add(e.id);
      }
    }

    mkdirSync(tmpDir, { recursive: true });
    proxy = new EgressProxy({ policy: deps.policy, scope: run.config.scope, maxTotalBytes: run.config.budgets.maxTotalBytes, uncounted: run.config.target.kind === 'package' ? packageOrigins(run.config.scope.allowedOrigins) : undefined, onBlocked: (b) => blocked.push(b) });
    const proxyPort = await proxy.start();

    const viewport = run.config.viewports[0]!;
    const launch = deps.launchBrowser ?? ((o: LaunchOptions) => chromium.launch(o));
    try {
      browser = await launch(chromiumLaunchOptions({ port: proxyPort, username: proxy.username, password: proxy.password }, tmpDir));
    } catch (err) {
      // Nothing was checked: say why, in words the person can act on, instead of a raw Playwright stack.
      const why = classifyBrowserError(err);
      log.error({ err, runId: run.id }, 'scan browser could not be launched');
      persistCheckNotTested(why.reason, why.detail);
      store.finishRun(run.id, { status: 'failed', reason: why.reason, detail: why.detail });
      return 'failed';
    }
    // A browser that goes away on its own (crash, killed process) ends the run instead of leaving it waiting on dead pages.
    browser.on('disconnected', () => {
      if (!closing) abort('browser_crashed');
    });
    if (controller.signal.aborted) throw new Error('aborted');
    const context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
      deviceScaleFactor: viewport.deviceScaleFactor,
      isMobile: viewport.isMobile,
      hasTouch: viewport.hasTouch,
      serviceWorkers: 'block',
      acceptDownloads: false,
    });
    // tsx/esbuild may wrap serialized functions with a `__name` helper; define a no-op so page.evaluate works.
    await context.addInitScript({ content: 'globalThis.__name ??= (fn) => fn;' });
    await context.addInitScript({ content: riseLmsBypassScript() });
    await context.addInitScript({ content: popupLaunchScript() });
    // axe-core is injected into every frame before page scripts run (also works under a restrictive CSP).
    if (run.config.engines.accessibility) await context.addInitScript({ content: axeSource() });
    // SCORM packages get a test API in the exploring browser too, so the course behaves as it would in an LMS while it is clicked through.
    if (run.config.engines.scorm && run.config.scorm) {
      await context.addInitScript({ content: harnessInitScript({ version: run.config.scorm.version, learner: { id: 'cqa-test-learner', name: 'Test Learner' }, restore: {}, entry: 'ab-initio', launchData: run.config.scorm.launchData, masteryScore: run.config.scorm.masteryScore, priorTotalSeconds: 0 }) });
    }
    const page = await context.newPage();
    const userAgent = await page.evaluate(() => navigator.userAgent).catch(() => '');
    const browserInfo: BrowserInfo = { engine: 'chromium', version: browser.version(), userAgent, headless: true };
    store.setRunEnvironment(run.id, browserInfo, [
      { name: 'course-qa-automation', version: '0.1.0' },
      { name: 'playwright', version: PLAYWRIGHT_VERSION },
      { name: 'chromium', version: browser.version() },
    ]);

    const sink: EvidenceSink = {
      addEvidence: async (e) => {
        const ev: Evidence = { ...e, id: newId<EvidenceId>(), runId: run.id };
        store.insertEvidence(ev);
        return ev;
      },
      writeArtifact: async (a) => deps.artifacts.write(run.id, a).id,
    };
    // Images and media failures are reported with element context by MED-001/MED-002 instead of RUN-004.
    const excludeResourceTypes = [...(run.config.engines.media ? ['image', 'media'] : []), ...(run.config.engines.layout ? ['font'] : [])];
    const ctx: ProviderContext = { runId: run.id, config: run.config, budgets: run.config.budgets, viewport, signal: controller.signal, evidence: sink, page };
    const walkNotes: string[] = [];
    const contentErrors: string[] = [];
    if (isReview360Url(targetUrl)) {
      rec.stage('discovering', 'Opening the course inside the Review 360 page');
      const inner = await findReview360Course(page, targetUrl, run.config.budgets.navigationTimeoutMs);
      stopIfAborted();
      if (inner && deps.policy.inScope(new URL(inner), run.config.scope).ok) {
        walkNotes.push(`Opened the course from its Review 360 page: ${inner}`);
        targetUrl = inner;
      } else {
        // Checking Articulate's own review page instead of the course would report results about the wrong thing: stop here.
        const detail = inner ? `The Review 360 page shows the course from ${inner}, which is outside this scan's allowed addresses.` : 'The Review 360 page did not show a course. The link may be wrong or removed, or the review may need you to sign in to Review 360.';
        persistCheckNotTested('state_unreachable', detail);
        store.finishRun(run.id, { status: 'failed', reason: 'state_unreachable', detail });
        return 'failed';
      }
    }
    const capture = new InitialCapture({ policy: deps.policy, targetUrl, blocked: () => blocked, excludeResourceTypes });
    const out = await capture.capture(ctx);
    // A navigation that failed because the browser itself went away is a browser failure, not a course that would not load.
    // Chromium reports such a navigation as "net::ERR_ABORTED" or "Target … closed", so look at the page and the browser, not only the message.
    if (!closing && out.navigationFailed && (page.isClosed() || !browser.isConnected() || classifyBrowserError(out.navigationReasonDetail ?? '').reason === 'browser_crashed')) abort('browser_crashed');
    stopIfAborted();

    if (out.state) store.insertState(out.state);
    // A Storyline course opened from a link lists its scenes, slides and layers from its own data files, as a package
    // does, so its total is known before the walk. Every address is checked against the scan's scope first.
    if (run.config.target.kind !== 'package' && out.platform === 'storyline' && out.state && !out.navigationFailed && !out.outOfScope) {
      // Bounded so a slow server cannot use the walk's time: at most two minutes, or a tenth of the scan's time if less.
      const outline = await storylineOutlineFromLink(page, (u) => deps.policy.inScope(new URL(u), run.config.scope).ok, { deadline: Date.now() + Math.min(120_000, run.config.budgets.maxRuntimeMs / 10), signal: controller.signal }).catch(() => undefined);
      stopIfAborted();
      if (outline) {
        rec.seedUnits(unitsFromOutline(outline));
        for (const e of outline) if (e.menuOnly) rec.menuOnly.add(e.id);
      } else walkNotes.push("The course's slide list (html5/data/js/data.js) could not be read from the link, so slides are counted as the scan reaches them.");
    }
    for (const c of out.checkResults) store.insertCheckResult({ ...c, id: newId<CheckResultId>(), runId: run.id });
    for (const f of out.findings) store.upsertFinding({ ...f, id: newId<FindingId>(), runId: run.id, reviewer: { status: 'open', updatedAt: nowIso() }, createdAt: nowIso() });

    // ---- per-state content checks (links collected, media, text) ----
    const persistResults = (r: { checkResults?: Array<Omit<CheckResult, 'id' | 'runId'>>; checks?: Array<Omit<CheckResult, 'id' | 'runId'>>; findings: Array<Omit<Finding, 'id' | 'runId' | 'reviewer' | 'createdAt'>> }) => {
      for (const c of r.checkResults ?? r.checks ?? []) if (!excludedRules.has(c.ruleId)) store.insertCheckResult({ ...c, id: newId<CheckResultId>(), runId: run.id });
      for (const f of r.findings) {
        if (excludedRules.has(f.ruleId)) continue;
        const ov = severityOverrides.get(f.ruleId);
        const withOverride = ov && ov.severity !== f.severity ? { ...f, severityOverride: { from: f.severity, to: ov.severity, reviewer: `client profile "${profile?.name}"`, reason: ov.reason, at: nowIso() } } : f;
        store.upsertFinding({ ...withOverride, id: newId<FindingId>(), runId: run.id, reviewer: { status: 'open', updatedAt: nowIso() }, createdAt: nowIso() });
      }
    };
    const contentEngine = new ContentChecks();
    const contentOn = run.config.engines.links || run.config.engines.media || run.config.engines.content;
    const linkAppearances: LinkAppearance[] = [];
    // Course text for the spelling check of a course scanned from a link (an uploaded package is checked from its files).
    const textCheckOn = Boolean(run.config.engines.content) && run.config.target.kind !== 'package';
    const screenTexts: ScreenText[] = [];
    const layoutEngine =
      run.config.engines.layout || run.config.engines.performance
        ? new LayoutChecks({
          courseUrl: targetUrl,
          browser: () => browserInfo,
          settings: run.config.layout ?? DEFAULT_LAYOUT_SETTINGS,
          baselines: {
            lookup: (key) => store.getBaseline(run.projectId, targetUrl, key)?.artifactId,
            read: (id) => {
              const rec = store.getArtifact(id);
              try {
                return rec ? readFileSync(deps.artifacts.absolutePath(rec)) : undefined;
              } catch {
                return undefined;
              }
            },
          },
        })
        : undefined;
    // Storyline is a fixed-size stage that scales instead of reflowing: other screen sizes and the 320 px reflow check do not apply.
    const nonResponsive = out.platform === 'storyline' && !run.config.layout?.testNonResponsive;
    const SKIP_SIZE_TEXT = 'Storyline output is a fixed-size stage that is not designed to be responsive, so this screen size was not tested. Use "test other screen sizes anyway" to override.';
    const a11yEngine = new AccessibilityChecks();
    const keyboardEngine = new KeyboardChecks();
    const annotator = new Annotator();
    const brandEngine = run.config.engines.brand && profile ? new BrandChecks(profile) : undefined;
    const onStateReady = async (state: CourseState, repro: string[], pathKey = '', via?: 'natural' | 'assisted') => {
      rec.stateReached(state, via);
      const guarded = async (fn: () => Promise<void>) => {
        try {
          await fn();
        } catch (err) {
          if (controller.signal.aborted) throw err;
          contentErrors.push(truncateLine((err as Error).message));
        }
      };
      // Rise lessons scroll: record which listed blocks a learner would actually see, not only that the lesson opened.
      if (out.platform === 'rise') await guarded(async () => rec.blocksSeen(await blocksScrolledIntoView(await contentRoot(page)), state.id));
      // Run every engine first, then outline the affected elements while the page still shows this state, then save.
      const batches: Array<Parameters<typeof persistResults>[0]> = [];
      if (contentOn) {
        await guarded(async () => {
          const r = await contentEngine.checkState({ ...ctx, state }, state, repro);
          batches.push(r);
          linkAppearances.push(...r.links);
        });
      }
      // Rise and Storyline text is read from their course data at the end; the screen text is the fallback if that fails.
      if (textCheckOn) {
        await guarded(async () => void screenTexts.push({ where: state.lessonTitle || state.title || `Screen ${screenTexts.length + 1}`, text: await visibleScreenText(page) }));
      }
      if (run.config.engines.accessibility) await guarded(async () => void batches.push(await a11yEngine.checkState({ ...ctx, state }, state, repro, { skipReflow: nonResponsive ? 'Storyline output is a fixed-size stage that is not designed to reflow at narrow widths, so the 320 px reflow check does not apply.' : undefined })));
      if (run.config.engines.keyboard) await guarded(async () => void batches.push(await keyboardEngine.journey({ ...ctx, state }, state, repro)));
      if (layoutEngine && run.config.engines.layout) await guarded(async () => void batches.push(await layoutEngine.checkState({ ...ctx, state }, state, repro, pathKey)));
      if (brandEngine) await guarded(async () => void batches.push(await brandEngine.checkState({ ...ctx, state }, state, repro)));
      await guarded(async () => annotator.annotateFindings({ ...ctx, state }, state.id, batches.flatMap((b) => b.findings)));
      for (const b of batches) persistResults(b);
    };
    const pageUsable = Boolean(out.state) && !out.navigationFailed && !out.outOfScope;
    // Page-load evidence comes from the first, cold-cache navigation.
    if (layoutEngine && run.config.engines.performance && pageUsable && out.state) persistResults(await layoutEngine.perf(ctx, out.state, out.perf, [`Open ${targetUrl}`]));

    // ---- bounded traversal ----
    let traversal: TraversalOutput | undefined;
    let traversalError: string | undefined;
    rec.stage('running', 'Checking screens and exercising controls');
    const riseWalk = Boolean(run.config.engines.functional) && out.platform === 'rise';
    if (run.config.engines.traversal) {
      if (out.state && !out.navigationFailed && !out.outOfScope) {
        try {
          const engine = new Traversal({
            targetUrl,
            rootState: out.state,
            // On Rise the walk shares the run's time with the interaction tests, which only start when it ends.
            deadline: runStartedAt + run.config.budgets.maxRuntimeMs * (riseWalk ? 0.5 : 1),
            blocked: () => blocked,
            excludeResourceTypes,
            onStateReady,
            onLayersShown: (lessonId, positions) => rec.layersShown(lessonId, positions),
            onBlocksSeen: (blockIds, stateId) => rec.blocksSeen(blockIds, stateId),
            gates: new QaStore(store.db).listRules(run.projectId).filter((r) => r.continueAfter && r.reviewState !== 'retired').map((r) => ({ title: r.title, unitMatch: r.unitMatch, items: r.requiredItems, ordered: r.orderPolicy === 'sequence' })),
            autoAnswer: Boolean(run.config.autoAnswer),
            navigationOnly: Boolean(run.config.engines.functional) && out.platform === 'storyline',
            walkOnly: riseWalk,
            onActions: (state, candidates) => rec.actionsDiscovered(state, candidates),
            keyboardPass: run.config.engines.keyboard ? (input) => keyboardEngine.activate(input) : undefined,
          });
          traversal = await engine.explore({ ...ctx, state: out.state }, (state) => store.insertState(state));
          store.insertActions(traversal.actions);
          for (const c of traversal.checkResults) store.insertCheckResult({ ...c, id: newId<CheckResultId>(), runId: run.id });
          // What stopped the walk getting past a screen (a rule item not found, a question it could not answer, a screen
          // it could not reach again) is a gap the reader must see. Budget limits are already reported by COV-004.
          for (const n of traversal.coverage) {
            if (String(n.reason).startsWith('budget_')) continue;
            store.insertCheckResult({ id: newId<CheckResultId>(), runId: run.id, ruleId: 'COV-005' as RuleId, stateId: n.stateId, viewportName: run.config.viewports[0]?.name, outcome: 'not_tested', reason: n.reason, reasonDetail: n.detail, durationMs: 0, evidenceIds: [], executedAt: nowIso() });
          }
          for (const f of traversal.findings) store.upsertFinding({ ...f, id: newId<FindingId>(), runId: run.id, reviewer: { status: 'open', updatedAt: nowIso() }, createdAt: nowIso() });
        } catch (err) {
          if (controller.signal.aborted) throw err;
          traversalError = truncateLine((err as Error).message);
          log.error({ err, runId: run.id }, 'traversal failed');
          for (const rule of TRAVERSAL_RULES) store.insertCheckResult({ id: newId<CheckResultId>(), runId: run.id, ruleId: rule.id, outcome: 'error', reason: 'engine_error', reasonDetail: traversalError, durationMs: 0, evidenceIds: [], executedAt: nowIso() });
        }
      } else {
        const why: ReasonCode = out.outOfScope ? 'out_of_scope' : (out.navigationReason ?? 'state_unreachable');
        for (const rule of TRAVERSAL_RULES) store.insertCheckResult({ id: newId<CheckResultId>(), runId: run.id, ruleId: rule.id, outcome: 'not_tested', reason: why, durationMs: 0, evidenceIds: [], executedAt: nowIso() });
      }
    }

    // Without traversal, content checks run once on the captured page.
    if (!run.config.engines.traversal && pageUsable && out.state) await onStateReady(out.state, [`Open ${targetUrl} in Chromium.`], '');

    // ---- the same screens at the other viewports (separate contexts with their own device settings) ----
    if (layoutEngine && run.config.engines.layout && pageUsable && out.state && run.config.viewports.length > 1 && nonResponsive) {
      for (const v of run.config.viewports.slice(1)) {
        persistResults({
          checks: (['LAY-001', 'LAY-002', 'LAY-003', 'LAY-004', 'LAY-005'] as const).map((id) => ({ ruleId: id, stateId: out.state!.id, viewportName: v.name, outcome: 'not_applicable' as const, reasonDetail: SKIP_SIZE_TEXT, durationMs: 0, evidenceIds: [], executedAt: nowIso() })),
          findings: [],
        });
      }
    } else if (layoutEngine && run.config.engines.layout && pageUsable && out.state && run.config.viewports.length > 1) {
      try {
        await runViewportPasses({
          browser,
          run,
          targetUrl,
          replay: traversal?.replay ?? [{ stateId: out.state.id, steps: [] }],
          states: traversal?.states ?? [out.state],
          ctx,
          layout: layoutEngine,
          annotator,
          persist: persistResults,
          deadline: runStartedAt + run.config.budgets.maxRuntimeMs,
        });
      } catch (err) {
        if (controller.signal.aborted) throw err;
        contentErrors.push(`Viewport checks failed: ${truncateLine((err as Error).message)}`);
      }
    }

    // ---- SCORM test harness scenarios (fresh contexts; results describe the harness, not an LMS) ----
    if (run.config.engines.scorm && run.config.scorm && pageUsable) {
      try {
        await runScormScenarios({ browser, run, targetUrl, settings: run.config.scorm, ctx, persist: persistResults, deadline: runStartedAt + run.config.budgets.maxRuntimeMs });
      } catch (err) {
        if (controller.signal.aborted) throw err;
        contentErrors.push(`SCORM harness failed: ${truncateLine((err as Error).message)}`);
      }
    }

    // ---- functional tests: interaction cases and behavior rules, each in a fresh context at the screen it belongs to ----
    const qa = new QaStore(store.db);
    const configHash = createHash('sha256').update(JSON.stringify({ engines: run.config.engines, scope: run.config.scope, budgets: run.config.budgets, viewports: run.config.viewports, target: run.config.target })).digest('hex').slice(0, 16);
    const pkgForHash = run.config.target.kind === 'package' && run.config.target.packageId ? store.getPackage(run.config.target.packageId) : undefined;
    const contentHash = pkgForHash?.sha256?.slice(0, 16) ?? out.state?.signature.slice(0, 16);
    const notOpened = out.outOfScope ? 'The course redirected outside the addresses this scan may visit, so this check did not run.' : 'The course could not be opened, so this check did not run.';
    let functionalNotRun: string | undefined = pageUsable && out.state ? undefined : notOpened;
    if (run.config.engines.functional && pageUsable && out.state) {
      rec.stage('running', 'Testing interactions and behavior rules');
      try {
        const defs = new Map(qa.listDefinitions().map((d) => [d.id, d]));
        const fr = await runFunctionalTests({
          browser,
          run,
          targetUrl,
          replay: traversal?.replay ?? [{ stateId: out.state.id, steps: [] }],
          states: traversal?.states ?? [out.state],
          qa,
          rec,
          definitions: defs,
          rules: qa.listRules(run.projectId),
          deadline: runStartedAt + run.config.budgets.maxRuntimeMs,
          signal: controller.signal,
          evidence: sink,
          contentHash,
          configHash,
          newContext: async () => {
            const c = await browser!.newContext({ viewport: { width: viewport.width, height: viewport.height }, deviceScaleFactor: viewport.deviceScaleFactor, isMobile: viewport.isMobile, hasTouch: viewport.hasTouch, serviceWorkers: 'block', acceptDownloads: false });
            await c.addInitScript({ content: 'globalThis.__name ??= (fn) => fn;' });
            await c.addInitScript({ content: riseLmsBypassScript() });
            await c.addInitScript({ content: popupLaunchScript() });
            if (run.config.engines.scorm && run.config.scorm) await c.addInitScript({ content: harnessInitScript({ version: run.config.scorm.version, learner: { id: 'cqa-test-learner', name: 'Test Learner' }, restore: {}, entry: 'ab-initio', launchData: run.config.scorm.launchData, masteryScore: run.config.scorm.masteryScore, priorTotalSeconds: 0 }) });
            return c;
          },
        });
        persistResults({ checks: fr.checks, findings: fr.findings });
      } catch (err) {
        if (controller.signal.aborted) throw err;
        contentErrors.push(`Functional tests failed: ${truncateLine((err as Error).message)}`);
        functionalNotRun = `The interaction tests stopped with an error, so this check did not run: ${truncateLine((err as Error).message)}`;
      }
    }

    // ---- link destinations (once per run, from every reached state) ----
    let linkCoverage: EngineResult['coverage'] = [];
    if (run.config.engines.links && pageUsable) {
      const checker = new LinkChecker(deps.policy, run.config);
      const policyLinks = applyLinkPolicy(linkAppearances, run.config.skipExternalLinks ? { checkExternalLinks: false, excludedUrlPatterns: profile?.linkPolicy.excludedUrlPatterns ?? [] } : profile?.linkPolicy, targetUrl);
      const lr = await checker.checkAll(policyLinks.kept, sink, run.id);
      if (policyLinks.skipped) lr.checkResults?.push?.({ ruleId: 'LNK-001', outcome: 'not_applicable', reason: 'excluded_by_profile', reasonDetail: `${policyLinks.skipped} link(s) were not requested: ${run.config.skipExternalLinks ? 'uploaded packages are not allowed to make outside requests' : `the link policy in client profile "${profile?.name}" excludes them`}.`, durationMs: 0, evidenceIds: [], executedAt: nowIso() } as never);
      persistResults(lr);
      linkCoverage = lr.coverage;
    }

    // ---- course text: spelling and wording (once per run) ----
    if (run.config.engines.content && run.config.target.kind === 'package') {
      const detail = 'An uploaded package has its text checked from its files instead (PKG-012 and PKG-013).';
      persistResults({ checks: (['TXT-003', 'TXT-004'] as const).map((id) => ({ ruleId: id as RuleId, outcome: 'not_applicable' as const, reasonDetail: detail, durationMs: 0, evidenceIds: [], executedAt: nowIso() })), findings: [] });
    }
    if (textCheckOn) {
      // A spelling check that could not run is a gap the course text case must show, not "does not apply".
      const notRun = (outcome: 'not_tested' | 'error', reason: ReasonCode, detail: string) =>
        persistResults({ checks: (['TXT-003', 'TXT-004'] as const).map((id) => ({ ruleId: id as RuleId, outcome, reason, reasonDetail: detail, durationMs: 0, evidenceIds: [], executedAt: nowIso() })), findings: [] });
      if (!pageUsable) notRun('not_tested', 'state_unreachable', 'The course could not be opened, so its text was not checked.');
      else {
        rec.stage('running', 'Checking spelling and wording');
        try {
          persistResults(await checkCourseText({ page, courseUrl: targetUrl, platform: out.platform, screens: screenTexts, inScope: (u) => deps.policy.inScope(new URL(u), run.config.scope).ok }));
        } catch (err) {
          if (controller.signal.aborted) throw err;
          contentErrors.push(`Spelling check failed: ${truncateLine((err as Error).message)}`);
          notRun('error', 'engine_error', `The spelling check failed: ${truncateLine((err as Error).message)}`);
        }
      }
    }

    // Mapped cases report what the engines above recorded; everything else with no automation joins the manual queue.
    const quick = !run.config.engines.functional && run.config.qaProfile === 'quick';
    // A targeted rerun reports only the tests it was asked to run: no mapped engine results and no manual queue.
    if ((run.config.engines.functional || quick) && !run.config.focus) {
      const defs = new Map(qa.listDefinitions().map((d) => [d.id, d]));
      const unitOfState = new Map<string, string>();
      for (const s of store.listStates(run.id)) {
        const u = rec.unitOf(s);
        if (u) unitOfState.set(s.id, u);
      }
      // Package file results belong to the screen the launch page opened as; failing that, to the package item itself.
      const staticUnit = (out.state ? rec.unitOf(out.state) : undefined) ?? qa.listUnits(run.id).find((u) => u.kind === 'sco')?.id;
      for (const e of deriveMappedExecutions({ runId: run.id, checks: store.listCheckResults(run.id), unitOfState, engines: run.config.engines, staticUnitId: staticUnit, onlyStatic: quick, definitions: defs, engineVersion: ENGINE_VERSION, contentHash, configHash, now: nowIso })) qa.insertExecution(e);
      if (!quick) recordRunLevelCases({ qa, runId: run.id, definitions: defs, hasRules: qa.listRules(run.projectId).some((r) => r.reviewState !== 'retired' && !r.assessment), hasAnswerKeys: qa.listRules(run.projectId).some((r) => r.reviewState !== 'retired' && Boolean(r.assessment)), notRun: functionalNotRun, mappedIds: new Set(MAPPINGS.map((m) => m.caseId)), contentHash, configHash });
      // The functional rules themselves: not applicable (with the reason) when nothing applied, never a silent pass.
      const haveFun = new Set(store.listCheckResults(run.id).map((c) => c.ruleId));
      if (run.config.engines.functional) for (const id of ['FUN-001', 'FUN-002']) if (!haveFun.has(id)) store.insertCheckResult({ id: newId<CheckResultId>(), runId: run.id, ruleId: id, ...(functionalNotRun ? { outcome: pageUsable ? 'error' as const : 'not_tested' as const, reason: pageUsable ? 'engine_error' as const : out.outOfScope ? 'out_of_scope' as const : 'state_unreachable' as const, reasonDetail: functionalNotRun } : { outcome: 'not_applicable' as const, reasonDetail: id === 'FUN-002' ? 'No behavior rule is configured for this course.' : 'No tab, accordion, dialog or Next/Previous control was detected on a visited screen.' }), durationMs: 0, evidenceIds: [], executedAt: nowIso() });
      qa.recount(run.id);
    }

    // Every owned rule ends with a result or a reason; never an implicit pass.
    const have = new Set(store.listCheckResults(run.id).map((c) => c.ruleId));
    const fallbackReason: ReasonCode = out.outOfScope ? 'out_of_scope' : out.navigationFailed ? (out.navigationReason ?? 'navigation_failed') : 'state_unreachable';
    for (const rule of ownedRules) {
      if (!have.has(rule.id)) store.insertCheckResult({ id: newId<CheckResultId>(), runId: run.id, ruleId: rule.id, outcome: 'not_tested', reason: fallbackReason, reasonDetail: 'This check did not run for this scan.', durationMs: 0, evidenceIds: [], executedAt: nowIso() });
    }

    const budgetsReached: ReasonCode[] = [...(proxy.byteBudgetExceeded ? (['budget_bytes'] as ReasonCode[]) : []), ...(traversal?.budgetsReached ?? []), ...linkCoverage.map((c) => c.reason)];
    const actions = traversal?.actions ?? [];
    const coverage: CoverageSummary = {
      statesReached: traversal?.states.length ?? (out.state ? 1 : 0),
      actionsAttempted: actions.filter((a) => a.outcome !== 'skipped' && a.outcome !== 'not_attempted').length,
      actionsSkipped: actions.filter((a) => a.outcome === 'skipped' || a.outcome === 'not_attempted').length,
      inaccessibleFrames: traversal?.inaccessibleFrames ?? 0,
      unsupportedSurfaces: traversal?.unsupportedSurfaces ?? 0,
      failedTransitions: traversal?.failedTransitions ?? 0,
      budgetsReached,
      blockedRequests: new Set(blocked.filter((b) => b.host).map((b) => b.url)).size,
      platform: out.platform,
      ...(traversal?.walkAids?.length || walkNotes.length ? { walkAids: [...walkNotes, ...(traversal?.walkAids ?? [])] } : {}),
    };

    // Screens that could not be reached again at another viewport leave that viewport only partly checked.
    const viewportGaps = run.config.engines.layout ? store.listCheckResults(run.id).filter((c) => c.ruleId === 'LAY-001' && c.reason === 'state_unreachable').length : 0;

    let status: RunStatus = 'completed';
    let reason: ReasonCode | undefined;
    let detail: string | undefined;
    if (out.navigationFailed) {
      status = 'failed';
      reason = out.navigationReason;
      detail = out.navigationReasonDetail || 'The initial page could not be loaded, so page checks were not run.';
    } else if (out.outOfScope || budgetsReached.length || out.errors.length || traversalError || coverage.failedTransitions || contentErrors.length || viewportGaps) {
      status = 'partial';
      reason = out.outOfScope ? 'out_of_scope' : budgetsReached[0] ?? (coverage.failedTransitions || viewportGaps ? 'state_unreachable' : 'engine_error');
      const parts = [
        out.outOfScope ? 'The target redirected outside the scan scope.' : '',
        budgetsReached.length ? `The scan stopped at its limit for ${[...new Set(budgetsReached.map((b) => BUDGET_PLAIN[b] ?? b))].join(', ')}, so later screens were not checked.` : '',
        coverage.failedTransitions ? `The scan could not repeat ${coverage.failedTransitions === 1 ? 'one of its steps' : `${coverage.failedTransitions} of its steps`}, so ${coverage.failedTransitions === 1 ? 'a screen' : 'some screens'} may have been checked only in part.` : '',
        traversalError ? `Traversal error: ${traversalError}` : '',
        viewportGaps ? `${viewportGaps} screen(s) could not be reached again at a smaller viewport and were not checked there.` : '',
        contentErrors.length ? `Content checks failed on ${contentErrors.length} state(s): ${contentErrors[0]}` : '',
        ...out.errors.map((e) => e.message),
      ].filter(Boolean);
      detail = parts.join(' ') || 'Some content could not be checked.';
    }
    // Engines that catch their own errors can reach here after the browser died or the scan was cancelled; the abort reason decides the ending.
    stopIfAborted();
    rec.stage('finalizing', 'Saving results');
    store.finishRun(run.id, { status, reason, detail, coverage });
    return status;
  } catch (err) {
    const why = (controller.signal.reason as AbortReason | undefined) ?? undefined;
    if (why === 'cancelled') {
      recordUnfinished(store, run.id, 'cancelled');
      store.finishRun(run.id, { status: 'cancelled', reason: 'cancelled', detail: 'Cancelled by the user. Checks not yet run are marked not tested.' });
      return 'cancelled';
    }
    if (why === 'budget_runtime') {
      recordUnfinished(store, run.id, 'budget_runtime');
      const partial = store.listCheckResults(run.id).some((c) => c.outcome !== 'not_tested');
      store.finishRun(run.id, { status: partial ? 'partial' : 'failed', reason: 'budget_runtime', detail: `Stopped at the ${run.config.budgets.maxRuntimeMs} ms runtime budget.` });
      return partial ? 'partial' : 'failed';
    }
    if (why === 'browser_crashed') {
      const detail = 'The scan browser closed or crashed during the scan. Results up to that point are kept; checks not yet run are marked not tested.';
      recordUnfinished(store, run.id, 'browser_crashed', detail);
      store.finishRun(run.id, { status: 'failed', reason: 'browser_crashed', detail });
      return 'failed';
    }
    if (why === 'worker_lost') {
      log.error({ runId: run.id }, 'lease lost; abandoning run');
      return 'failed';
    }
    log.error({ err, runId: run.id }, 'scan failed');
    const failure = classifyBrowserError(err);
    recordUnfinished(store, run.id, failure.reason, failure.detail);
    store.finishRun(run.id, { status: 'failed', reason: failure.reason, detail: failure.detail });
    return 'failed';
  } finally {
    closing = true;
    clearInterval(heartbeat);
    clearTimeout(runtimeTimer);
    await browser?.close().catch(() => undefined);
    await proxy?.stop().catch(() => undefined);
    // Windows can hold a just-closed browser's files for a moment; retry, and never let cleanup turn a finished scan into a crash.
    try {
      rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch (err) {
      deps.log.warn({ err, runId: run.id }, 'could not remove the scan temp folder; it is cleared at the next start');
    }
  }
}

/** Every Phase 1 rule without a result gets `not_tested` (or `error`) with a reason, never an implicit pass. */
function recordUnfinished(store: Store, runId: ScanRun['id'], reason: ReasonCode, detail?: string): void {
  const run = store.getRun(runId)!;
  const done = new Set(store.listCheckResults(runId).map((c) => c.ruleId));
  const excluded = new Set((run.config.profile?.ruleExclusions ?? []).map((x) => x.ruleId));
  for (const rule of rulesForEngines(run.config.engines)) {
    if (done.has(rule.id) || excluded.has(rule.id)) continue;
    store.insertCheckResult({
      id: newId<CheckResultId>(),
      runId,
      ruleId: rule.id,
      outcome: reason === 'engine_error' ? 'error' : 'not_tested',
      reason,
      reasonDetail: detail,
      durationMs: 0,
      evidenceIds: [],
      executedAt: nowIso(),
    });
  }
}

function truncateLine(s: string): string {
  const line = s.split('\n')[0] ?? '';
  return line.length > 300 ? `${line.slice(0, 299)}…` : line;
}

/** Applies a client profile's link policy; skipped links are counted so the report can say so. */
function applyLinkPolicy(links: LinkAppearance[], policy: { checkExternalLinks: boolean; excludedUrlPatterns: string[] } | undefined, courseUrl: string): { kept: LinkAppearance[]; skipped: number } {
  if (!policy || (policy.checkExternalLinks && policy.excludedUrlPatterns.length === 0)) return { kept: links, skipped: 0 };
  let origin = '';
  try {
    origin = new URL(courseUrl).origin;
  } catch {
    /* keep empty */
  }
  const patterns = policy.excludedUrlPatterns.map((p) => p.toLowerCase());
  const kept = links.filter((l) => {
    const href = String((l.link as { href?: string }).href ?? '');
    if (patterns.some((p) => href.toLowerCase().includes(p))) return false;
    if (!policy.checkExternalLinks) {
      try {
        if (new URL(href).origin !== origin) return false;
      } catch {
        return true;
      }
    }
    return true;
  });
  return { kept, skipped: links.length - kept.length };
}

/** Scan limits in plain words, for the reason a scan stopped. */
const BUDGET_PLAIN: Record<string, string> = { budget_states: 'the number of screens', budget_depth: 'how many clicks deep it goes', budget_pages: 'the number of pages', budget_runtime: 'time', budget_bytes: 'the amount of data downloaded' };

/** The loopback origins of an uploaded package: the only traffic that comes from this computer's disk, not the internet. */
function packageOrigins(origins: readonly string[]): Array<{ host: string; port: number }> {
  const out: Array<{ host: string; port: number }> = [];
  for (const o of origins) {
    try {
      const u = new URL(o);
      if (u.hostname === '127.0.0.1' && u.port) out.push({ host: u.hostname, port: Number(u.port) });
    } catch {
      /* ignore */
    }
  }
  return out;
}
