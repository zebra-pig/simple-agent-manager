# Native chat first-send investigation

## Report and scope

The iOS project chat repeatedly shows a composer loader on the first send attempt,
without immediately adding the message to the transcript. The loader disappears
without delivery; a second attempt succeeds. The user clarified that this occurs
for practically every message. Preserve that symptom; it is not yet reproduced.

## Checklist

- [x] Trace the native composer, shared outbox and prompt HTTP request.
- [x] Verify first-tap sends in the actual iOS ChatView with a delayed local API.
- [x] Reproduce a related defect: a successful transcript poll clears a rejected
  prompt's error. Add a failing HTTP regression, then retain the failure until
  the next send attempt; keep conversation changes isolated.
- [x] Update the native behavior documentation.
- [x] Finish the running-agent iOS probe.
- [ ] Obtain a production chat and failed-attempt timestamp, then identify why
  that first send fails. The error-retention change alone does not resolve this.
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
production fix, Apple verification of the modified core, or release is made.

The error-retention implementation is pushed to the task branch. The task stays
active, waiting for a concrete production chat, failed-attempt time and preferably
the installed build number. No pull request or TestFlight release has been made.
