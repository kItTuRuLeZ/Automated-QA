# Phase 03 plan: Rise and HTML adapters

Proposed for the owner's approval. Nothing here is built yet. Roadmap: `docs/roadmap/03_PHASED_IMPLEMENTATION_PLAN.md`, Phase 03. Gate: a good and a broken test page for each block the tool says it supports, and controls it does not know are reported, never passed.

## Where it stands

- **Rise lessons:** the walk scrolls each lesson, presses Continue, and records which blocks appeared on screen (`apps/worker/src/adapters/rise.ts`). The uploaded package lists every lesson and block with its type (`packages/core/src/package/authoring.ts`).
- **Blocks with a test of their own:** tabs, accordion, flashcards, the process/carousel block, video and audio, the navigation menu, and knowledge checks (multiple choice, multiple response, fill-in) with automatic answers (`rise-answers.ts`, `engines/functional.ts`, `engines/assessment.ts`).
- **Good and broken test pages today:** `fixtures/recipes-good` and `fixtures/recipes-broken` cover flashcards, a carousel, a late menu and a hidden quiz retry. Tabs, accordions and dialogs have generic HTML fixtures, not Rise-shaped ones.
- **No test of their own:** labeled graphic, timeline, sorting activity, scenario, button and button stack, matching knowledge check, gallery, and embedded content (code and embed blocks, a Storyline block inside Rise). These are seen but not tested, and nothing says so per block.
- **Frames, pop-ups, lazy loading:** the course frame inside a wrapper is found (`content-root.ts`); a launch pop-up is followed in the same window (`popup-launch.ts`); a frame nested inside a lesson (an embed) is listed as "not yet explored" and not checked. Lazy-loaded images have one fixture (`fixtures/lazy-image`).
- **Real exports at hand:** the CoBank Rise course (Leadership Expectations, last scanned 17 Nov: 12 of 14 lessons) and a one-lesson sample in `supporting-files`.

## What I would build

1. **A Rise-shaped test course.** A local course with the structure of a Rise export: several lessons, and one good and one broken copy of each block below. It copies the markup patterns only and holds no Articulate code or assets. Every later step is tested on it.
2. **One honest list of supported blocks.** Each Rise block type is marked tested, seen only, or not supported, in one place. The report shows, per block on the course, which of the three it was. A block type the tool does not know is reported as such.
3. **Tests for the missing blocks.** In this order, by how often they appear in real courses: labeled graphic (each marker opens its text), button and button stack (each button does something), timeline, matching knowledge check, sorting activity, scenario. Each gets a good and a broken test page.
4. **Content nested in a lesson.** A frame inside a lesson (code or embed block, a Storyline block) is opened and its controls are found with the same rules as the course, inside the scan's allowed addresses. What it cannot reach says why.
5. **Late content.** Blocks and images that load only when scrolled into view are waited for, and a block that never loads is reported, not skipped.
6. **Pop-ups inside the course.** A link that opens a pop-up (resources, glossary) is checked to open, and the walk stays on the course.

## Proof (the gate)

- The test course: each supported block passes on its good copy and fails on its broken copy, with a plain reason.
- A block type the tool does not know is reported as unknown on the test course, never counted as passed.
- The full test suite and the scorecard pass, with no good check wrongly failed.
- **The CoBank Rise course.** Rescan it before and after, to compare with 17 Nov (12 of 14 lessons, 88 of 89 checks passed). This needs your OK, since it is a real course; each scan takes about 15 minutes.

## Not in this phase

Prerequisites, reset rules, drag and drop, and quiz paths (Phase 04). The Storyline items left open in Phase 02 (the 45-minute limit, checking that a layer closes).

## Risks

- A test course I build shares my assumptions. The CoBank rescan is what catches that.
- Only two real Rise exports are at hand, so some blocks (sorting, scenario, timeline) are built from Rise's public markup alone. Their tests are marked as such until a real course with them is scanned.
