# Roadmap progress

One section per phase of `docs/roadmap/03_PHASED_IMPLEMENTATION_PLAN.md`. Work stops at the end of each phase for the owner's approval.

## Phase 01: audit and stabilization

- **Scope:** reduced, as agreed on 7 December 2026: audit and record, plus the redirect fix. No real course scans.
- **Evidence:** `docs/phase-01-baseline.md`.
- **Changed:** `apps/worker/src/engines/course-text.ts`, `docs/SECURITY_MODEL.md`; new `tests/course-text-redirects.integration.test.ts`, `docs/phase-01-baseline.md` and this file. The four plan files in `docs/roadmap/` are kept local, because the repository is public.
- **Gate:** met, pending the owner's approval. Type checks, tool UI tests and the scorecard pass. The main suite had one intermittent failure, explained in the baseline, that passed on every repeat.
- **Next:** owner's decision on the issues listed in the baseline, then Phase 02 (Storyline). Phases 07 to 12 are parked.

## Phase 02: Storyline discovery and walk

- **Plan:** `docs/phase-02-plan.md`, approved on 9 December 2026 together with a before and after scan of the Cyber Resilience Act course.
- **Real course (63 slides, 6 scenes, 580 layers):** October's best was 19 slides. Before this phase: 1. After: 27, all reached the way a learner would (Next, hotspots, answers), with no reviewer rules. The walk stopped at the 45-minute scan limit, and the slides it did not reach now say so.
- **Test course:** `tests/support/storyline-course.ts` copies the real export's structure (data.js, per-slide files with layers, player menu, transparent shadow buttons). The scan reaches 8 of 9 slides, takes both branches, and sees all 5 layers. The 9th slide is linked from no other slide; it is reported as reachable only from the menu.
- **Changed:**
  - Layers are read from each slide's own file.
  - The walk waits for a late Launch or Next on the first slide too, and a replay presses a late Next again.
  - Slide buttons that lead to a new slide are walked as branches, before the slide's own Next.
  - Shadow buttons are activated directly, not by a pointer click at their position.
  - Each unit records whether it was reached naturally or with a reviewer's rule (migration 11, `visited_via`).
  - Link scans read the same slide list from behind the link, inside the scan scope.
  - A layer seen showing counts as visited.
  - New check NAV-004 (a hotspot opens its layer).
  - Plain reasons for slides reached only from the menu, and for the time limit.
- **Review:** an independent review found five problems, all fixed in 18a4fb7 with tests.
- **Not done:**
  - NAV-004 does not check that the layer closes again; this is stated in the rule.
  - The real course's uploaded copy predates the layer change, so its layers show only after a new upload.
  - Several slides of the real course unlock Next only when a layer's timeline plays to the end; the walk waits for narration but cannot always tell.
- **Gate:** test course fully accounted for; real course improved from 1 to 27 of 63 (October: 19). Pending the owner's approval.

## Phase 03: Rise and HTML adapters

Done 1 January 2027, waiting for approval. Plan: `docs/phase-03-plan.md`.

- One list of supported Rise blocks (PKG-014): each block in the course is listed as a kind the scan has a test for, content only, no test (check by hand), or unknown (check by hand). Unknown blocks are never passed. Knowledge checks are listed as "judged only with an answer-key rule", because the walk only answers them to get past them.
- Image zoom test (IMG-01): the picture opens larger, loads, and closes.
- Knowledge checks that require a correct answer hide the blocks after them. Blocks are now counted after the walk answers, and a block never shown says why.
- The course's own frame is no longer reported as "frame not inspected". Other in-scope frames still are.
- Exit module is not clicked (it ends the course). Skip links are left to the accessibility checks.
- Rise-shaped test course (`tests/support/rise-course.ts`): working and broken tabs, accordion, flashcard and image zoom; a gated knowledge check; a labeled graphic and an unknown block. Each working block passes, each broken one fails.

CoBank Rise course, before and after (same code path, data-phase03):

| | Before (641e30c) | After |
|---|---|---|
| Lessons reached | 12 of 12 | 12 of 12 |
| Blocks seen | 75 of 80 | 78 of 80 |
| Tests passed / failed | 100 / 1 | 102 / 1 |
| Unrecognised controls | 29 | 15 |
| False "frame not inspected" | 21 | 0 |

The 2 unseen blocks are knowledge checks after a wrong first answer; both carry a reason. The 1 failure (MED-02) is unchanged from before.

Checks: full suite 578 passed, 0 failed; tool UI tests 3 passed; scorecard 0 of 172 good checks wrongly failed, 0 of 2 repeat scans differed. Independent review: 6 findings, all fixed.

Not done: tests for labeled graphic, timeline, matching, sorting and scenario blocks (no real export to build them from yet; they are listed for a check by hand). Pop-ups and late-loading content rely on the existing checks.
