# Keep the iOS tab bar hidden when SAM settings arrive late

The reported symptom is that SAM appears late, and inserting its tab makes the tab
bar reappear inside an already open project.

## Findings and implementation

- [x] Trace tab insertion and navigation visibility. The SAM tab depends on an
  asynchronous settings response; pushed screens previously owned all hiding.
- [x] Remove notification authorization as a prerequisite for fetching settings.
  `SignedInView` owns tabs and settings refresh; `RootView` requests push permission
  independently.
- [x] Keep tab-bar visibility on the stable Projects navigation container, using
  compact width and the preferred compact column. Preserve regular-width tabs.
- [x] Exercise production signed-in tabs in the existing split-view UI fixture.
- [x] Add controlled late-response UI cases for an open project and conversation,
  including route preservation, back navigation, restored tabs and project reentry.
- [ ] Run the regression against the old visibility behavior and confirm failure.
- [ ] Run the fixed split-view UI suite on iPhone and iPad; inspect failures/results.
- [ ] Complete review gates and merge after native validation.

## Acceptance criteria

- Settings begin loading without waiting for notification permission (separate
  SwiftUI tasks; runtime verification pending).
- A late SAM tab does not reveal tabs in compact project or conversation screens
  (`LateAssistantTabUITests`, execution pending).
- Back navigation restores tabs at the project list, and regular-width navigation
  keeps tabs usable (new and existing split-view cases, execution pending).

## Validation and blocker

`git diff --check` passes. Python syntax and real loopback HTTP checks of the
fixture's default settings, held/released response and reset isolation pass.
These do not establish SwiftUI behavior.

`bash apps/native/scripts/test.sh apple-ui .tmp/native-late-tabs split-view`
failed before test collection on Linux (`ruby: command not found`; Xcode is also
unavailable). Both documented Macs, 100.126.46.23 and 100.107.21.104, time out during
SSH banner exchange through authenticated Tailscale. Neither appears in the
current peer list; the documented first Mac hostname no longer resolves.

Resume on an available Mac using the shared command above, which runs split-view
on both iPhone and iPad. Native test totals, compiler validity and red/green
regression evidence remain unverified. Do not treat this draft as release-ready.
