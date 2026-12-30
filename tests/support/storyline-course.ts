/**
 * A Storyline-like course for tests, built from code. It copies the structure the real player exports, as seen in a
 * real course: html5/data/js/data.js with scenes, slides and a slide map (linksTo), one file per slide holding its layers
 * (layers there carry no isBaseLayer flag, as in recent Storyline versions), a player menu whose items are named by
 * data-ref "_player.<scene>.<slide>" with cs-selected on the current one, and transparent acc-shadow-el buttons over the
 * slide graphics. It holds no Articulate code or assets.
 *
 * What the course contains, so a scan's result can be checked against it:
 *   Scene A: s1 Launch -> s2 Welcome (Next appears after a short "narration") -> s3 Hotspots (three hotspots each open a
 *            layer; Next appears once all three were opened) -> s4 Question (Next unlocks only after the right answer)
 *            -> s5 Choose a path (two buttons branch to s6 or s7; a Next to s8 appears once both were seen)
 *   Scene B: s6 Path A -> s8 Summary; s7 Path B -> s8 Summary; s9 Bonus is listed but nothing links to it, so a learner
 *            reaches it only through the menu.
 */
import type { Files } from './packages.js';
import { manifest12 } from './packages.js';

export interface SlideDef {
  id: string;
  scene: 'sA' | 'sB';
  title: string;
  layers?: Array<{ id: string; label: string }>;
  linksTo: string[];
}

export const SLIDES: SlideDef[] = [
  { id: 's1', scene: 'sA', title: 'Launch', linksTo: ['s2'] },
  { id: 's2', scene: 'sA', title: 'Welcome', linksTo: ['s3', 's1'] },
  { id: 's3', scene: 'sA', title: 'Hotspots', linksTo: ['s4', 's2'], layers: [{ id: 'l31', label: 'Detail one' }, { id: 'l32', label: 'Detail two' }, { id: 'l33', label: 'Detail three' }] },
  { id: 's4', scene: 'sA', title: 'Question', linksTo: ['s5', 's3'], layers: [{ id: 'l41', label: 'Correct' }, { id: 'l42', label: 'Incorrect' }] },
  // Next also appears once both paths were seen, so it shows up while the scan is trying the branch buttons: the
  // branches must still be walked.
  { id: 's5', scene: 'sA', title: 'Choose a path', linksTo: ['s6', 's7', 's8', 's4'] },
  { id: 's6', scene: 'sB', title: 'Path A', linksTo: ['s8'] },
  { id: 's7', scene: 'sB', title: 'Path B', linksTo: ['s8'] },
  { id: 's8', scene: 'sB', title: 'Summary', linksTo: [] },
  { id: 's9', scene: 'sB', title: 'Bonus', linksTo: [] },
];

/** A JSON payload as Storyline writes it: a JavaScript single-quoted string literal passed to globalProvideData. */
const provide = (kind: string, value: unknown): string => `window.globalProvideData('${kind}', '${JSON.stringify(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}');`;

function dataJs(): string {
  const scene = (id: 'sA' | 'sB', n: number) => ({
    kind: 'scene',
    id,
    sceneNumber: n,
    startingSlide: `_player.${id}.${SLIDES.find((s) => s.scene === id)!.id}`,
    slides: SLIDES.filter((s) => s.scene === id).map((s, i) => ({
      kind: 'slide',
      id: s.id,
      title: s.title,
      html5url: `html5/data/js/${s.id}.js`,
      slideNumberInScene: i + 1,
      lmsId: `Slide${i + 1}`,
      // data.js lists only the base layer; the others are in the slide's own file.
      slideLayers: [{ kind: 'slidelayer', isBaseLayer: true }],
    })),
  });
  return provide('data', {
    version: 'test',
    scenes: [{ kind: 'scene', id: 'PromptScene', isMessageScene: true, slides: [{ kind: 'slide', id: 'ResumePromptSlide', title: 'Resume' }] }, scene('sA', 1), scene('sB', 2)],
    slideMap: {
      slideRefs: [
        { kind: 'slideref', id: 'PromptScene.ResumePromptSlide', type: 'slide' },
        ...SLIDES.map((s) => ({ kind: 'slideref', id: `${s.scene}.${s.id}`, type: 'slide', linksTo: s.linksTo.map((t) => ({ kind: 'link', id: `${SLIDES.find((x) => x.id === t)!.scene}.${t}`, type: 'slide' })) })),
      ],
    },
    slideCount: SLIDES.length,
  });
}

const slideJs = (s: SlideDef): string =>
  provide('slide', {
    title: s.title,
    id: s.id,
    slideLayers: [{ kind: 'slidelayer', isBaseLayer: true }, ...(s.layers ?? []).map((l) => ({ kind: 'slidelayer', id: l.id, presentAs: 'layer', modal: false }))],
  });

