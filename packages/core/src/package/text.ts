import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

/**
 * Static spelling and wording checks on the course's own text: PKG-012 and PKG-013 for uploaded packages, TXT-003 and
 * TXT-004 for courses scanned from a link. Text comes from Rise's course data (every lesson, reached or not, including
 * blocks built on Rise's newer canvas), from Storyline's slide data (every slide, reached or not), or from the pages
 * of a plain HTML course. Every result needs review: a dictionary does not know product names or trade terms.
 */
export type TextRuleId = 'PKG-012' | 'PKG-013' | 'TXT-003' | 'TXT-004';
export interface TextRuleIds {
  spelling: TextRuleId;
  wording: TextRuleId;
}
export const PACKAGE_TEXT_RULES: TextRuleIds = { spelling: 'PKG-012', wording: 'PKG-013' };
export const LINK_TEXT_RULES: TextRuleIds = { spelling: 'TXT-003', wording: 'TXT-004' };
export interface TextIssue {
  ruleId: TextRuleId;
  outcome: 'passed' | 'needs_review' | 'not_tested' | 'not_applicable';
  reason?: 'not_implemented' | 'state_unreachable';
  title?: string;
  detail: string;
  paths?: string[];
}
export interface TextItem {
  /** Where the text is: a lesson title or a file path. */
  where: string;
  text: string;
}

const MAX_SPELLING = 60;
/** Suggestions are slow to work out (they run during the upload), so only the first few words get them. */
const MAX_SUGGESTED = 15;
const TEXT_KEYS = new Set(['title', 'heading', 'paragraph', 'description', 'feedback', 'caption', 'text', 'content', 'label', 'question', 'front', 'back', 'subtitle', 'body', 'note']);

interface Speller {
  correct(word: string): boolean;
  suggest(word: string): string[];
}
let speller: Speller | undefined;
function getSpeller(): Speller {
  if (!speller) {
    const require = createRequire(import.meta.url);
    const nspell = require('nspell') as (d: { aff: Buffer; dic: Buffer }) => Speller;
    // The English (US) Hunspell dictionary, read from disk once. No network.
    const dir = path.dirname(require.resolve('dictionary-en'));
    speller = nspell({ aff: readFileSync(path.join(dir, 'index.aff')), dic: readFileSync(path.join(dir, 'index.dic')) });
  }
  return speller;
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/?(p|div|li|ul|ol|h[1-6]|td|th|tr|table|section|article|header|footer|blockquote)\b[^>]*>/gi, '\n')
    // Inline tags join their text as the browser shows it: "<s>l</s>understanding" reads as one word.
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&rsquo;/g, '’')
    .replace(/&lsquo;/g, '‘')
    .replace(/&ldquo;/g, '“')
    .replace(/&rdquo;/g, '”')
    .replace(/&#(\d+);/g, (all, n: string) => (Number(n) <= 0x10ffff ? String.fromCodePoint(Number(n)) : all))
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim();
}

