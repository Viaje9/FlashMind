#if DEBUG
import XCTest
@testable import FlashMind

final class PreviewTests: XCTestCase {
    func testPreviewUsesBothDirectionsAndRequeuesForgottenCard() throws {
        var sample = PreviewStudy()
        let deck = sample.deck
        let first = try XCTUnwrap(sample.queue.current)
        XCTAssertEqual(deck.pending, sample.queue.cards.count)
        XCTAssertEqual(first.direction, .forward)
        sample.submit(.known)
        XCTAssertEqual(sample.queue.completed, 0)
        sample.queue.reveal()
        sample.submit(.unknown)
        XCTAssertEqual(sample.queue.retryCount, 1)
        XCTAssertEqual(sample.deck.pending, deck.pending)
        XCTAssertEqual(sample.queue.current?.direction, .reverse)
        XCTAssertEqual(sample.queue.current?.question, "登機證")
        XCTAssertFalse(sample.queue.revealed)
        for _ in 1..<deck.pending {
            sample.queue.reveal()
            sample.submit(.known)
        }
        XCTAssertEqual(sample.queue.current?.key, first.key)
        XCTAssertEqual(sample.deck.pending, 1)
        XCTAssertTrue(sample.queue.retrying)
        sample.queue.reveal()
        sample.submit(.unfamiliar)
        XCTAssertNil(sample.queue.current)
        XCTAssertEqual(sample.deck.pending, 0)
        XCTAssertEqual(sample.deck.studied, deck.studied + deck.pending)
        XCTAssertEqual(sample.queue.count(.unknown), 1)
        XCTAssertEqual(sample.queue.count(.unfamiliar), 1)
    }

    func testRestartRestoresIndependentCardsAndStats() {
        var sample = PreviewStudy()
        let start = sample.deck
        sample.queue.reveal()
        sample.submit(.known)
        XCTAssertEqual(sample.deck.pending, start.pending - 1)
        XCTAssertEqual(sample.deck.studied, start.studied + 1)
        let reset = PreviewStudy()
        XCTAssertEqual(reset.deck.pending, start.pending)
        XCTAssertEqual(reset.deck.studied, start.studied)
        XCTAssertEqual(reset.queue.count(.known), 0)
        XCTAssertEqual(reset.queue.current?.question, "itinerary")
        XCTAssertFalse(reset.queue.revealed)
    }
}
#endif
