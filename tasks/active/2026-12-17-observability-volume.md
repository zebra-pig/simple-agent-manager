# Reduce fork observability volume

## Research and scope
- Native invocation logs and traces are separate streams from console logs. Lower head sampling loses errors too. Disable native invocation logs and traces; retain log sampling at 1.
- Tail → API `/api/admin/observability/logs/ingest` → AdminLogs `/ingest` explains equal counts. Request middleware already excludes ingest and DO success emits no logs. No self-ingest loop verified. Add precise transport exclusions so future ingest errors cannot recurse through forwarding; original errors remain in Workers Logs.
- Successful `http.request` summaries: 8,138/h in the fresh baseline. Sample only these summaries at 1%, retaining all >=400 summaries and every application error/warning.
- Telephony is app-zebrapig PR #252: config-only invocation suppression, 273 tests green, normal deploy green. No call/ported-number transport changes.
- Baseline 2026-12-17 08:39:18–09:39:18 UTC: SAM 56,751 events/h, telephony 7,294/h. Account query type counts: cf-worker-event 33,085, cf-worker 18,830, span 12,666. Use matched one-hour post-deploy windows, including stored event counts and bytes; do not claim cost savings from estimated counts alone.

## Checklist
- [x] Isolated fork Wrangler overrides; upstream defaults unchanged
- [x] Tail transport feedback guard with mixed-batch regression coverage
- [x] Sample only successful request summaries; retain failed requests
- [x] Telephony order/take tests, merge and normal deploy
- [ ] Targeted API/tail/config tests, lint and typecheck
- [ ] Local specialist and task-completion review
- [ ] CI, CodeRabbit request and staging verification
- [ ] Merge and normal production deployment
- [ ] Verify deployed settings and one-hour post-deploy rates for both services; >=80% reduction per service
- [ ] Inbox result with both PRs, root cause and before/after evidence

## Validation notes
Initial dependency install required installing node-gyp and building API workspace dependencies; rerun succeeded. Tail tests: 32 pass. API request-logging + ingest-auth + AdminLogs: 42 pass. Config tests initially caught checked-in override expectations: retain the upstream-default test with an explicit no-override fixture and add separate fork-budget coverage.
Cost audit succeeds using the existing managed Cloudflare token mapped to CF_PRODUCTION_DEBUGGING_TOKEN and account ID (no new secret). Daily series and billed DO duration included; no Observability ingestion pricing estimate is inferred from that general audit.

## Acceptance
Retain all application errors/exceptions, prevent ingest feedback, pass call/order/number policy coverage, deploy via normal workflows, and measure >=80% less stored observability volume per service over a full hour. No UI changes, workflow edits or FreeSWITCH restarts.