/** The learner-facing text in decoded Rise course data, labelled by lesson. */
export function riseText(course: unknown): TextItem[] {
  const out: TextItem[] = [];
  const add = (where: string, raw: unknown) => {
    if (typeof raw !== 'string' || !/[A-Za-z]{2}/.test(raw)) return;
    const text = htmlToText(raw);
    if (text) out.push({ where, text });
  };
  const walk = (o: unknown, where: string, depth: number) => {
    if (depth > 30 || !o || typeof o !== 'object') return;
    if (Array.isArray(o)) {
      for (const v of o) walk(v, where, depth + 1);
      return;
    }
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      if (typeof v === 'string') {
        if (TEXT_KEYS.has(k)) add(where, v);
      } else walk(v, where, depth + 1);
    }
  };
  const c = (course ?? {}) as { title?: unknown; description?: unknown; lessons?: unknown[]; mondrian?: { items?: Record<string, unknown> } };
  add('Course cover', c.title);
  add('Course cover', c.description);
  const lessonOfBlockument = new Map<string, string>();
  for (const [i, lesson] of (Array.isArray(c.lessons) ? c.lessons : []).entries()) {
    const l = lesson as { title?: unknown; items?: unknown; type?: unknown };
    const where = `Lesson ${i + 1}: ${typeof l.title === 'string' ? htmlToText(l.title) : '(untitled)'}`;
    add(where, l.title);
    walk(l.items, where, 0);
    for (const b of Array.isArray(l.items) ? l.items : []) {
      const id = (b as { blockumentId?: unknown }).blockumentId;
      if (typeof id === 'string') lessonOfBlockument.set(id, where);
    }
  }
  // Blocks built on Rise's newer canvas keep their text outside the lesson list, in course.mondrian.items, as
  // rich-text documents (one per element and state) plus alt text. Without these most of a modern course is unread.
  for (const raw of Object.values(c.mondrian?.items ?? {})) {
    const it = raw as { blockumentId?: unknown; removed?: unknown; states?: Record<string, { text?: { json?: unknown }; altText?: unknown }> };
    if (!it || it.removed === true || typeof it.blockumentId !== 'string') continue;
    const where = lessonOfBlockument.get(it.blockumentId);
    if (!where) continue;
    for (const st of Object.values(it.states ?? {})) {
      const text = richText(st?.text?.json).trim();
      if (text) out.push({ where, text });
      if (typeof st?.altText === 'string' && st.altText.trim()) out.push({ where: `${where} (alt text)`, text: st.altText.trim() });
    }
  }
  return out;
}

/** Plain text of a rich-text (ProseMirror / TipTap) document: paragraphs and list items become lines. */
function richText(node: unknown, depth = 0): string {
  if (!node || typeof node !== 'object' || depth > 40) return '';
  const n = node as { type?: unknown; text?: unknown; content?: unknown };
  if (n.type === 'text') return typeof n.text === 'string' ? n.text : '';
  const inner = (Array.isArray(n.content) ? n.content : []).map((c) => richText(c, depth + 1)).join('');
  return n.type === 'paragraph' || n.type === 'heading' || n.type === 'listItem' ? `${inner}\n` : inner;
}

/** Decodes Storyline's `window.globalProvideData('name', '<JSON in a single-quoted string>')` files as data, without running them. */
export function decodeStorylineData(source: string): unknown {
  const start = source.indexOf('globalProvideData(');
  if (start < 0) return undefined;
  const comma = source.indexOf(',', start);
  let i = source.indexOf("'", comma) + 1;
  if (comma < 0 || i <= 0) return undefined;
  const BS = '\\';
  const map: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '0': '\0' };
  let out = '';
  for (; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === "'") break;
    if (ch === BS) {
      const nx = source[++i] ?? '';
      if (nx === 'u') {
        out += String.fromCharCode(parseInt(source.substr(i + 1, 4), 16));
        i += 4;
      } else if (nx === 'x') {
        out += String.fromCharCode(parseInt(source.substr(i + 1, 2), 16));
        i += 2;
      } else out += map[nx] ?? nx;
    } else out += ch;
  }
  try {
    return JSON.parse(out);
  } catch {
    return undefined;
  }
}

/** Storyline's own names for objects (Rectangle 3, Picture 2, Text Box 1…) and image file names: not text a learner reads. */
const GENERIC_STORYLINE_NAME = /^(rectangle|rounded rectangle|oval|picture|image|group|text ?box|shape|line|button|hotspot|rectangular hotspot|freeform|marker|slider|dial|scrolling panel|web object|video|audio|character|caption|triangle|arrow|star|title|content placeholder)\b[\s\d]*$|\.(png|jpe?g|gif|svg|mp4|mp3|wav)$/i;

