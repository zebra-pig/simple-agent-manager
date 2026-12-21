import SwiftUI

private final class ReplyCredentials: CredentialStore, @unchecked Sendable {
    func load() -> Credentials? {
        Credentials(serverUrl: "http://127.0.0.1:SAM_TEST_PORT", sessionCookie: "fixture=split-view")
    }
    func save(credentials: Credentials) {}
    func clear() {}
}

// The real project navigation, composer, Rust core and HTTP transport.
@main struct ReplyFixture: SwiftUI.App {
    private let app = App(store: ReplyCredentials(), baseDomain: nil)
    var body: some Scene {
        WindowGroup {
            ProjectsView(app: app).task { await app.refreshViewer() }
        }
    }
}
