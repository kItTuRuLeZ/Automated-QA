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

## Phase 04: functional assertion engine

Done 1 January 2027.

What the engine now does with a behavior rule:

- Runs the rule's prerequisites ("do these first") before each try. If one cannot be done, the check is blocked, not failed.
- Follows the rule's reset policy between tries: a fresh browser, a reload in the same browser, or no reset. When a try could start from what the last try left behind, a failure is reported as blocked, never as a defect.
- Finds rule items inside frames as well as on the page.
- Waits as long as the rule says (200 ms to 30 s), and leaves a check unfinished rather than cut a wait short at the scan's time limit.
- New checks: LOG-06 (leaving and coming back), LOG-07 (once or every time), LOG-08 (start-over control), LOG-09 and MED-01 (media must finish first), DND-01 to DND-03 (right target, wrong target, dropped outside).
- Wrong-target, outside and media-held-back checks first require the working path to complete the rule. If it does not, they are blocked.
- A rule nobody has reviewed or approved never gives a pass or a fail: the result is "needs review".

Proof: `tests/rule-engine.integration.test.ts` (24 tests) on the `logic-engine`, `logic-frame`, `logic-drag` and `logic-media-gate` test courses, each with working and broken copies.

Gate: full suite 602 tests (601 passed, 1 skipped), 3 tool UI tests, scorecard 0 of 172 valid checks wrongly failed and 0 of 2 repeat scans differed.

Not done, and why:

- QUIZ-03 (results match the answers) and QUIZ-04 (retake resets) were planned but not built. The rule model has only a per-question answer spec, with no quiz-level answer set to compare the results screen against. This needs a quiz model first.
- LOG-06 under the SCORM test harness is blocked, because the harness does not hand saved LMS progress back. It needs a real LMS check.
- The frame for a rule is chosen before prerequisites run; a rule whose items only appear in a frame after its prerequisites may not be found.
- A drag dropped "outside" inside a frame uses the page corner, which may still be inside the frame.

## Phase 05: evidence, retest and a simpler front end

Done 2 January 2027 (awaiting approval).

Evidence:

- Every failed or errored result has a screenshot taken after the last action, or a note saying why there is none. The store enforces this for every writer (`withEvidenceNote` in `packages/core/src/db/qa-store.ts`).
- A behavior rule records each try (scenario) with its own steps, status and screenshot (`TestExecution.attempts`). Tries are kept when the scan runs out of time.
- Static checks that failed say which recorded check failed and why.

Retest:

- `POST /api/runs/:id/rerun` reruns one test (`executionId`), every test on one screen (`unitId`), or only the browser tests a scan left unfinished (`unfinished: true`, also for a stopped scan). Buttons on the screen view and the report.
- A rerun that matched nothing is recorded as "not tested", never as clean. A rerun has no readiness score ("Part of the course only").
- A retest after a rerun checks the whole course with the full scan's settings.
- Comparison calls a finding "new" only if the earlier scan ran that check on that screen.

Front end (FullPass-style, agreed 2 January):

- `#/` is "Scan a course": drop a ZIP or paste a link, one "Play it like a learner" switch. Scanning the same course again makes it the next version, so the report says what changed. A ZIP with the same name as an earlier course asks whether it is a new version. "More options" opens the new-course form and the step-by-step set-up.
- The report opens with a readiness score out of 100 and a sign-off verdict (`packages/shared/src/readiness.ts`, explained on the Help page), a picture on each problem and what changed since the previous version.

Exports: HTML, Excel and JSON agree on issue, screen and functional-finding counts (`tests/export-consistency.integration.test.ts`). The screen index (Excel "Screens" sheet, HTML "Every screen") was already in place.

Gate: full suite 627 tests (625 passed, 1 skipped; the Storyline walk test timed out while the computer slept and passed on its own rerun), 19 tool screen flows, 3 tool UI tests, scorecard 0 of 172 valid checks wrongly failed and 0 of 2 repeat scans differed. Two independent reviews: 10 and then 7 findings, all fixed with tests.

Known limits:

- A screen rerun reruns only its browser tests, not accessibility or layout checks.
- The screenshot is taken after the last action, so a brief message that has already gone may not be in it.
- "Finish the unfinished tests" reruns those tests on the screens already reached; it does not continue the walk into screens the scan never reached.
- When a course gives a screen no ID, a rerun finds it by title and place in the course; if the walk order changes, it is reported as not reached.