/** The slides Storyline's data.js lists, in course order: id, title and the file holding each slide. */
export function storylineSlideList(data: unknown): Array<{ id: string; title: string; scene: string; file: string }> {
  const d = (data ?? {}) as { scenes?: Array<{ title?: string; lmstext?: string; slides?: Array<{ id?: string; title?: string; html5url?: string }> }> };
  const out: Array<{ id: string; title: string; scene: string; file: string }> = [];
  for (const sc of d.scenes ?? []) for (const s of sc.slides ?? []) if (s.id && s.html5url) out.push({ id: s.id, title: s.title || s.id, scene: sc.title || sc.lmstext || '', file: s.html5url });
  return out;
}

/** The text on one Storyline slide (every layer and state), plus alt text that is not a default object name. */
export function storylineSlideText(slide: unknown, where: string): TextItem[] {
  const seen = new Set<string>();
  const out: TextItem[] = [];
  const push = (w: string, raw: string) => {
    // %_player.x.$Var% and %Variable% are filled in at run time.
    const text = raw.replace(/%[^%\s]+%/g, ' ').replace(/[ \t ]+/g, ' ').trim();
    if (!/[A-Za-z]{2}/.test(text) || seen.has(`${w}|${text}`)) return;
    seen.add(`${w}|${text}`);
    out.push({ where: w, text });
  };
  const walk = (o: unknown, depth: number) => {
    if (!o || typeof o !== 'object' || depth > 60) return;
    if (Array.isArray(o)) {
      for (const v of o) walk(v, depth + 1);
      return;
    }
    const rec = o as Record<string, unknown> & { vartext?: { blocks?: Array<{ spans?: Array<{ text?: string }> }> } };
    if (rec.vartext && Array.isArray(rec.vartext.blocks)) push(where, rec.vartext.blocks.map((b) => (b.spans ?? []).map((s) => s.text ?? '').join('')).join('\n'));
    for (const key of ['accText', 'altText'] as const) {
      const v = rec[key];
      if (typeof v === 'string' && v.trim() && !GENERIC_STORYLINE_NAME.test(v.trim())) push(`${where} (alt text)`, v);
    }
    for (const [k, v] of Object.entries(rec)) if (k !== 'vartext' && v && typeof v === 'object') walk(v, depth + 1);
  };
  walk(slide, 0);
  return out;
}

/** Text of a whole Storyline course from its data.js and slide files (read by `readFile`, relative to the course root). */
export function storylineText(readFile: (rel: string) => string | undefined): { items: TextItem[]; slides: number; read: number; unread: string[] } {
  const dataSrc = readFile('html5/data/js/data.js');
  const slides = dataSrc ? storylineSlideList(decodeStorylineData(dataSrc)) : [];
  const items: TextItem[] = [];
  const unread: string[] = [];
  let read = 0;
  slides.forEach((s, i) => {
    const label = `Slide ${i + 1}: ${s.title}`;
    const src = readFile(s.file);
    const decoded = src ? decodeStorylineData(src) : undefined;
    if (!decoded) {
      unread.push(label);
      return;
    }
    read++;
    items.push(...storylineSlideText(decoded, label));
  });
  return { items, slides: slides.length, read, unread };
}

/**
 * Slides whose text could not be read are a gap, never a pass: one not-tested result per rule naming them, so the
 * course text case cannot show as passed while part of the course was not read.
 */
export function unreadSlideIssues(ids: TextRuleIds, unread: readonly string[], total: number): TextIssue[] {
  if (!unread.length) return [];
  const names = unread.slice(0, 5).join('; ') + (unread.length > 5 ? `; and ${unread.length - 5} more` : '');
  const detail = `The text of ${unread.length} of ${total} slides could not be read, so it was not checked: ${names}. Check those slides by hand.`;
  return [ids.spelling, ids.wording].map((ruleId) => ({ ruleId, outcome: 'not_tested' as const, reason: 'state_unreachable' as const, title: `${unread.length} slides not read`, detail }));
}

