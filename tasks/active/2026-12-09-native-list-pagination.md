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
- [ ] Apple/Android shell execution, specialist re-review, PR checks and merge.

## Validation

Use `bash apps/native/scripts/test.sh core`. Apple suites must run through the same entry point on a Mac with regenerated bindings. Build Mac recorded in project knowledge is currently missing from Tailscale; DNS returns no such host and direct IP times out. No claim of Apple/device validation.
