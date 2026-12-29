import XCTest
@testable import FlashMind

final class StreamTests: XCTestCase {
    func testStreamingHonorsResultEnvelopeAndEscapedLines() throws {
        var parser = StreamParser()
        _ = try parser.consume("event: assistant_delta")
        XCTAssertEqual(try parser.consume(#"data: {"delta":"你好\nHi!"}"#), .delta("你好\nHi!"))
        _ = try parser.consume("event: result")
        let value = try parser.consume(#"data: {"data":{"reply":"Done"}}"#)
        guard case .result(let data) = value else { return XCTFail("遺漏結果") }
        XCTAssertEqual(try JSONDecoder().decode(Envelope<[String: String]>.self, from: data).data["reply"], "Done")
    }

    func testTopicHintsAndCollectionHistory() throws {
        let data = Data(#"{"data":{"suggestions":["I go for a walk.","Can I join you?"]}}"#.utf8)
        let hints = try JSONDecoder().decode(Envelope<TopicHints>.self, from: data)
        XCTAssertEqual(hints.data.suggestions.first, "I go for a walk.")
        let chat = Data(#"{"data":[{"id":"1","role":"user","content":"Hello","intent":null,"candidates":[],"suggestedCards":[]}]}"#.utf8)
        let history = try JSONDecoder().decode(Envelope<[CollectionChatLine]>.self, from: chat)
        XCTAssertEqual(history.data.first?.content, "Hello")
    }

    func testProviderErrorStopsSending() throws {
        var parser = StreamParser()
        _ = try parser.consume("event: error")
        XCTAssertThrowsError(try parser.consume(#"data: {"message":"暫時無法提供服務"}"#))
    }

    func testMixedValidityImportsKeepOriginalRowNumbersAndValidMeanings() throws {
        let words = try ImportTarget.words.parse(Data(#"{"words":[null,{"term":" apple ","zhMeaning":" 蘋果 "},{"term":2},{}]}"#.utf8))
        XCTAssertEqual(words.sample, ["apple · 蘋果"])
        XCTAssertEqual(words.skipped, [1, 3, 4])
        let deck = try fixture("deckList", [Deck].self)[0]
        let json = #"{"cards":[{},{"front":" run ","note":" 跑步 ","meanings":[null,{"zhMeaning":"跑"},{"zhMeaning":""}]},{"front":"go"}]}"#
        let preview = try ImportTarget.cards(deck).parse(Data(json.utf8))
        XCTAssertEqual(preview.skipped, [1, 3])
        guard case .cards(let id, let entries, _) = preview else { return XCTFail("遺漏有效卡片") }
        XCTAssertEqual(id, deck.id)
        XCTAssertEqual(entries.count, 1)
        XCTAssertEqual(entries.first?.note, "跑步")
        XCTAssertEqual(entries.first?.meanings.map(\.zhMeaning), ["跑"])
        XCTAssertEqual(preview.sample, ["run"])
    }

    func testRejectsMalformedImports() throws {
        XCTAssertThrowsError(try ImportTarget.words.parse(Data(#"{"words":[]}"#.utf8)))
        XCTAssertThrowsError(try ImportTarget.words.parse(Data(#"{"words":[{"term":"  ","zhMeaning":"空白"}]}"#.utf8)))
        let words = try ImportTarget.words.parse(Data(#"{"words":[{"term":"walk","zhMeaning":"走"}]}"#.utf8))
        XCTAssertEqual(words.sample, ["walk · 走"])
        let deck = try fixture("deckList", [Deck].self)[0]
        let target = ImportTarget.cards(deck)
        XCTAssertThrowsError(try target.parse(Data(#"{"cards":[{"front":"word","meanings":[]}]}"#.utf8)))
        let preview = try target.parse(Data(#"{"cards":[{"front":" a ","meanings":[{"zhMeaning":"一"}]}]}"#.utf8))
        XCTAssertEqual(preview.sample, ["a"])
    }
}