/** Visible text of a plain HTML page. */
export function pageText(rel: string, html: string): TextItem[] {
  const body = /<body[\s\S]*?>([\s\S]*)<\/body>/i.exec(html)?.[1] ?? html;
  const text = htmlToText(body);
  return text ? [{ where: rel, text }] : [];
}

/** The spoken text of a WebVTT or SRT caption file (cue numbers, timings and settings removed). */
export function captionText(rel: string, body: string): TextItem[] {
  const lines = body.split(/\r?\n/).filter((l) => l.trim() && !/^WEBVTT|^NOTE\b|^\d+$|-->/.test(l.trim()));
  const text = htmlToText(lines.join(' '));
  return text ? [{ where: `captions ${path.posix.basename(rel)}`, text }] : [];
}

const snippet =(text: string, at: number, len: number) => {
  const from = Math.max(0, at - 40);
  return `${from > 0 ? '…' : ''}${text.slice(from, at + len + 40).replace(/\s+/g, ' ')}${at + len + 40 < text.length ? '…' : ''}`;
};

/** Words the spelling check skips: anything with a capital (names, acronyms), digits, or fewer than three letters. */
const skipWord = (w: string) => w.length < 3 || /[A-Z0-9]/.test(w);

/**
 * British and Commonwealth spellings of words the US dictionary knows (organisation, colour, labelled, catalogue,
 * centre, analyse, learnt…). Courses written in UK or Australian English use them on purpose; reporting every one
 * buries the real typos. Each rewrite turns a UK form into its US form; the word passes if any rewrite is a word.
 */
// Kept narrow on purpose: a loose rewrite (any "ence" to "ense", any "our" to "or") would also turn real typos
// such as "sence" or "fourm" into words and hide them.
const UK_TO_US: ReadonlyArray<[RegExp, string]> = [
  [/is(e|es|ed|ing|ation|ations|er|ers|able)$/, 'iz$1'],
  [/ys(e|es|ed|ing|er|ers)$/, 'yz$1'],
  [/^(colo|favo|hono|labo|behavio|neighbo|humo|rumo|vapo|harbo|endeavo|savo|flavo|odo|vigo|valo|armo|parlo|splendo|tumo|clamo|rigo)ur/, '$1r'],
  [/ogue(s)?$/, 'og$1'],
  [/^(cen|met|lit|thea|fib|calib|spec|somb|lus|sab|mit)re(s|d)?$/, '$1ter$2'],
  [/^(defen|offen|licen|preten)ce(s)?$/, '$1se$2'],
  [/ll(ed|ing|er|ers)$/, 'l$1'],
  [/llment(s)?$/, 'lment$1'],
  [/^(learn|spell|spill|burn|dream|leap|spoil|smell|dwell)t$/, '$1ed'],
  [/^grey/, 'gray'],
  [/^jewellery$/, 'jewelry'],
  [/^programme(s|d)?$/, 'program$1'],
];
function isWord(spell: Speller, word: string): boolean {
  if (spell.correct(word)) return true;
  const lower = word.toLowerCase();
  return UK_TO_US.some(([re, to]) => re.test(lower) && spell.correct(lower.replace(re, to)));
}

