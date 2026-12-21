import XCTest

final class ReplyUITests: XCTestCase {
    private var app: XCUIApplication!

    override func setUp() {
        continueAfterFailure = false
        reset()
        app = XCUIApplication()
        app.launch()
    }

    override func tearDown() {
        if let app {
            let capture = XCTAttachment(screenshot: app.screenshot())
            capture.lifetime = .keepAlways
            add(capture)
            app.terminate()
        }
        reset()
    }

    private func reset() {
        var request = URLRequest(url: URL(string: "http://127.0.0.1:SAM_TEST_PORT/fixture/reset")!)
        request.httpMethod = "POST"
        request.httpBody = Data(#"{"rejectReplyOnce":true}"#.utf8)
        let done = expectation(description: "Reset reply rejection")
        URLSession.shared.dataTask(with: request) { _, response, error in
            XCTAssertNil(error)
            XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
            done.fulfill()
        }.resume()
        wait(for: [done], timeout: 5)
    }

    func testRejectedReplyKeepsItsErrorAfterPollingAndCanBeRetried() {
        let project = app.descendants(matching: .any).matching(identifier: "project-atlas").firstMatch
        XCTAssertTrue(project.waitForExistence(timeout: 15))
        project.tap()
        let session = app.descendants(matching: .any).matching(identifier: "session-atlas-session").firstMatch
        XCTAssertTrue(session.waitForExistence(timeout: 10))
        session.tap()
        XCTAssertTrue(app.staticTexts["The dashboard layout is ready for review."].waitForExistence(timeout: 10))
        let editor = app.textViews.firstMatch
        XCTAssertTrue(editor.waitForExistence(timeout: 5))
        let message = "Keep this reply when the first request is rejected."
        editor.tap()
        editor.typeText(message)
        app.buttons["Send"].tap()
        let error = app.staticTexts["Reply was rejected. Please retry."]
        XCTAssertTrue(error.waitForExistence(timeout: 10))
        XCTAssertEqual(editor.value as? String, message)
        // This row appears only in a later real transcript poll. Observing it
        // proves that refresh has reached the rendered view before checking
        // that the rejected send's error still exists.
        XCTAssertTrue(app.staticTexts["Transcript refreshed after rejection."].waitForExistence(timeout: 15))
        XCTAssertTrue(error.exists, "A successful background poll must not hide the failed reply")
        app.buttons["Send"].tap()
        XCTAssertTrue(app.staticTexts[message].waitForExistence(timeout: 10))
        XCTAssertEqual(editor.value as? String, "")
        XCTAssertTrue(error.waitForNonExistence(timeout: 5))
    }
}
