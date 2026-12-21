# Native chat first-send investigation

## Report and scope

The iOS project chat repeatedly shows a composer loader on the first send attempt,
without immediately adding the message to the transcript. The loader disappears
without delivery; a second attempt succeeds. The user clarified that this occurs
for practically every message and across all iOS project chats. Preserve that
symptom; its first-send cause is not yet reproduced.

## Checklist

- [x] Trace the native composer, shared outbox and prompt HTTP request.
- [x] Verify first-tap sends in the actual iOS ChatView with a delayed local API.
- [x] Reproduce a related defect: a successful transcript poll clears a rejected
  prompt's error. Add a failing HTTP regression, then retain the failure until
  the next send attempt; keep conversation changes isolated.
- [x] Update the native behavior documentation.
- [x] Finish the running-agent iOS probe.
- [x] Test immediate editor-to-submission handoff without waiting for a view update.
- [x] Verify error retention and explicit retry in the real iOS project chat.
- [x] Start a branch TestFlight diagnostic build whose error survives polling.
- [ ] Verify the diagnostic build is available to internal testers.
- [ ] Observe the actual first-attempt error on the device, then identify its cause.
  The error-retention change alone does not resolve this.
- [ ] Validate the eventual delivery fix, review it and complete release gates.

## Implementation notes

Classification: business-logic-change. The error-retention change affects only
ChatViewModel's private history and existing ChatState.error; both shells already
display that error. No HTTP or UniFFI schema, UI layout or localization changes.
Do not automatically retry an ambiguous mutating request.

The investigated source is the same commit as TestFlight build 170. The iPhone
idle-agent probe sent three messages with three first-tap POSTs and immediate
outbox rendering despite delayed HTTP acceptance. This uses a local test API,
not production. The running-agent probe also passed: three first-tap steer POSTs,
immediate outbox rendering and no cancellation. The probe targets Send after
typing because the original Stop element disappears and the keyboard moves the
control. Earlier harness attempts used a stale element/position and are not app
regressions.

All 123 core tests pass, including error retention across successful and failed
polls, successful retry, and isolation after changing conversations. Changed Rust
files pass rustfmt. Repository-wide formatting has pre-existing differences in
unmodified native files; strict Clippy reports an existing unnecessary closure at
core/src/project.rs:97.

Tests and generated evidence are in ignored scratch space. No claim of a full
production delivery fix or release is made.

The user confirmed all chats are affected, so work no longer depends on a specific
chat link. The immediate mounted-draft probe passed (22 Swift host tests in total).
Direct production log access with the existing Cloudflare credential returned
403 / invalid access token. Prepare a diagnostic TestFlight candidate from this
branch so the next real failure can be read without it disappearing at the next
poll. Keep main unchanged and do not submit an App Store release.

The new chat-send UI regression fails at the intended assertion when the error
retention assignment is removed: the new row proves a poll was rendered, and the
rejection badge has disappeared. With the corrected core restored, the same test
passed on iPhone 18 Pro / iOS 27.0: the reason survives polling, retry delivers the
message, the draft clears and the badge disappears. The shared test.sh entry
point runs chat-send alone or in apple-ui/apple-all. All 123 core tests passed
again, together with 22 Swift host tests. The next step is the branch diagnostic
TestFlight build, followed by observing the real device's retained failure reason.

## Cloud wait checkpoint

Xcode Cloud run 171: `70498d5a-a0a9-4e7c-b06b-ea456388e1d1`, app `6834915601`.
Source commit: `fa5eef50319a0855030373289b0d03fb237d9008` (verified by API).
At 13:35 UTC on 2026-12-21 both Archive actions were running; the existing
TestFlight internal-distribution action was pending. No XCTest step was added to
Cloud. The original workflow's main-only automatic condition, null manual
condition and Archive actions were restored and structurally verified after a
temporary manual allowance for this branch. Main is unchanged.

Primary scheduled check: `dec44a1e-31c9-46f9-a820-93697412cf7e`, due
2026-12-21 13:48:07 UTC, expires 14:48:07 UTC, accepted in pending state. This is
an explicit timed Cloud poll, not a GitHub event subscription. On resume reconcile
the run and TestFlight processing; do not start another build. If available, file
one inbox review asking for the retained error on the next first-send failure.
Keep the task open until that failure is diagnosed and fixed.

## Device diagnostic checkpoint

The scheduled check resumed successfully. Run 171 completed SUCCEEDED at
2026-12-21 13:46:57 UTC. Both Archive actions and the existing internal
TestFlight distribution succeeded. ASC build
`749ffc03-a048-4179-90e9-69d6dc42b597` is version 171, VALID and
IN_BETA_TESTING; pre-release version 0.1 / iOS. Source SHA remains the verified
candidate above. No second build was started and the workflow was not modified.

Inbox review `ask:01MACDWFACF7XM8BT5Z3GTJK7T` asks the person to install 171,
reproduce in any project chat, and return the retained error text or screenshot
before retrying (or report no error / first-send success). Waiting on that device
observation. Original delivery cause is still unresolved; task remains open.
