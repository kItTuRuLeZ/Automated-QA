import { FINGERPRINT_SCHEME } from './fingerprint.js';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EngineSelection, LayoutSettings, ProjectId, ScanBudgets, ScanConfig, ScanScope, TerminologyRule, ProfileSnapshot, Viewport } from '@cqa/shared';
import { DEFAULT_REDACTION } from './redaction.js';

export interface DataPaths {
  root: string;
  dbFile: string;
  artifacts: string;
  /** Uploaded course packages: the original ZIP and its extracted files, one folder per package. */
  packages: string;
  tmp: string;
}

/** Repository root, derived from this file so every process (server, worker) shares one data directory. */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

/** Resolves and creates the data directory layout. `CQA_DATA_DIR` overrides the default `<repo>/data`. */
export function resolveDataPaths(root = process.env.CQA_DATA_DIR ?? path.join(REPO_ROOT, 'data')): DataPaths {
  const abs = path.resolve(root);
  const paths = { root: abs, dbFile: path.join(abs, 'qa.sqlite'), artifacts: path.join(abs, 'artifacts'), packages: path.join(abs, 'packages'), tmp: path.join(abs, 'tmp') };
  for (const dir of [paths.root, paths.artifacts, paths.packages, paths.tmp]) mkdirSync(dir, { recursive: true });
  return paths;
}

export const SERVER_HOST = '127.0.0.1';
export const SERVER_PORT = Number(process.env.CQA_PORT ?? 4317);
export const WEB_DEV_PORT = 5317;
/** Port of the separate, restricted origin that serves extracted course packages (never the app's own port). */
export const PACKAGE_PORT = Number(process.env.CQA_PACKAGE_PORT ?? 4318);

export const DEFAULT_VIEWPORT: Viewport = { name: 'desktop', width: 1440, height: 900, deviceScaleFactor: 1, isMobile: false, hasTouch: false };

