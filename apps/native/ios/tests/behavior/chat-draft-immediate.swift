import XCTest
import SwiftUI
import AppKit

final class ImmediateChatDraftTests: XCTestCase {
    @MainActor func testFirstSubmissionReadsTheLatestEditorValueBeforeViewUpdates() throws {
        let suite = "sam-immediate-draft-" + UUID().uuidString
        let store = UserDefaults(suiteName: suite)!
        defer { store.removePersistentDomain(forName: suite) }
        var binding: Binding<String>?
        var mountedDraft: ChatDraft?
        _ = NSApplication.shared
        let host = NSHostingView(rootView: ImmediateDraftFixture(store: store) {
            binding = $0
            mountedDraft = $1
        })
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 500, height: 200),
                              styleMask: [.titled], backing: .buffered, defer: false)
        window.contentView = host
        window.makeKeyAndOrderFront(nil)
        defer { window.orderOut(nil) }
        let deadline = Date().addingTimeInterval(5)
        while binding == nil && Date() < deadline {
            RunLoop.main.run(until: Date().addingTimeInterval(0.01))
        }
        let editor = try XCTUnwrap(binding)
        let draft = try XCTUnwrap(mountedDraft)
        let submission = ChatSubmission()
        for message in ["First message", "Second message", "Third message"] {
            // Match an editor write followed by Send before SwiftUI has rendered
            // another body. Do not let a poll/update refresh the captured wrapper.
            editor.wrappedValue = message
            var received: String?
            submission.send(draft: draft) { text in
                received = text
                return true
            }
            let deadline = Date().addingTimeInterval(5)
            while submission.sending && Date() < deadline {
                RunLoop.main.run(until: Date().addingTimeInterval(0.01))
            }
            XCTAssertFalse(submission.sending)
            XCTAssertEqual(received, message)
        }
    }
}

private struct ImmediateDraftFixture: View {
    @ChatDraft private var text: String
    let ready: (Binding<String>, ChatDraft) -> Void
    init(store: UserDefaults, ready: @escaping (Binding<String>, ChatDraft) -> Void) {
        _text = ChatDraft(server: "fixture", user: "fixture", project: "p", session: "s", store: store)
        self.ready = ready
    }
    var body: some View {
        TextField("Reply…", text: $text).onAppear { ready($text, _text) }
    }
}
