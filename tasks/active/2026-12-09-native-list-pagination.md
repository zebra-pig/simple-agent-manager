# Native incremental list pagination

Request: make large SAM projects load promptly using reusable paging primitives; PR and merge.

## Findings and plan

Opening a project drains every 50-session window before publishing any rows. The home list drains up to ten cursor pages and silently truncates beyond that. Both shells need an explicit way to request older rows, including when local search has no matches.

## Acceptance criteria and implementation

- [x] Opening a project reads only the first 50-session window.
- [x] Shared typed pager admits one append, rejects stale generations, and preserves continuation on failure.
- [x] Project list follows server cursors on demand, with cycle protection and no page-count cap.
- [x] Apple and Android offer Load more and disable concurrent append controls.
- [x] Search continues filtering accumulated pages; empty-search overlay cannot hide Load more.
- [x] Background refresh preserves older loaded rows and paging position.
- [x] HTTP tests cover 10k sessions, >10 project pages, retries, overlap, query retention, and concurrent append admission.
- [x] Add Compose control behavior tests and Apple UI tests through the real HTTP fixture.
- [x] Run full Rust suite: 122 tests passed, 0 failed.
- [x] Android `testDebugUnitTest`: 40 passed, 0 failures/errors/skips across 10 suites; includes new footer test.
- [x] Specialist re-review: PASS for code and implementation coverage; all findings addressed.
- [ ] Apple shell execution and native visual evidence, PR readiness/checks, CodeRabbit request and merge.

## Validation

Use `bash apps/native/scripts/test.sh core`. Apple suites must run through the same entry point on a Mac with regenerated bindings. Build Mac recorded in project knowledge is currently missing from Tailscale; DNS returns no such host and direct IP times out. No claim of Apple/device validation.

## Handoff state

Draft PR: https://github.com/zebra-pig/simple-agent-manager/pull/113

Code and Android validation are complete. Final affected Rust reruns: 6 pagination
and 5 project-search tests passed after the refresh correction. The full run had
122 passing tests. Apple XCTest cases are in the existing split-view suite.

To resume: obtain reachable Mac, regenerate iOS bindings, run
`bash apps/native/scripts/test.sh apple-ui .tmp/pagination-apple split-view`
(phone and iPad), inspect screenshots and post native evidence. Finish PR evidence,
mark ready/request CodeRabbit and reconcile checks/reviews before merge. The PR
Evidence job currently fails because native visual evidence is outstanding (the
initial body marker issue has been corrected). No backend deployment is changed.

Open inbox question asks for a reachable build Mac. Both recorded Mac hostnames
are absent from Tailscale and direct-IP SSH timed out. Do not claim Apple validation
or merge before this gate is satisfied.
