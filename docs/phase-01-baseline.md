# Phase 01: baseline audit

Roadmap: `docs/roadmap/03_PHASED_IMPLEMENTATION_PLAN.md`. Scope agreed for this phase: record what the tool does today with test evidence, and fix one known gap (redirects in the spelling check). Everything else found is listed below for a decision, not changed. No real course was scanned.

Baseline commit: `a60b759` on `claude/project-thread-dolzyz`, three commits ahead of `origin/main`.

## Test results

Windows 11, Node 24, 7 December 2026.

| Command | Before the fix (`a60b759`) | After the fix |
| --- | --- | --- |
| `npm run typecheck` | Passed | Passed |
| `npm test` | 546 passed, 1 skipped, 0 failed (58 min) | 560 passed, 1 skipped, **1 failed** (59 min; see below) |
| `npm run test:ui` | 3 passed | 3 passed |
| `npm run test:scorecard` | 27 of 27 planted defects caught; 3 of 3 unsupported items recognised; 0 of 172 checks wrongly failed; repeat scans matched | The same results |

**The one failure** was the "order-dependent bug" test in `functional.integration.test.ts`. It passed before the fix and in 4 of 4 repeats after it. The fix cannot have caused it: the failing checks run before the spelling check, and that test page is not Rise or Storyline, so the changed code is never called. The likely cause, not proved, is that the test page was slow to load: a page that does not load gives exactly this result. That exposed issue 3 below.

The new redirect tests (`tests/course-text-redirects.integration.test.ts`) were run before the fix: 5 of the first 9 failed. With the fix they pass, as do 6 added after the review.

## What the tool does today

"Tested" means an automated test exercises it, on local fixtures unless stated. It does not mean a real course has proved it. The only real-course evidence is in `docs/compatibility-matrix.md`.

| Area | State | Where | Tests |
| --- | --- | --- | --- |
| Scans from a link, and uploaded ZIP packages | Tested | `apps/worker/src/runner.ts`, `packages/core/src/package` | `scan`, `packages`, `package-launch` |
| Review 360 links | Built, **no test** | `adapters/review360.ts` | None found |
| Pop-up launch pages | Built, **no test**; not used in the SCORM visits (issue 6) | `adapters/popup-launch.ts` | None found |
| Rise: lesson walk, tabs, flip cards, media | Tested, and one real course | `engines/traversal.ts`, `engines/functional.ts` | `recipes`, `functional`, `traversal` |
| Rise: process, gallery, labeled graphic, sorting, scenario | Not built | | Phase 03 |
| Storyline: slide list from the package | Tested | `packages/core/src/package/authoring.ts` | `packages.static`, `qa-routes` |
| Storyline: slide walk | Partial. Best recorded result is slide 19 of 52; today's result is **unknown** | `engines/traversal.ts` | Phase 02 |
| Storyline: layers and hotspots | Partial, as steps of the walk only | `engines/traversal.ts` | Phase 02 |
| Conditional rules and quizzes with an answer key | Tested. Rules do not look inside course frames; `prerequisites` and `resetPolicy` are stored but unused | `engines/functional.ts`, `engines/assessment.ts` | `rules`, `assessment` |
| Spelling and wording | Tested, English only | `engines/course-text.ts`, `packages/core/src/package/text.ts` | `content`, `package-text` |
| Accessibility, keyboard, layout, brand | Tested; manual checks are kept apart | `engines/` | `accessibility`, `layout`, `profile` |
| SCORM 1.2 and 2004 | Tested in the built-in harness only, never a real LMS | `engines/scorm.ts` | `scorm`, `scorm-harness` |
| Reports, exports, evidence, comparing versions | Tested | `apps/server/src/export`, `packages/core` | `report-*`, `evidence`, `compare` |
| Database upgrades | 10 forward-only migrations; rolling back needs a backup (`docs/rollback.md`) | `packages/core/src/db/migrations.ts` | `result-statuses` |
| Storyboard comparison, translation, comment import, xAPI/cmi5, sign-in and roles | Not built | | Phases 07 to 12 |

Two test files are skipped in the normal run on purpose: `detection-scorecard` has its own command, and `real-exports` needs a folder of real courses.

## Limits the plan asked about

| Limit | What happens | Verdict |
| --- | --- | --- |
| 400 Storyline slides (spelling) | Slides past the limit are listed as not read | Honest |
| 20 MB per course file (spelling) | The file counts as not read, but it is downloaded and unpacked in full before its size is checked. The 20-second timeout and the 1 GB total per scan limit it, but the total counts compressed bytes | Issue 5 |
| 200,000 characters per screen (spelling) | The rest is dropped with no note | Issue 4 |
| Uploaded HTML packages: 200 pages, 50 caption files, 2 MB each | Anything past these is skipped with no note, so spelling can show as passed on partly unread text | Issue 4 |
| 60 wording results | The rest are dropped with no note. Spelling has the same limit but says so | Issue 4 |
| Redirects (spelling) | Only the first address was checked against the scan's scope | **Fixed in this phase** |
| Pop-ups | Only the first launch of a same-site course page is followed; other pop-ups stay pop-ups | As designed |

## Issues found, most important first

