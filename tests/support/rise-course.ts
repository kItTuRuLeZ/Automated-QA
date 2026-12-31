/**
 * A Rise-shaped test course, built from the markup of a real Rise 360 export (the CoBank course, December 2026): the
 * course data in scormcontent/runtime-data.js, lessons as hash routes (#/lessons/<id>), blocks marked with
 * data-block-id and Rise's own class names, and a Continue button at the end of each lesson that opens the next one.
 * It holds no Articulate code or assets.
 *
 *   Cover: START COURSE
 *   L1 Working blocks    text, tabs, accordion, flashcard, image zoom, knowledge check that requires a correct answer
 *                        (the blocks after it appear only once it is answered correctly), a labeled graphic the scan
 *                        does not test, and a block of a kind the scan does not know
 *   L2 Broken blocks     the same tabs, accordion, flashcard and image zoom, each broken in one way
 *   L3 Wrap-up           text only
 */
export interface RiseCourseOptions {
  /** Leave the broken lesson out. */
  goodOnly?: boolean;
}

const html = (t: string) => `<div><p><span>${t}</span></p></div>`;

export function riseCourseData(opts: RiseCourseOptions = {}) {
  const lessons = [
    {
      id: 'L1',
      type: 'blocks',
      title: 'Working blocks',
      items: [
        { id: 'b-text', type: 'text', family: 'text', variant: 'paragraph' },
        { id: 'b-tabs', type: 'interactive', family: 'interactive', variant: 'tabs' },
        { id: 'b-acc', type: 'interactive', family: 'interactive', variant: 'accordion' },
        { id: 'b-flash', type: 'interactive', family: 'flashcard', variant: 'flashcard' },
        { id: 'b-img', type: 'image', family: 'image', variant: 'hero' },
        {
          id: 'b-kc',
          type: 'knowledgeCheck',
          family: 'knowledgeCheck',
          variant: 'multiple choice',
          settings: { requireCorrectAnswer: true },
          items: [{ type: 'MULTIPLE_CHOICE', answers: [{ title: html('Internal Audit'), correct: false }, { title: html('The Business'), correct: true }] }],
        },
        { id: 'b-after', type: 'text', family: 'text', variant: 'paragraph' },
        { id: 'b-lg', type: 'interactive', family: 'interactive', variant: 'labeled graphic' },
        { id: 'b-new', type: 'interactive', family: 'interactive', variant: 'hologram' },
        { id: 'b-cont1', type: 'divider', family: 'continue', variant: 'continue' },
      ],
    },
    ...(opts.goodOnly
      ? []
      : [
          {
            id: 'L2',
            type: 'blocks',
            title: 'Broken blocks',
            items: [
              { id: 'x-tabs', type: 'interactive', family: 'interactive', variant: 'tabs' },
              { id: 'x-acc', type: 'interactive', family: 'interactive', variant: 'accordion' },
              { id: 'x-flash', type: 'interactive', family: 'flashcard', variant: 'flashcard' },
              { id: 'x-img', type: 'image', family: 'image', variant: 'hero' },
              { id: 'x-cont', type: 'divider', family: 'continue', variant: 'continue' },
            ],
          },
        ]),
    { id: 'L3', type: 'blocks', title: 'Wrap-up', items: [{ id: 'w-text', type: 'text', family: 'text', variant: 'paragraph' }] },
  ];
  return { course: { title: 'Rise test course', lessons, exportSettings: { reporting: 'passed-incomplete', completeWith: 'percentage', completionPercentage: 100 } } };
}

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

// One block per function, in the markup of the real export. `broken` breaks it the way it is described.
const block = (id: string, cls: string, inner: string) => `<div data-block-id="${id}"><div class="${cls} block-wrapper">${inner}</div></div>`;
const text = (id: string, t: string) => block(id, 'block-text', `<div class="block-text__row"><p>${t}</p></div>`);
const tabs = (id: string, broken = false) =>
  block(
    id,
    'blocks-tabs',
    `<div role="tablist" class="blocks-tabs__tab-list">${['Plan', 'Act'].map((t, n) => `<button role="tab" class="blocks-tabs__header-item" aria-selected="${n === 0}" aria-controls="${id}-p${n}" id="${id}-t${n}">${t}</button>`).join('')}</div>` +
      ['Plan the work.', 'Do the work.'].map((t, n) => `<div role="tabpanel" id="${id}-p${n}" ${n ? 'hidden' : ''}><p>${t}</p></div>`).join('') +
      (broken ? '' : `<script>(function(){var b=document.querySelector('[data-block-id="${id}"]');b.querySelectorAll('[role=tab]').forEach(function(t){t.addEventListener('click',function(){b.querySelectorAll('[role=tab]').forEach(function(x){x.setAttribute('aria-selected',String(x===t));document.getElementById(x.getAttribute('aria-controls')).hidden=x!==t;});});});})();</script>`),
  );
