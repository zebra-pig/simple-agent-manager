import XCTest

/// Hold the real settings response until navigation has settled, then let the
/// production signed-in shell insert its SAM tab while a project/chat is open.
final class LateAssistantTabUITests: XCTestCase {
    override func setUp() {
        continueAfterFailure = false
        fixture("reset", body: ["holdAssistant": true])
    }

    override func tearDown() {
        fixture("release-assistant")
        fixture("reset")
    }

    func testLateAssistantTabKeepsProjectTabBarHidden() throws {
        try verifyLateTab(openConversation: false)
    }

    func testLateAssistantTabKeepsConversationTabBarHidden() throws {
        try verifyLateTab(openConversation: true)
    }

    private func verifyLateTab(openConversation: Bool) throws {
        let app = XCUIApplication()
        app.launch()
        defer { app.terminate() }
        XCUIDevice.shared.orientation = .portrait
        let compact = app.frame.width < 600
        let project = app.descendants(matching: .any).matching(identifier: "project-atlas").firstMatch
        XCTAssertTrue(project.waitForExistence(timeout: 15))
        fixture("assert-assistant-requested")
        XCTAssertFalse(tab("SAM", in: app).exists)
        project.tap()
        let session = app.descendants(matching: .any).matching(identifier: "session-atlas-session").firstMatch
        XCTAssertTrue(waitHittable(session))
        let content: XCUIElement
        if openConversation {
            session.tap()
            content = app.staticTexts["The dashboard layout is ready for review."]
        } else {
            content = session
        }
        XCTAssertTrue(waitHittable(content))
        if compact { assertTabsHidden(in: app) }

        fixture("release-assistant")
        // The positive SAM assertion below proves the request was applied. While
        // it settles, repeatedly check that the visible route stays unchanged.
        let until = Date().addingTimeInterval(3)
        repeat {
            XCTAssertTrue(content.isHittable, "Adding a tab must preserve the open route")
            if compact { assertTabsHidden(in: app) }
            usleep(100_000)
        } while Date() < until

        if compact {
            if openConversation { goBack(in: app) }
            XCTAssertTrue(waitHittable(session))
            assertTabsHidden(in: app)
            goBack(in: app)
            XCTAssertTrue(waitHittable(project))
        }
        XCTAssertTrue(waitHittable(tab("SAM", in: app)), "The delayed settings response must add SAM")
        XCTAssertTrue(tab("Notifications", in: app).isHittable)
        if compact {
            project.tap()
            XCTAssertTrue(waitHittable(session))
            assertTabsHidden(in: app)
        } else {
            XCTAssertTrue(content.isHittable, "Regular-width columns retain their route and tabs")
        }
    }

    private func assertTabsHidden(in app: XCUIApplication) {
        for name in ["Projects", "SAM", "Notifications"] {
            let button = tab(name, in: app)
            XCTAssertFalse(button.exists && button.isHittable, "\(name) tab appeared inside a pushed screen")
        }
    }

    private func tab(_ label: String, in app: XCUIApplication) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label == %@", label)).firstMatch
    }

    private func waitHittable(_ element: XCUIElement) -> Bool {
        XCTWaiter.wait(for: [XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "exists == true AND hittable == true"), object: element)], timeout: 10) == .completed
    }

    private func goBack(in app: XCUIApplication) {
        if let back = app.descendants(matching: .any).matching(identifier: "BackButton")
            .allElementsBoundByIndex.first(where: { $0.exists && $0.isHittable }) {
            back.tap()
        } else {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.01, dy: 0.5))
                .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.85, dy: 0.5)))
        }
    }

    private func fixture(_ action: String, body: [String: Bool] = [:]) {
        var request = URLRequest(url: URL(string: "http://127.0.0.1:SAM_TEST_PORT/fixture/\(action)")!)
        request.httpMethod = "POST"
        request.httpBody = try! JSONSerialization.data(withJSONObject: body)
        let done = expectation(description: "Fixture \(action)")
        URLSession.shared.dataTask(with: request) { _, response, error in
            XCTAssertNil(error)
            XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
            done.fulfill()
        }.resume()
        wait(for: [done], timeout: 10)
    }
}
