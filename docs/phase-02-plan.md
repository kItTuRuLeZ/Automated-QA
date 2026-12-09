# Phase 02 plan: Storyline discovery and walk

Proposed for the owner's approval. Nothing here is built yet. Roadmap: `docs/roadmap/03_PHASED_IMPLEMENTATION_PLAN.md`, Phase 02.

## Where it stands

- **Uploaded Storyline packages:** scenes, slides and layers are listed from `html5/data/js/data.js` (`packages/core/src/package/authoring.ts`), so the course's total is known.
- **Storyline courses scanned from a link:** the slide list is read only for the spelling check. The walk has no total, so coverage says "course total unknown".
- **The walk** (`apps/worker/src/engines/traversal.ts`) moves with Next only. It waits for narration, opens hotspots one at a time when Next stays locked, and answers questions when automatic answers are on.
- **Best real result:** slide 19 of 52 on the Cyber Resilience Act course (October). Today's result is unknown.
- **Missing:** how each slide was reached (by Next, or by a jump through the menu) is not recorded; layers are listed but never counted as visited; nothing tests hotspots or layers as checks; the only Storyline fixture is a single page with two slides of data.

## What I would build

1. **A realistic test course.** A local Storyline-like course with a known list: two scenes, about ten slides, layers, hotspots that unlock Next one at a time, Next locked until narration ends, a branch, a question gate, a menu, and one slide that cannot be reached. It copies the markup patterns of Storyline's player and holds no Articulate code or assets. Every later step is tested on it.
2. **The same list for link scans.** Read scenes, slides and layers from `data.js` behind the link, with the scope check from Phase 01, so link scans know the course's total like package scans do.
3. **Natural and assisted visits kept apart.** Each slide records how it was first reached: Next or a branch (natural), or the menu or a reviewer's rule (assisted). Coverage reports both, and an assisted visit never counts as natural.
4. **Layers and hotspots.** A layer that opened counts as visited. A new check opens each hotspot and confirms its layer appears and closes again. What cannot be judged says so and never passes.
5. **Branches and replay.** Each branch is walked from a fresh start of the course, so one branch cannot hide another. Loops are detected and reported.
6. **Why the walk stopped.** Every slide not reached keeps a plain reason (Next stayed locked, time limit, a question it could not answer), shown in the report.

## Proof (the gate)

- The test course: every scene, slide and layer is listed, and each is either reached, with how it was reached, or not reached, with the reason.
- No report says "complete" or "Looks good" for a walk that missed slides.
- **The Cyber Resilience Act course.** Rescan it before and after the changes to compare with the October result of 19 of 52. It is in `supporting-files`, and each scan takes about 15 to 20 minutes. **This needs your OK.** Without it, the real-course part of the gate is recorded as not done.

## Not in this phase

Rise blocks (Phase 03), checks inside course frames, prerequisites and reset rules (Phase 04), and the other open issues from `docs/phase-01-baseline.md` (4 to 10) unless you want them earlier.

## Risks

- A test course I build shares my assumptions. The real-course rescan is what catches that.
- Storyline versions differ. Only the version of the one real course can be checked.