/** The player: draws one slide at a time, the menu, and the slide's own controls. Plain DOM, no framework. */
const PLAYER = `
(function () {
  var SLIDES = ${JSON.stringify(SLIDES)};
  var NARRATION_MS = 1500;
  var byId = {}; SLIDES.forEach(function (s) { byId[s.id] = s; });
  var stage = document.getElementById('slide');
  var menu = document.getElementById('outline-content');
  var current = null, opened = {}, answered = false, timer = null, layerEl = {};
  SLIDES.forEach(function (s) {
    var d = document.createElement('div');
    d.className = 'cs-listitem listitem';
    d.setAttribute('data-ref', '_player.' + s.scene + '.' + s.id);
    d.setAttribute('data-slide-title', s.title);
    d.setAttribute('role', 'treeitem');
    d.tabIndex = 0;
    d.textContent = s.title;
    d.addEventListener('click', function () { show(s.id); });
    menu.appendChild(d);
  });
  function button(id, label, onClick, hidden) {
    var b = document.createElement('button');
    b.className = 'acc-shadow-el acc-button';
    b.id = 'acc-' + id;
    b.type = 'button';
    b.setAttribute('data-represents', '_player.' + current.scene + '.' + current.id + '.' + id);
    b.innerHTML = '<span class="acc-text-wrapper"><p>' + label + '</p></span>';
    if (hidden) b.style.visibility = 'hidden';
    b.addEventListener('click', onClick);
    stage.appendChild(b);
    return b;
  }
  // Like the real player: every layer of the slide is drawn up front, in the order the slide file lists them, after the
  // base layer, and showing one swaps its "hidden" class for "shown". Layer elements carry no id of their own.
  function drawLayers() {
    var base = document.createElement('div');
    base.className = 'slide-layer base-layer shown';
    stage.appendChild(base);
    (current.layers || []).forEach(function (l) {
      var d = document.createElement('div');
      d.className = 'slide-layer hidden';
      d.setAttribute('role', 'dialog');
      d.setAttribute('aria-label', l.label);
      d.innerHTML = '<p>' + l.label + ' text.</p>';
      var close = document.createElement('button');
      close.className = 'acc-shadow-el acc-button';
      close.id = 'acc-close-' + l.id;
      close.innerHTML = '<span class="acc-text-wrapper"><p>Close</p></span>';
      close.addEventListener('click', function () { d.className = 'slide-layer hidden'; });
      d.appendChild(close);
      stage.appendChild(d);
      layerEl[l.id] = d;
    });
  }
  function layer(l) { layerEl[l.id].className = 'slide-layer shown'; }
  function next(to, hidden) { return button('next-' + current.id, 'Next.png', function () { show(to); }, hidden); }
  function show(id) {
    clearTimeout(timer);
    current = byId[id];
    opened = {}; answered = false;
    stage.innerHTML = '<h2 class="slide-title">' + current.title + '</h2><p>Text on ' + current.title + '.</p>';
    layerEl = {};
    drawLayers();
    [].forEach.call(menu.children, function (m) {
      var on = m.getAttribute('data-ref').split('.').pop() === id;
      m.classList.toggle('cs-selected', on);
      if (on) m.classList.add('cs-viewed');
    });
    if (id === 's1') button('launch', 'Launch', function () { show('s2'); });
    if (id === 's2') { var n = next('s3', true); timer = setTimeout(function () { n.style.visibility = 'visible'; }, NARRATION_MS); }
    if (id === 's3') {
      var n3 = next('s4', true);
      current.layers.forEach(function (l, i) {
        button('hot' + (i + 1), 'Hotspot ' + (i + 1), function () { opened[l.id] = true; layer(l); if (Object.keys(opened).length === current.layers.length) n3.style.visibility = 'visible'; });
      });
    }
    if (id === 's4') {
      var n4 = next('s5', true);
      ['Wrong answer', 'Right answer'].forEach(function (label, i) {
        var r = document.createElement('input');
        r.type = 'radio'; r.name = 'q'; r.id = 'choice' + i; r.className = 'acc-shadow-el';
        var lab = document.createElement('label'); lab.htmlFor = r.id; lab.textContent = label;
        stage.appendChild(r); stage.appendChild(lab);
      });
      button('submit', 'Submit answer', function () {
        var right = document.getElementById('choice1').checked;
        layer(current.layers[right ? 0 : 1]);
        if (right) n4.style.visibility = 'visible';
      });
    }
    if (id === 's5') {
      button('patha', 'Path A', function () { show('s6'); });
      button('pathb', 'Path B', function () { show('s7'); });
      // Next shows once both paths have been seen (kept for the browser tab, as a player's resume data would be).
      next('s8', !(sessionStorage.getItem('seen-s6') && sessionStorage.getItem('seen-s7')));
    }
    if (id === 's6' || id === 's7') { sessionStorage.setItem('seen-' + id, '1'); next('s8'); }
  }
  show('s1');
})();
`;

const STORY_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Storyline test course</title>
<script>window.globalProvideData = function () {};</script>
<script src="html5/lib/scripts/bootstrapper.min.js"></script>
<style>
  body { margin: 0; font-family: sans-serif; display: flex; }
  #outline-content { width: 220px; }
  #slide { position: relative; width: 900px; min-height: 400px; padding: 12px; background: #123; color: #fff; }
  .acc-shadow-el { display: block; margin: 6px 0; }
  .slide-layer { border: 1px solid #fff; padding: 6px; margin: 6px 0; }
  .slide-layer.hidden { display: none; }
  .slide-layer.base-layer { border: 0; padding: 0; margin: 0; }
</style></head>
<body>
  <nav id="outline-content" class="cs-outline" aria-label="Menu"></nav>
  <main class="slide-container"><div id="slide"></div></main>
  <script src="story_content/player.js"></script>
</body>
</html>`;

export function storylineCourseFiles(): Files {
  const files: Files = {
    'imsmanifest.xml': manifest12({ launch: 'story.html' }),
    'story.html': STORY_HTML,
    'story_content/player.js': PLAYER,
    'story_content/user.js': '// user JavaScript\n',
    'html5/lib/scripts/bootstrapper.min.js': '// player loader\n',
    'html5/data/js/data.js': dataJs(),
  };
  for (const s of SLIDES) files[`html5/data/js/${s.id}.js`] = slideJs(s);
  return files;
}