| # | Issue | How it was confirmed | Suggested phase |
| --- | --- | --- | --- |
| 1 | **The simple report can say "Looks good" when the course's own list may be incomplete.** `missingParts` in `SimpleSummary.tsx` ignores a partial inventory | Reproduced by calling the function | Next, small |
| 2 | **"Looks good" is also possible when no interactions were found at all.** Finding none may mean the tool did not recognise them | Reproduced by calling the function | Next, small |
| 3 | **When a course page does not load, rule checks are recorded as "not applicable" instead of "not tested".** The scan itself is still marked as failed. The reason given is also wrong | Reproduced with a page that never answers | Next, small |
| 4 | Some text limits drop text silently (see the table above) | Wording reproduced (60 of 100 kept); the others by reading the code | Next, small |
| 5 | **A hostile course could use up memory.** The spelling check unpacks a compressed file of any size, and the 50 MB `maxResponseBytes` limit is defined but nothing enforces it. Low risk while courses come from known sources | Reading the code | Before scanning untrusted courses |
| 6 | SCORM visits do not use the pop-up launch script, so a course that launches in a pop-up is tested on its launcher page (`engines/scorm.ts`) | Reading the code | 02 |
| 7 | Opening a Review 360 course and pop-up launching have no tests | Searching the tests | 02 |
| 8 | The spelling check looks for course data beside the address it opened, not where the browser ended up after redirects or a launch page. Course data is then missed; for Rise and Storyline this is reported as a gap | Reading the code | 02 |
| 9 | The quiz helper (`rise-answers.ts`) also fetches Rise course data without checking redirects against the scope. The proxy still refuses private addresses, and the browser limits reading from other sites | Reading the code | 03 |
| 10 | Documents are out of date: TXT-003 and TXT-004 are missing from `QA_RULE_CATALOG.md`; `requirements-status.md` and `compatibility-matrix.md` stop in November; `SECURITY_MODEL.md` calls intranet scanning future work though `CQA_ALLOW_INTRANET` exists, and says the proxy limits redirects and time, which other code does | Reading | With each phase |

Issues 1 and 2 need every other check to be clear, including manual checks, so they should be rare in practice.

## The redirect gap and its fix

**What was wrong.** To check spelling, the tool downloads course files itself. It checked that each address was inside the scan's scope, then let the browser library follow up to three redirects unchecked. A course could send it to another public site, or, when the scan is limited to certain folders, to another folder on the same site, and that text would be reported as the course's own.

**What was not wrong.** It could not reach this computer or the private network. These downloads go through the scan's own proxy, which refuses private addresses on every connection. A test now proves that.

**The fix** (`fetchText` in `course-text.ts`). Redirects are followed one at a time, still at most three, and each address is checked before it is requested. A file that redirects out of scope counts as not read, so it appears as a gap and never as a pass.

**Effect to know about.** A course whose files redirect to a separate file host will now show those files as not read unless that host is in the scan's scope.

## Independent review

A reviewer who had not seen the work checked the fix, the tests and this document. It found no way around the fix. Its points were acted on:

- Redirects to addresses with unescaped accented letters, which worked before, would have failed. Fixed, with a test.
- Each response stayed in memory until the scan ended. Fixed.
- Two tests did not prove that no request was made. They now do, and all five redirect codes are covered.
- Several statements here were wrong or too broad. Corrected, and issues 5 and 9 added.

## Threat model

The full model is `docs/SECURITY_MODEL.md`. Status of each threat the roadmap names:

| Threat | Control today | Evidence | Gap |
| --- | --- | --- | --- |
| Reaching private addresses, including by redirect or DNS rebinding | The proxy resolves each host, refuses private addresses and connects to the address it checked | `policy`, `scan`, `course-text-redirects` | No test simulates DNS rebinding through the proxy |
| Leaving the scan's scope | The spelling check's own downloads are checked before each request. A page's redirects are detected after they happen, and its results are then withheld | `scan`, `course-text-redirects` | By default the proxy refuses only private addresses; pages may load public files from elsewhere, by design. Issue 9 |
| ZIP bombs, path tricks, symlinks, XML entities | Archive tricks are refused before extraction, XML entities when the manifest is read | `packages.static` | None known |
| Hostile course scripts | Browser sandbox, separate address for packages, no access to the app | `browser-hardening`, `packages.integration` | **No container.** A browser escape would not be contained |
| Script or formula injection in reports | Escaped | `report-export`, `report-formats` | None known |
| Secrets in results | Addresses and text are redacted before saving | `policy` | Screenshots are not redacted |
| Using up memory or disk | Time, screen and total download limits | `scan`, `traversal` | Issue 5. No test covers the total download limit |

**Containment plan.** Until Phase 12 adds a container: keep the tool on one computer, scan only courses from known sources, and leave `CQA_ALLOW_INTRANET` unset unless it is needed.

## Decisions recorded

1. **Keep the current structure** (React, Fastify, SQLite, separate Playwright worker). Nothing in this audit calls for a change.
2. **Out-of-scope course files are a gap, not an exception.** The alternative, following redirects to any public site, would report another site's text as the course's. A person can widen the scope on purpose.

## Rollback

Revert this phase's commit. There is no database change.
