import SwiftUI

private final class SplitViewCredentials: CredentialStore, @unchecked Sendable {
    func load() -> Credentials? { Credentials(serverUrl: "http://127.0.0.1:SAM_TEST_PORT", sessionCookie: "fixture=split-view") }
    func save(credentials: Credentials) {}
    func clear() {}
}

// Only the app entry point is replaced. The tests drive the production signed-in
// tabs, settings refresh, split navigation, Rust view models and loopback HTTP.
// Run on an iPad (SAM_TEST_DEVICE_PREFIX=iPad) for the three-column cases and on an iPhone
// for compact navigation; each case skips on the other idiom.
@main struct SplitViewFixture: SwiftUI.App {
    @State private var model = AppModel(core: App(store: SplitViewCredentials(), baseDomain: nil))

    init() {
        if ProcessInfo.processInfo.arguments.contains("-fixture-push") {
            // A notification tapped before the project list has loaded.
            PushRouter.shared.pending = SessionRef(projectId: "orchard", sessionId: "orchard-session")
        }
    }

    var body: some Scene {
        WindowGroup {
            SignedInView().environment(model)
        }
    }
}
