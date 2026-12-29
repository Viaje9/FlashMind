import XCTest
@testable import FlashMind

final class WorkerTests: XCTestCase {
    func testOnlyTrustedOriginAndSafePaths() throws {
        let site = try WorkerSite(" https://flashmind.example/api/ ")
        XCTAssertEqual(site.origin, "https://flashmind.example")
        let path = try site.url("collections", query: ["q": "take & learn", "cursor": "a_b-9"])
        let parts = try XCTUnwrap(URLComponents(url: path, resolvingAgainstBaseURL: false))
        XCTAssertEqual(parts.path, "/api/collections")
        XCTAssertEqual(parts.queryItems?.first { $0.name == "q" }?.value, "take & learn")
        XCTAssertThrowsError(try site.url("../login"))
        XCTAssertThrowsError(try site.url("https://elsewhere.example"))
        for value in ["http://bad.example", "https://a:b@bad.example", "https://a.com/?t=1",
                      "https://a.com/#abc", "https://a.com/test", ""] {
            XCTAssertThrowsError(try WorkerSite(value))
        }
    }

    func testResponsesFromWorker() throws {
        XCTAssertEqual(try fixture("me", Account.self).primaryProvider, "email")
        XCTAssertTrue(try fixture("deck", DeckSettings.self).enableReverse)
        XCTAssertEqual(try fixture("listCards", [CardRow].self).count, 2)
        XCTAssertEqual(try fixture("card", CardDraft.self).meanings.count, 2)
        XCTAssertEqual(try fixture("review", ReviewReceipt.self).rating, .known)
        XCTAssertEqual(try fixture("words", [TargetWord].self).first?.status, "UNSEEN")
        XCTAssertEqual(try fixture("collections", [SavedExpression].self).first?.kind, .phrase)
        XCTAssertEqual(try fixture("topic", TopicConversation.self).messages.first?.role, "assistant")
        XCTAssertEqual(try fixture("session", PracticeSession.self).revision, 1)
        XCTAssertEqual(try fixture("messages", [PracticeMessage].self).count, 2)
        XCTAssertEqual(try fixture("detail", SessionDetail.self).session.messageCount, 2)
        let error = try JSONDecoder().decode(ErrorEnvelope.self, from: responseData("unauthorized"))
        XCTAssertEqual(error.error.code, "UNAUTHORIZED")
    }

    func testReviewCannotBeSubmittedForDifferentAccount() throws {
        let site = try WorkerSite("https://flashmind.example")
        let context = try fixture("context", PracticeContext.self)
        let session = try fixture("session", PracticeSession.self)
        let messages = try fixture("messages", [PracticeMessage].self)
        let analysis = try fixture("analysis", PracticeAnalysis.self)
        XCTAssertThrowsError(try ReviewDraft(site: site, accountID: "someone-else", context: context,
                                             session: session, messages: messages, analysis: analysis))
        let draft = try ReviewDraft(site: site, accountID: context.userId, context: context,
                                    session: session, messages: messages, analysis: analysis)
        XCTAssertEqual(draft.practice.sourceRef.conversationId, session.clientSessionId)
        XCTAssertEqual(draft.practice.range.lastMessageId, messages.last?.id)
        XCTAssertEqual(draft.result.deckCandidates, [context.targetVocabulary[0].id])
        let expected = try JSONSerialization.jsonObject(with: responseData("reviewDraft")) as? NSDictionary
        let actual = try JSONSerialization.jsonObject(with: JSONEncoder().encode(draft)) as? NSDictionary
        XCTAssertEqual(actual, expected)
    }
}
