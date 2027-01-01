# Phase 04 plan: functional assertion engine

Roadmap: "Implement prerequisites and resetPolicy, frame-aware rules, configurable timing, drag/drop, media gates, quiz paths and rule approval." Gate: "Positive/negative/omission/duplicate/revisit tests; no inferred rule definitive verdict."

## Where the tool is today (1 January 2027)

A reviewer's behavior rule lists the items a learner must use, the event that must follow, and its policies. The worker already tests these, with a fresh browser for each case:

- LOG-01 (the event fires after the last item), LOG-02 (not while an item is untouched), LOG-03 (repeating one item does not complete the group), LOG-04 and LOG-05 (click order).
- Quiz answer keys: MCQ-01 to 04, MSQ-01, QUIZ-01.
- A rule nobody approved, or one only inferred from what the course did, never gets a pass or a fail. That holds today; this phase adds tests that prove it for every new case.

Gaps:

1. **Prerequisites** are saved with a rule but the worker never uses them.
2. **Reset policy** is saved but ignored. Every case starts in a new browser, even for a rule that says "reload" or "none".
3. **Rules in a frame**: behavior rules look for their items on the main page only. In Rise, and in a course inside an LMS frame, the items are in a frame.
4. **Timing**: the wait for the event is cut to 3 seconds in some cases, whatever the rule says.
5. **Drag and drop**: rules can already say "drag: item -> place", but DND-01 to DND-05 are still listed as manual, so nothing reports them.
6. **Media gates**: rules can say "media: Play narration", but MED-01 and LOG-09 (the event waits for the media too) are manual.
7. **Revisit and repeat**: LOG-06 (state after leaving and coming back), LOG-07 (the event fires once or repeatedly, as the rule says) and LOG-08 (reset clears the state) are manual.
8. **Quiz paths**: QUIZ-03 (the result matches the answers given) and QUIZ-04 (a retake resets as declared) are manual.

## What I will build

1. **Prerequisites.** Before each case, do the rule's prerequisites. If one cannot be done, the case is Blocked, never Failed.
2. **Reset policy.** `fresh_context` keeps the new browser per case. `reload` reloads the page between cases. `none` runs the cases one after another on the same page. LOG-08 tests the reset itself.
3. **Rules in frames.** Rule items and the event target are searched in the course frame and the frames inside it, as well as the main page.
4. **Timing.** Use the rule's own wait up to a set maximum (30 seconds), and say in the result how long the scan waited.
5. **Drag and drop.** DND-01 (correct drop), DND-02 (wrong drop) and DND-03 (drop outside any target) become automated for rules that name the drags. DND-04 and DND-05 stay manual unless a rule gives the arrangement.
6. **Media gates.** MED-01 and LOG-09: the event must not fire before the media ends, and must fire after it.
7. **Revisit and repeat.** LOG-06 (leave and come back: the state is kept or reset as the rule says), LOG-07 (once or repeatable), LOG-08 (reset).
8. **Quiz paths.** QUIZ-03 and QUIZ-04 for rules with an answer key: a known set of answers gives the expected result, and a retake resets.
9. **Rule approval.** Keep the rule that only approved rules give a pass or a fail, and test it for every case above.

## How I will prove it

A test course with one working and one broken copy of each behavior: a click group, a sequence, a drag-and-drop, a media gate, a page that keeps or loses state on revisit, and a quiz with a retake. For each rule the tests cover:

- positive: the working copy passes;
- negative: the broken copy fails;
- omission: leaving an item out does not fire the event;
- duplicate: repeating an item does not count twice;
- revisit: leaving and coming back behaves as the rule says;
- an unapproved or inferred rule: the result is "needs review", never a pass or a fail.

Then the full test suite, the tool's UI tests and the scorecard, and an independent review.

No scan of a real course is needed. The real courses I have come with no behavior rules written for them. I will ask before any scan.

## Not in this phase

- Writing rules automatically from a storyboard (later roadmap phase).
- DND-04 and DND-05 without a rule that gives the arrangement, and QUIZ-05 (question pools).
