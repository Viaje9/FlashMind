import XCTest
@testable import FlashMind

final class StudyTests: XCTestCase {
    func testTodayCapsEachDirectionPoolByRemainingAllowance() throws {
        let deck: Deck = try fixture("deckList", [Deck].self)[0]
        XCTAssertEqual(deck.totalCount, 1)
        XCTAssertEqual(deck.newCount, 2)
        XCTAssertEqual(deck.pending, 2)
        XCTAssertEqual(Deck.remaining(count: 35, limit: 20, studied: 17), 3)
        XCTAssertEqual(Deck.remaining(count: 35, limit: 20, studied: 30), 0)
        XCTAssertEqual(Deck.remaining(count: 4, limit: 100, studied: 2), 4)
    }

    func testReverseUsesSameCardIDAndDoesNotRevealEnglish() throws {
        let cards = try fixture("study", [StudyCard].self)
        let forward = try XCTUnwrap(cards.first { $0.direction == .forward })
        let reverse = try XCTUnwrap(cards.first { $0.direction == .reverse })
        XCTAssertEqual(forward.id, reverse.id)
        XCTAssertNotEqual(forward.key, reverse.key)
        XCTAssertEqual(forward.question, "spring")
        XCTAssertEqual(reverse.question, "春天；泉水")
        XCTAssertEqual(reverse.answer, "spring")
        let payload = ReviewRequest(cardId: reverse.id, rating: .unfamiliar, direction: reverse.direction)
        let body = try JSONDecoder().decode([String: String].self, from: JSONEncoder().encode(payload))
        XCTAssertEqual(body, ["cardId": reverse.id, "direction": "REVERSE", "rating": "unfamiliar"])
    }

    func testQueueOnlyAdvancesOnceForConfirmedAnswer() throws {
        var queue = ReviewQueue(cards: try fixture("study", [StudyCard].self))
        XCTAssertNil(queue.begin(.known))
        queue.reveal()
        let first = try XCTUnwrap(queue.begin(.known))
        XCTAssertNil(queue.begin(.unknown))
        XCTAssertEqual(queue.completed, 0)
        queue.fail()
        XCTAssertEqual(queue.completed, 0)
        XCTAssertTrue(queue.revealed)
        XCTAssertNotNil(queue.begin(.known))
        queue.confirm(first)
        queue.confirm(first)
        XCTAssertEqual(queue.completed, 1)
        XCTAssertFalse(queue.revealed)
        XCTAssertEqual(queue.count(.known), 1)
        queue.reveal()
        let second = try XCTUnwrap(queue.begin(.unknown))
        queue.confirm(first)
        XCTAssertEqual(queue.completed, 1)
        queue.confirm(second)
        XCTAssertEqual(queue.current?.id, second.cardId)
        XCTAssertEqual(queue.current?.direction, second.direction)
        XCTAssertTrue(queue.retrying)
        queue.reveal()
        let retry = try XCTUnwrap(queue.begin(.unfamiliar))
        queue.confirm(retry)
        XCTAssertNil(queue.current)
        XCTAssertEqual(queue.count(.unknown), 1)
        XCTAssertNil(queue.begin(.known))
    }

    func testSwipeThresholdsDoNotScoreSmallOrAmbiguousDrags() {
        XCTAssertNil(Rating.swipe(x: 30, y: 0))
        XCTAssertNil(Rating.swipe(x: 105, y: 95))
        XCTAssertNil(Rating.swipe(x: 0, y: 150))
        XCTAssertEqual(Rating.swipe(x: -125, y: 22), .unknown)
        XCTAssertEqual(Rating.swipe(x: 125, y: -30), .known)
        XCTAssertEqual(Rating.swipe(x: 0, y: -140), .unfamiliar)
        XCTAssertNil(Rating.swipe(x: 0, y: -180, inScrollView: true))
        XCTAssertEqual(Rating.swipe(x: -150, y: -20, inScrollView: true), .unknown)
    }

    func testFilteringUsesDirectionAndDueDatesIndependently() throws {
        let rows = try fixture("listCards", [CardRow].self)
        let value = CardFilter(status: "NEW", direction: .reverse, search: "SPRING")
        XCTAssertEqual(rows.filter(value.matches).map(\.direction), [.reverse])
        let soon = CardFilter(status: "12", direction: nil, search: "")
        XCTAssertFalse(rows.contains(where: soon.matches))
        let row = CardRow(id: "a", cardId: "a", front: "walk", summary: "走路", state: "REVIEW",
                          direction: .forward, due: PracticeClock.timestamp(Date.now.addingTimeInterval(3600)),
                          proficiency: "FAIR")
        XCTAssertTrue(soon.matches(row))
        XCTAssertTrue(CardFilter(status: "FAIR", direction: .forward, search: "走").matches(row))
    }

    func testDeckLimitsAndSteps() {
        var settings = DeckSettings()
        XCTAssertFalse(settings.isValid)
        settings.name = "旅行"
        XCTAssertTrue(settings.isValid)
        settings.learningSteps = "1m, 2h, 3d"
        XCTAssertTrue(settings.isValid)
        for steps in ["0m", "", "1s", "1m,", "10 m", "-1h"] {
            settings.learningSteps = steps
            XCTAssertFalse(settings.isValid)
        }
        settings.learningSteps = "10m"
        settings.dailyNewCards = 101
        XCTAssertFalse(settings.isValid)
    }

    func testClearingNoteSendsAnExplicitEmptyValue() throws {
        var card = CardDraft()
        card.front = "   spring  "
        XCTAssertFalse(card.isValid)
        card.meanings[0].zhMeaning = "春天"
        XCTAssertTrue(card.isValid)
        let body = try JSONEncoder().encode(card.cleaned)
        let json = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
        XCTAssertEqual(json["note"] as? String, "")
        XCTAssertEqual(json["front"] as? String, "spring")
        XCTAssertNil(json["id"])
    }
}

func fixture<T: Decodable>(_ key: String, _ type: T.Type) throws -> T {
    try JSONDecoder().decode(Envelope<T>.self, from: responseData(key)).data
}

func responseData(_ key: String) throws -> Data {
    let url = try XCTUnwrap(Bundle(for: StudyTests.self).url(forResource: "Worker", withExtension: "json"))
    let object = try JSONSerialization.jsonObject(with: Data(contentsOf: url))
    let fixtures = try XCTUnwrap(object as? [String: Any])
    return try JSONSerialization.data(withJSONObject: XCTUnwrap(fixtures[key]))
}