const accordion = (id: string, broken = false) =>
  block(
    id,
    'blocks-accordion',
    `<div class="blocks-accordion__item"><button class="blocks-accordion__header" aria-expanded="false" aria-controls="${id}-c" id="${id}-h">Details</button><div id="${id}-c" class="blocks-accordion__content" hidden><p>More about this.</p></div></div>` +
      `<script>(function(){var h=document.getElementById('${id}-h'),c=document.getElementById('${id}-c');h.addEventListener('click',function(){var on=h.getAttribute('aria-expanded')!=='true';h.setAttribute('aria-expanded',String(on));${broken ? '' : 'c.hidden=!on;'}});})();</script>`,
  );
const flashcard = (id: string, broken = false) =>
  block(
    id,
    'block-flashcards',
    `<ol role="list" class="block-flashcards__wrapper"><li role="listitem" class="flashcard flashcard--small">` +
      `<div role="group" class="flashcard-side flashcard-side--front" aria-label="Front of card"><button class="flashcard-side-flip__btn" id="${id}-front-flip-btn" type="button" aria-label="Click to flip Term"></button><p>Term</p></div>` +
      `<div role="group" class="flashcard-side flashcard-side--back" aria-label="Back of card" inert hidden><button class="flashcard-side-flip__btn" id="${id}-back-flip-btn" type="button" aria-label="Click to flip back"></button><p>${broken ? '' : 'Meaning of the term'}</p></div></li></ol>` +
      `<script>(function(){var c=document.querySelector('[data-block-id="${id}"] .flashcard'),s=c.querySelectorAll('.flashcard-side'),f=s[0],b=s[1];function flip(on){c.classList.toggle('flashcard--flipped',on);f.inert=on;f.hidden=on;b.inert=!on;b.hidden=!on;}f.querySelector('button').addEventListener('click',function(){flip(true);});b.querySelector('button').addEventListener('click',function(){flip(false);});})();</script>`,
  );
// The zoom button sits under the picture for the pointer, as in the real export.
const image = (id: string, broken = false) =>
  block(
    id,
    'block-image block-image--hero',
    `<figure role="figure" class="block-image__figure" style="position:relative"><button aria-label="Zoom image" data-rmiz-btn-zoom type="button" style="position:absolute;inset:0"></button><div data-rmiz-content="found" style="position:relative"><img alt="A chart" src="${PNG}" width="400" height="200"></div></figure>` +
      `<script>(function(){var z=document.querySelector('[data-block-id="${id}"] [data-rmiz-btn-zoom]');z.addEventListener('click',function(){var d=document.createElement('dialog');d.setAttribute('data-rmiz-modal','');d.setAttribute('aria-modal','true');d.innerHTML='<div data-rmiz-modal-content><img data-rmiz-modal-img alt="" src="${broken ? 'assets/missing-picture.png' : PNG}"><button aria-label="Unzoom image" data-rmiz-btn-unzoom type="button">x</button></div>';document.body.appendChild(d);d.showModal();d.querySelector('[data-rmiz-btn-unzoom]').addEventListener('click',function(){d.close();d.remove();});});})();</script>`,
  );
// "Requires a correct answer to continue": the blocks after it take no space until it is answered correctly.
// (Its script runs once the whole lesson is in the page, so the blocks it hides already exist.)
const knowledgeCheck = (id: string, hides: string[]) =>
  `<div data-block-family="knowledgeCheck" data-block-id="${id}"><div class="block-knowledge block-wrapper"><div data-testid="quiz-card"><p>Who owns internal controls?</p><div role="radiogroup">` +
  ['Internal Audit', 'The Business'].map((o) => `<div data-testid="quiz-card-option"><label><input type="radio" class="quiz-multiple-choice-option__input" name="${id}"><div data-testid="quiz-mc-option-text"><p>${o}</p></div></label></div>`).join('') +
  `</div><button data-testid="quiz-submit-button" type="button">SUBMIT</button><div class="fb"></div></div></div></div>` +
  `<script>(function(){var b=document.querySelector('[data-block-id="${id}"]');var hide=${JSON.stringify(hides)};hide.forEach(function(h){document.querySelector('[data-block-id="'+h+'"]').style.display='none';});b.querySelector('[data-testid="quiz-submit-button"]').addEventListener('click',function(e){var p=b.querySelector('input:checked');var ok=p&&p.closest('label').textContent.trim()==='The Business';b.querySelector('.fb').textContent=ok?'Correct':'Incorrect';if(ok){e.currentTarget.hidden=true;hide.forEach(function(h){document.querySelector('[data-block-id="'+h+'"]').style.display='';});}});})();</script>`;
