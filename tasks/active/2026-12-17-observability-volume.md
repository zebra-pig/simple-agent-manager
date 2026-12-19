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
- [x] Targeted API/tail/config tests, lint and typecheck
- [x] Local specialist and task-completion review
- [ ] CI, CodeRabbit request and staging verification
- [ ] Merge and normal production deployment
- [ ] Verify deployed settings and one-hour post-deploy rates for both services; >=80% reduction per service
- [ ] Inbox result with both PRs, root cause and before/after evidence

## Validation notes
Initial dependency install required installing node-gyp and building API workspace dependencies; rerun succeeded. Tail tests: 32 pass. API request-logging + ingest-auth + AdminLogs: 42 pass. Config tests initially caught checked-in override expectations: retain the upstream-default test with an explicit no-override fixture and add separate fork-budget coverage.
Cost audit succeeds using the existing managed Cloudflare token mapped to CF_PRODUCTION_DEBUGGING_TOKEN and account ID (no new secret). Daily series and billed DO duration included; no Observability ingestion pricing estimate is inferred from that general audit.

## Acceptance
Retain all application errors/exceptions, prevent ingest feedback, pass call/order/number policy coverage, deploy via normal workflows, and measure >=80% less stored observability volume per service over a full hour. No UI changes, workflow edits or FreeSWITCH restarts.

## CI compatibility follow-up
The full CI run caught the self-host translator's fail-closed rejection of the new top-level observability section, affecting self-host packaging and hosted-git bundle tests. Added an explicit drop rule with its Cloudflare-only reason and real-config regression coverage. Hosted-git bundle tests: 2 passed. Self-host translator regression suite: 22 passed; hosted-git bundle tests: 2 passed. Independent specialist re-review PASS. Full packaging suite is running. PR Evidence failure was missing body markers, now corrected. No staging exception answer yet; normal staging failed before deployment because the fork has no configured domain. Isolated live changed-source validation passed and temporary Worker was removed (details in PR body).

## Measured follow-up (PR #118)
PR #117 merged on green CI, with Léonce's explicit approval of isolated Cloudflare validation instead of unavailable fork staging. Normal production deploy succeeded; API version29aa9e7d-688c-4d22-a51d-eea1c5e9daf1 at10:34:44 UTC and tail48f1c040-4dee-4064-a003-dc72e585aa73 at10:34:09 UTC. Settings logs sample1/invocationfalse/tracesfalse verified.
Telephony full hour09:44–10:44:215 events vs7324/hour baseline =97.1% reduction. SAM's preliminary10:45–10:50 interval still1423 events (~17k/hour), above80% target. These are preliminary rates, not a complete-hour verdict. Native old-version events drain after rollout; remaining new-version volume dominated by successful ACP/heartbeat console output.
Follow-up samples ONLY admitted/coalesced ACP summaries1%, preserving rejected/healed100%; removes four routine successful heartbeat debug records. All operations, timeouts, state transitions, warnings/errors preserved. Activity/sampling39 tests, heartbeat routes53 tests pass. Local specialist re-review PASS. Isolated Cloudflare live probe passed:2 admitted/1000,10 coalesced/1000,100 rejected/100 and100 healed/100; repeated HTTP/tail error-retention controls also pass. Temporary Worker deleted. Typecheck caught a parameter only used by a removed debug record; its private argument/call site are removed and recheck is running. CI/normal deployment/final full-hour measurement remain unchecked.
