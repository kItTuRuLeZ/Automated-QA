# Phase 05 plan: evidence and retest

Roadmap: "Canonical attempt records, screenshots after all actions, traces, targeted rerun, screen index, export consistency and progress recovery."

Gate: "Every failed assertion has evidence or explicit capture failure; old reports and migration tests pass."

## What the tool does today

- Each test case run is saved as a test execution with a trace, a reason and a list of evidence IDs.
- Screenshots are taken in a few places in the functional engine (5 calls), but most failing outcomes (36 places) carry no screenshot of their own.
- In the saved Phase 02 and Phase 03 scans, 7 failed results have no evidence at all (STAT-01 and MED-02, "A recorded check failed."). Nothing says why.
- A retest re-runs the whole scan. There is no way to rerun one failed case or one screen.
- Reports list screens inside each finding, but there is no screen index: one list of every screen with its checks and evidence.
- The HTML, Excel and JSON exports are built separately; nothing checks that their counts agree.
- When a worker stops mid-scan, the scan is marked as stopped. Nothing it already saved is reused.

## What Phase 05 builds

1. **Evidence on every failure.** After the last action of every functional failure, the engine takes a screenshot. If it cannot, the result records "evidence could not be captured" and why. Static failures link the evidence of the check they came from, or say there is none and why. A single place enforces this when a result is saved.
2. **Canonical attempt records.** Each try inside a case (for example each scenario of a rule) is recorded as an attempt with its own trace, outcome and evidence, under the one test execution.
3. **Traces.** Every failed or blocked case keeps its ordered action trace, and the report shows it next to the evidence.
4. **Targeted rerun.** A "Rerun" button on a failed or blocked case, and on a screen, runs only that case or that screen again as a new scan linked to the old one. The old scan is never changed. The comparison then says fixed, still failing, or could not be rerun.
5. **Screen index.** One table in the report and the exports: each screen, how it was reached, its checks by status, and links to its evidence.
6. **Export consistency.** A test that builds the HTML, Excel and JSON exports from one scan and checks that the counts of findings, results by status and screens all agree.
7. **Progress recovery.** When a worker stops mid-scan, a retest can reuse the screens it had already reached instead of starting from nothing, and the scan says which parts were reused.

8. **A simpler front end (added 2 January 2027 at Karthik's request, modelled on how easy FullPass is to use).**
   - Start a scan from one page: drop a course ZIP or paste a link, with one switch, "Play it like a learner". No project or checks to choose first; a project is made from the course name. The current steps stay behind "More options".
   - Report front page: a readiness score out of 100 and a sign-off verdict, then the problems to fix, each with a picture of its screen and the problem marked. After a rescan, the front page says what was fixed, what is still there and what is new.
   - Plain words throughout; the current detail moves behind "Show technical details". Nothing is removed.
   - The readiness score is worked out from the results in a fixed, documented way, and a scan with a showstopper can never score as ready.

## How it is proved

- Test courses with known defects: every failed result has a screenshot or a stated capture failure. One test forces a capture failure and checks the wording.
- A targeted rerun of one case and of one screen, on a course fixed between runs, reports "fixed"; on an unchanged course, "still failing".
- The export consistency test on a test scan.
- Old reports: scans saved by earlier versions (the Phase 02 and Phase 03 data) still open and export, and the database migration tests pass.
- Tool UI tests for the one-page start and the report front page, plus screenshots of both for your review.
- Full suite, tool UI tests and scorecard, then an independent review.

No real course scan is needed. I would rerun one failed case on the CoBank scan only as a final check, if you want it.

## Known limits, in advance

- A screenshot after the last action shows the screen at that moment; an event that had already come and gone is not visible in it. The trace records it.
- Progress recovery reuses screens already reached; it does not resume a check that was half-done.