const labeledGraphic = (id: string) =>
  block(id, 'block-labeled-graphic', `<div class="labeled-graphic-canvas" style="position:relative"><img alt="Map" src="${PNG}" width="300" height="150"><button type="button" class="labeled-graphic-marker" style="position:absolute;left:20px;top:20px" aria-label="Marker 1">1</button></div>`);
const unknownBlock = (id: string) => block(id, 'block-hologram', `<p>A block of a kind the scan does not know.</p>`);
const cont = (id: string, next?: { id: string; title: string }) =>
  block(id, 'block-continue', next ? `<button class="continue-btn" data-continue-btn type="button" data-next="${next.id}">${next.title}</button>` : '');

function lessonBody(id: string, opts: RiseCourseOptions): string {
  const nextOf: Record<string, { id: string; title: string }> = opts.goodOnly ? { L1: { id: 'L3', title: 'Wrap-up' } } : { L1: { id: 'L2', title: 'Broken blocks' }, L2: { id: 'L3', title: 'Wrap-up' } };
  if (id === 'L1')
    return [
      text('b-text', 'Welcome to the working blocks.'),
      tabs('b-tabs'),
      accordion('b-acc'),
      flashcard('b-flash'),
      image('b-img'),
      knowledgeCheck('b-kc', ['b-after', 'b-lg', 'b-new', 'b-cont1']),
      text('b-after', 'Shown once the question is answered correctly.'),
      labeledGraphic('b-lg'),
      unknownBlock('b-new'),
      cont('b-cont1', nextOf.L1),
    ].join('');
  if (id === 'L2') return [tabs('x-tabs', true), accordion('x-acc', true), flashcard('x-flash', true), image('x-img', true), cont('x-cont', nextOf.L2)].join('');
  return text('w-text', 'You have finished the course.');
}

export function riseCourseFiles(opts: RiseCourseOptions = {}): Record<string, string> {
  const data = riseCourseData(opts);
  const lessons = data.course.lessons;
  const bodies = Object.fromEntries(lessons.map((l) => [l.id, lessonBody(l.id, opts)]));
  const app = `
(function () {
  var bodies = ${JSON.stringify(bodies)};
  var titles = ${JSON.stringify(Object.fromEntries(lessons.map((l) => [l.id, l.title])))};
  var root = document.getElementById('app');
  function run(scope) { scope.querySelectorAll('script').forEach(function (s) { var n = document.createElement('script'); n.textContent = s.textContent; s.replaceWith(n); }); }
  function show() {
    var m = location.hash.match(/^#\\/lessons\\/([^/]+)/);
    if (!m) {
      root.innerHTML = '<div class="overview"><h1>Rise test course</h1><a class="overview__button-enrolled" href="#/lessons/L1">START COURSE</a><nav><ul>' +
        Object.keys(titles).map(function (id) { return '<li><a href="#/lessons/' + id + '">' + titles[id] + '</a></li>'; }).join('') + '</ul></nav></div>';
      return;
    }
    var id = m[1];
    root.innerHTML = '<main class="lesson-main"><h1 class="lesson-header__title">' + titles[id] + '</h1><section class="blocks-lesson" data-lesson-id="' + id + '">' + bodies[id] + '</section></main>';
    run(root);
    root.querySelectorAll('[data-continue-btn]').forEach(function (b) { b.addEventListener('click', function () { location.hash = '#/lessons/' + b.getAttribute('data-next'); }); });
  }
  addEventListener('hashchange', show);
  show();
})();`;
  return {
    'imsmanifest.xml': `<?xml version="1.0" encoding="UTF-8"?><manifest identifier="rise-test" version="1.0" xmlns="http://www.imsproject.org/xsd/imscp_rootv1p1p2" xmlns:adlcp="http://www.adlnet.org/xsd/adlcp_rootv1p2"><metadata><schema>ADL SCORM</schema><schemaversion>1.2</schemaversion></metadata><organizations default="o1"><organization identifier="o1"><title>Rise test course</title><item identifier="i1" identifierref="r1"><title>Rise test course</title></item></organization></organizations><resources><resource identifier="r1" type="webcontent" adlcp:scormtype="sco" href="scormcontent/index.html"><file href="scormcontent/index.html"/></resource></resources></manifest>`,
    'scormcontent/index.html': `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Rise test course</title></head><body><div id="app"></div><script src="lib/rise/app.js"></script></body></html>`,
    'scormcontent/lib/rise/app.js': app,
    'scormcontent/runtime-data.js': `__jsonp("runtime-data.js","${Buffer.from(JSON.stringify(data)).toString('base64')}");`,
  };
}