export const VIEWPORT_PRESETS: readonly Viewport[] = [
  DEFAULT_VIEWPORT,
  { name: 'laptop', width: 1366, height: 768, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
  { name: 'tablet', width: 768, height: 1024, deviceScaleFactor: 1, isMobile: true, hasTouch: true },
  { name: 'mobile', width: 390, height: 844, deviceScaleFactor: 1, isMobile: true, hasTouch: true },
];

export const DEFAULT_BUDGETS: ScanBudgets = {
  maxPages: 10,
  maxStates: 25,
  maxDepth: 4,
  maxRuntimeMs: 300_000,
  navigationTimeoutMs: 30_000,
  actionTimeoutMs: 10_000,
  maxRedirects: 10,
  maxResponseBytes: 50 * 1024 * 1024,
  // A safety net, not a cut-off: courses ship large GIFs and videos (an 81 MB GIF stopped a real scan at the old 200 MB).
  maxTotalBytes: 1024 * 1024 * 1024,
  maxDownloads: 0,
  concurrency: 1,
  maxLinkChecks: 200,
  linkCheckTimeoutMs: 10_000,
  linkCheckBudgetMs: 120_000,
};

/** Engines available so far: initial capture, bounded traversal, links, media, and text checks. */
export const DEFAULT_ENGINES: EngineSelection = {
  capture: true,
  traversal: true,
  links: true,
  media: true,
  content: true,
  accessibility: true,
  keyboard: true,
  layout: true,
  performance: true,
  visualBaseline: false,
  advisory: false,
};

/** Accessible-name fragments that mark a control as unsafe to click during read-only exploration. */
export const DEFAULT_DENIED_NAME_PATTERNS = [
  'submit',
  'delete',
  'remove',
  'send',
  'purchase',
  'buy',
  'pay',
  'checkout',
  'order',
  'sign out',
  'log out',
  'logout',
  'sign off',
  'reset',
  'restart',
  'unsubscribe',
  'publish',
  'confirm',
  'save',
  'upload',
  'download',
  'print',
  'exit',
  'quit',
  'retake',
  'retry',
  'check answer',
];

/**
 * Placeholder and production-note patterns: regular expressions, case-insensitive
 * unless prefixed with `cs:` (used for all-caps markers like TBD so "a todo item" is not flagged).
 * Matches are TXT-001 findings unless excluded.
 */
export const DEFAULT_PLACEHOLDER_PATTERNS = [
  String.raw`lorem ipsum`,
  String.raw`\bdolor sit amet\b`,
  String.raw`cs:\bTBD\b`,
  String.raw`cs:\bTBC\b`,
  String.raw`cs:\bTODO\b`,
  String.raw`cs:\bFIXME\b`,
  String.raw`cs:\bXXX+\b`,
  String.raw`\[\s*(insert|add|placeholder|image|graphic|audio|video|text|copy|link)\b[^\]]{0,80}\]`,
  String.raw`\bnote\s+to\s+(the\s+)?(gd|graphic\s+designer|designer|dev|developer|programmer|reviewer|sme|id|instructional\s+designer|editor|author)\b`,
  String.raw`\b(placeholder|dummy)\s+(text|copy|image|content)\b`,
  String.raw`\{\{[^}]{1,60}\}\}`,
];

/**
 * Size warning thresholds for MED-005. These are application defaults, not a
 * standard; set them per project when a client has its own limits.
 */
export const DEFAULT_MEDIA_THRESHOLDS = {
  maxImageBytes: 1_000_000,
  maxMediaBytes: 50_000_000,
  provenance: 'Application default (1 MB per image, 50 MB per audio/video file); not a published standard.',
};

/** Page-load warning thresholds. Application defaults, not a published standard. */
export const DEFAULT_LAYOUT_SETTINGS: LayoutSettings = {
  maxStatesPerViewport: 6,
  perf: {
    loadMs: 5_000,
    totalBytes: 5_000_000,
    requestCount: 100,
    provenance: 'Application default (5 s load, 5 MB transferred, 100 requests); not a published standard. Cold cache, headless Chromium, this machine and network.',
  },
  baselineDiffRatio: 0.005,
};

/** Looks up viewport presets by name (case-insensitive). */
export function viewportsByName(names: readonly string[]): Viewport[] {
  const out: Viewport[] = [];
  for (const n of names) {
    const v = VIEWPORT_PRESETS.find((p) => p.name === n.toLowerCase());
    if (v && !out.some((o) => o.name === v.name)) out.push(v);
  }
  return out;
}

export function defaultScopeFor(url: URL): ScanScope {
  const port = url.port ? [Number(url.port)] : [];
  return { allowedOrigins: [url.origin], allowedPathPrefixes: [], subrequestPolicy: 'public_allowed', allowedPorts: port };
}

export function buildScanConfig(input: {
  projectId: ProjectId;
  url: URL;
  scope?: Partial<ScanScope>;
  navigationTimeoutMs?: number;
  viewport?: Viewport;
  /** All viewports to test; the first is the primary one used for exploration. Overrides `viewport`. */
  viewports?: Viewport[];
  explore?: boolean;
  accessibility?: boolean;
  /** Responsive layout, visual heuristics, and performance evidence. */
  layout?: boolean;
  /** Compare screenshots with the course's stored baseline (only identical settings are compared). */
  compareBaseline?: boolean;
  perf?: Partial<LayoutSettings['perf']>;
  /** Test other screen sizes even on non-responsive platforms (Storyline). */
  testNonResponsive?: boolean;
  /** Functional behavior tests (interaction cases and behavior rules). */
  functional?: boolean;
  qaProfile?: ScanConfig['qaProfile'];
  autoAnswer?: boolean;
  traces?: 'off' | 'first_failure';
  maxStates?: number;
  maxDepth?: number;
  terminology?: TerminologyRule[];
  textExclusions?: string[];
  /** Client profile settings for this scan (a copy; later edits to the profile do not change it). */
  profile?: ProfileSnapshot;
}): ScanConfig {
  const scope = { ...defaultScopeFor(input.url), ...input.scope };
  return {
    projectId: input.projectId,
    target: { kind: 'url', url: input.url.toString() },
    scope,
    budgets: {
      ...DEFAULT_BUDGETS,
      navigationTimeoutMs: input.navigationTimeoutMs ?? DEFAULT_BUDGETS.navigationTimeoutMs,
      maxStates: input.maxStates ?? DEFAULT_BUDGETS.maxStates,
      maxDepth: input.maxDepth ?? DEFAULT_BUDGETS.maxDepth,
    },
    viewports: input.viewports?.length ? input.viewports : [input.viewport ?? DEFAULT_VIEWPORT],
    engines: {
      ...DEFAULT_ENGINES,
      traversal: input.explore ?? true,
      accessibility: input.accessibility ?? true,
      keyboard: input.accessibility ?? true,
      layout: input.layout ?? true,
      performance: input.layout ?? true,
      visualBaseline: input.compareBaseline ?? false,
      brand: hasBrandValues(input.profile),
      ...(input.functional ? { functional: true } : {}),
    },
    actionPolicy: {
      allowedKinds: ['navigate', 'select_tab', 'expand', 'open_dialog', 'close_dialog', 'next', 'back'],
      deniedNamePatterns: DEFAULT_DENIED_NAME_PATTERNS,
      allowFormSubmission: false,
      followExternalLinks: false,
    },
    redaction: DEFAULT_REDACTION,
    textRules: { placeholderPatterns: DEFAULT_PLACEHOLDER_PATTERNS, terminology: input.terminology ?? [], exclusions: input.textExclusions ?? [] },
    mediaThresholds: DEFAULT_MEDIA_THRESHOLDS,
    layout: { ...DEFAULT_LAYOUT_SETTINGS, perf: { ...DEFAULT_LAYOUT_SETTINGS.perf, ...input.perf }, testNonResponsive: input.testNonResponsive ?? false },
    configVersion: 1,
    fingerprintScheme: FINGERPRINT_SCHEME,
    ...(input.qaProfile ? { qaProfile: input.qaProfile } : {}),
    ...(input.autoAnswer ? { autoAnswer: true } : {}),
    ...(input.traces ? { traces: input.traces } : {}),
    ...(input.profile ? { profileId: input.profile.id, profile: input.profile } : {}),
  };
}

export function hasBrandValues(profile: ProfileSnapshot | undefined): boolean {
  const b = profile?.brand;
  return Boolean(b && (b.approvedFonts.length || b.approvedColors.length || b.minTextSizePx));
}
