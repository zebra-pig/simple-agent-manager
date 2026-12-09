import XCTest

/// Real SwiftUI footer → UniFFI intent → HTTP → observed list update.
final class ListPaginationUITests: XCTestCase {
    override func setUp() { continueAfterFailure = false }
    override func tearDown() { reset([:]) }

    func testProjectsAppendOnlyAfterTappingLoadMore() {
        reset(["paginationProjects": true])
        let app = XCUIApplication()
        app.launch()
        defer { app.terminate() }
        XCTAssertTrue(row("project-atlas", in: app).waitForExistence(timeout: 15))
        XCTAssertFalse(row("project-orchard", in: app).exists)
        let more = app.buttons["load-more"]
        XCTAssertTrue(more.waitForExistence(timeout: 5))
        more.tap()
        waitDisabled(more)
        XCTAssertTrue(row("project-orchard", in: app).waitForExistence(timeout: 10))
        XCTAssertTrue(row("project-atlas", in: app).exists)
        XCTAssertFalse(more.exists)
    }

    func testSearchWithNoLoadedMatchesCanPageToOlderAgent() {
        reset(["paginationSessions": true])
        let app = XCUIApplication()
        app.launch()
        defer { app.terminate() }
        let project = row("project-atlas", in: app)
        XCTAssertTrue(project.waitForExistence(timeout: 15))
        project.tap()
        XCTAssertTrue(row("session-atlas-session", in: app).waitForExistence(timeout: 10))
        let older = row("session-atlas-older", in: app)
        XCTAssertFalse(older.exists)
        let search = app.searchFields.firstMatch
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        search.tap()
        search.typeText("Older pagination")
        let more = app.buttons["load-more"]
        XCTAssertTrue(more.waitForExistence(timeout: 5))
        XCTAssertTrue(more.isHittable, "Empty search must not cover the paging control")
        more.tap()
        waitDisabled(more)
        XCTAssertTrue(older.waitForExistence(timeout: 10))
        XCTAssertTrue(older.isHittable)
        XCTAssertFalse(row("session-atlas-session", in: app).exists, "Search query must survive append")
    }

    private func waitDisabled(_ button: XCUIElement) {
        let disabled = XCTNSPredicateExpectation(predicate: NSPredicate(format: "enabled == false"), object: button)
        XCTAssertEqual(XCTWaiter.wait(for: [disabled], timeout: 1.5), .completed)
    }

    private func row(_ identifier: String, in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(identifier: identifier).firstMatch
    }

    private func reset(_ options: [String: Bool]) {
        var request = URLRequest(url: URL(string: "http://127.0.0.1:SAM_TEST_PORT/fixture/reset")!)
        request.httpMethod = "POST"
        request.httpBody = try! JSONSerialization.data(withJSONObject: options)
        let done = expectation(description: "Reset pagination fixture")
        URLSession.shared.dataTask(with: request) { _, response, error in
            XCTAssertNil(error)
            XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
            done.fulfill()
        }.resume()
        wait(for: [done], timeout: 5)
    }
}