export function checkText(items: readonly TextItem[], source: string, ids: TextRuleIds = PACKAGE_TEXT_RULES): TextIssue[] {
  const issues: TextIssue[] = [];
  const spell = getSpeller();

  // Spelling (PKG-012 / TXT-003).
  const unknown = new Map<string, { count: number; where: string; context: string }>();
  for (const it of items) {
    for (const m of it.text.matchAll(/[A-Za-z][A-Za-z'’]*[A-Za-z]/g)) {
      const word = m[0].replace(/['’]s$/i, '').replace(/’/g, "'");
      if (skipWord(word)) continue;
      if (isWord(spell, word)) continue;
      const cur = unknown.get(word);
      if (cur) cur.count++;
      else unknown.set(word, { count: 1, where: it.where, context: snippet(it.text, m.index!, m[0].length) });
    }
  }
  const words = [...unknown.entries()].sort((a, b) => a[1].count - b[1].count || a[0].localeCompare(b[0]));
  for (const [i, [word, u]] of words.slice(0, MAX_SPELLING).entries()) {
    const suggestions = i < MAX_SUGGESTED && word.length <= 15 ? spell.suggest(word).slice(0, 3) : [];
    issues.push({
      ruleId: ids.spelling,
      outcome: 'needs_review',
      title: `Possible misspelling: "${word}" (${u.where})`,
      detail: `"${word}" is not in the English dictionary${suggestions.length ? `. Did you mean ${suggestions.map((s) => `"${s}"`).join(', ')}?` : ', and no close word was found; it may be a trade term.'} Found ${u.count} time(s), first in ${u.where}: "${u.context}". If it is right, mark it "Not a real issue".`,
    });
  }
  if (words.length > MAX_SPELLING) issues.push({ ruleId: ids.spelling, outcome: 'needs_review', title: `${words.length - MAX_SPELLING} more words not in the dictionary`, detail: `Only the ${MAX_SPELLING} rarest are listed.` });
  if (!words.length) issues.push({ ruleId: ids.spelling, outcome: 'passed', detail: `Every lower-case word in ${items.length} text item(s) from ${source} is in the English (US) dictionary. Words with capitals (names, acronyms) are not checked.` });

  // Wording (PKG-013 / TXT-004): missing space after a full stop, a term written two ways, mixed quote styles.
  const wording: TextIssue[] = [];
  for (const it of items) {
    for (const m of it.text.matchAll(/([a-z]{2,})([.!?])([A-Z][a-z]+)/g)) {
      const before = it.text.slice(Math.max(0, m.index! - 30), m.index!);
      if (/[@/]|www\.|https?:\S*$/i.test(before) || /^(com|org|net|gov|edu|html?|js|pdf)/i.test(m[3]!)) continue;
      wording.push({ ruleId: ids.wording, outcome: 'needs_review', title: `Missing space after "${m[2]}" (${it.where})`, detail: `"${m[1]}${m[2]}${m[3]}" in ${it.where}: "${snippet(it.text, m.index!, m[0].length)}".` });
    }
  }
  const forms = new Map<string, Map<string, { n: number; shown: string }>>();
  for (const it of items) {
    for (const m of it.text.matchAll(/[A-Za-z]+(?:-[A-Za-z]+)*/g)) {
      const w = m[0];
      if (w.length < 4) continue;
      const key = w.toLowerCase().replace(/-/g, '');
      // A capital only at the start (sentence start), or all capitals (a button label), is the same form as the lower-case word.
      const form = w === w.toUpperCase() ? w.toLowerCase() : w.charAt(0).toLowerCase() + w.slice(1);
      const f = forms.get(key) ?? new Map<string, { n: number; shown: string }>();
      const cur = f.get(form) ?? { n: 0, shown: w };
      cur.n++;
      f.set(form, cur);
      forms.set(key, f);
    }
  }
  for (const f of forms.values()) {
    if (f.size < 2) continue;
    const list = [...f.values()].sort((a, b) => b.n - a.n);
    const shown = list.map((x) => `"${x.shown}" (${x.n}×)`).join(' vs ');
    wording.push({ ruleId: ids.wording, outcome: 'needs_review', title: `Same term written ${list.length} ways: ${shown}`, detail: `The term appears as ${shown}. Pick one spelling and use it throughout.` });
  }
  const curly = items.filter((i) => /[‘’“”]/.test(i.text));
  const straight = items.filter((i) => /[A-Za-z]'[A-Za-z]|"[A-Za-z]/.test(i.text));
  if (curly.length && straight.length) {
    wording.push({ ruleId: ids.wording, outcome: 'needs_review', title: 'Straight and curly quotes are mixed', detail: `${curly.length} text item(s) use curly quotes or apostrophes and ${straight.length} use straight ones, for example ${straight[0]!.where}: "${straight[0]!.text.slice(0, 80)}". Pick one style.` });
  }
  if (wording.length) issues.push(...wording.slice(0, 60));
  else issues.push({ ruleId: ids.wording, outcome: 'passed', detail: `No missing spaces after full stops, no term written two ways, and one quote style, in ${items.length} text item(s) from ${source}.` });
  return issues;
}

export type PackageTextIssue = TextIssue & { ruleId: 'PKG-012' | 'PKG-013' };
export function checkPackageText(root: string, files: ReadonlyArray<{ rel: string; bytes: number }>, tool?: { tool: string; product: string; courseData?: unknown }): PackageTextIssue[] {
  let items: TextItem[] = [];
  let source = '';
  let gaps: TextIssue[] = [];
  if (tool?.tool === 'storyline') {
    // data.js may sit below a wrapper folder; slide paths in it are relative to the folder that holds html5/.
    const dataRel = files.find((f) => /(^|\/)html5\/data\/js\/data\.js$/i.test(f.rel))?.rel;
    const base = dataRel ? dataRel.slice(0, dataRel.length - 'html5/data/js/data.js'.length) : '';
    const sl = dataRel
      ? storylineText((rel) => {
          try {
            const full = path.resolve(root, base + rel);
            return full.startsWith(path.resolve(root) + path.sep) ? readFileSync(full, 'utf8') : undefined;
          } catch {
            return undefined;
          }
        })
      : { items: [], slides: 0, read: 0, unread: [] as string[] };
    if (!sl.read) {
      const note = dataRel
        ? `Storyline's slide data (${dataRel}) could not be read, so the slide text was not checked. Check spelling in Storyline itself.`
        : 'No Storyline slide data (html5/data/js/data.js) was found, so the slide text was not checked. Check spelling in Storyline itself.';
      return [{ ruleId: 'PKG-012', outcome: 'not_tested', reason: 'state_unreachable', detail: note }, { ruleId: 'PKG-013', outcome: 'not_tested', reason: 'state_unreachable', detail: note }];
    }
    items = sl.items;
    source = `Storyline's slide data (${sl.read} of ${sl.slides} slides)`;
    gaps = unreadSlideIssues(PACKAGE_TEXT_RULES, sl.unread, sl.slides);
  } else if (tool?.courseData !== undefined) {
    items = riseText(tool.courseData);
    source = `${tool.product}'s course data`;
  } else {
    for (const f of files.filter((x) => /\.html?$/i.test(x.rel) && x.bytes < 2 * 1024 * 1024).slice(0, 200)) {
      try {
        items.push(...pageText(f.rel, readFileSync(path.join(root, f.rel), 'utf8')));
      } catch {
        /* unreadable page: skipped */
      }
    }
    source = 'the HTML pages';
  }
  // Caption files are text the learner reads too.
  for (const f of files.filter((x) => /\.(vtt|srt)$/i.test(x.rel) && x.bytes < 2 * 1024 * 1024).slice(0, 50)) {
    try {
      items.push(...captionText(f.rel, readFileSync(path.join(root, f.rel), 'utf8')));
    } catch {
      /* unreadable caption file: skipped */
    }
  }
  if (!items.length) {
    const note = `No course text was found in ${source || 'the package'}, so there was nothing to spell-check.`;
    return [{ ruleId: 'PKG-012', outcome: 'not_applicable', detail: note }, { ruleId: 'PKG-013', outcome: 'not_applicable', detail: note }];
  }
  // PACKAGE_TEXT_RULES only gives PKG-012 and PKG-013.
  return [...checkText(items, source, PACKAGE_TEXT_RULES), ...gaps] as PackageTextIssue[];
}
