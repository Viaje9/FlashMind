import XCTest
import CryptoKit
@testable import FlashMind

private final class StubProtocol: URLProtocol {
    static var reply: ((URLRequest) throws -> (Int, Data, String?))?
    static func configuration() -> URLSessionConfiguration {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [StubProtocol.self]
        return config
    }

    static func body(_ request: URLRequest) throws -> [String: Any] {
        var data = request.httpBody ?? Data()
        if data.isEmpty, let stream = request.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var buffer = [UInt8](repeating: 0, count: 512)
            while true {
                let count = stream.read(&buffer, maxLength: 512)
                if count <= 0 { break }
                data.append(contentsOf: buffer.prefix(count))
            }
        }
        return try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        do {
            let action = try XCTUnwrap(Self.reply)
            let (status, data, cookie) = try action(request)
            var headers = ["Content-Type": "application/json"]
            headers["Set-Cookie"] = cookie
            let response = try XCTUnwrap(HTTPURLResponse(url: try XCTUnwrap(request.url), statusCode: status,
                                                         httpVersion: "HTTP/1.1", headerFields: headers))
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch { client?.urlProtocol(self, didFailWithError: error) }
    }

    override func stopLoading() {}
}

private final class TestVault: SessionStorage {
    var saved: SessionCookie?
    func read() throws -> SessionCookie? { saved }
    func save(_ cookie: SessionCookie) throws { saved = cookie }
    func remove() throws { saved = nil }
}

final class AuthenticationTests: XCTestCase {
    @MainActor
    func testPairingBindsApprovalToOneOriginAndAccount() async throws {
        let vault = TestVault()
        let session = Session(host: "flashmind.example", storage: { _ in vault }, configuration: StubProtocol.configuration)
        defer { StubProtocol.reply = nil; session.cancelPairing() }
        let id = UUID().uuidString
        let user = try fixture("me", Account.self)
        let me = try responseData("me")
        let ticket: (String) -> Data = { host in
            Data("""
            {"data":{"authorizationId":"\(id)","pairingCode":"0123456789","verificationUrl":"https://\(host)/cli-login?authorization=\(id)","expiresAt":"\(PracticeClock.timestamp(Date().addingTimeInterval(300)))","pollIntervalMs":1500}}
            """.utf8)
        }
        StubProtocol.reply = { _ in (201, ticket("other.example"), nil) }
        await session.startPairing(remember: true)
        XCTAssertNil(session.pairing)
        XCTAssertNil(session.workspace)
        XCTAssertNil(vault.saved)

        let secret = UUID().uuidString
        var digest: String?
        StubProtocol.reply = { request in
            let path = try XCTUnwrap(request.url?.path)
            switch path {
            case "/api/auth/cli/authorizations":
                digest = try StubProtocol.body(request)["verifierHash"] as? String
                XCTAssertEqual(digest?.count, 64)
                return (201, ticket("flashmind.example"), nil)
            case "/api/auth/cli/authorizations/\(id)/exchange":
                let verifier = try XCTUnwrap(StubProtocol.body(request)["verifier"] as? String)
                XCTAssertEqual(verifier.count, 64)
                let proof = SHA256.hash(data: Data(verifier.utf8)).map { String(format: "%02x", $0) }.joined()
                XCTAssertEqual(proof, digest)
                let result = Data(#"{"data":{"status":"approved","userId":"\#(user.id)"}}"#.utf8)
                return (200, result, "session=\(secret); Path=/; Secure; HttpOnly; Max-Age=600")
            case "/api/auth/me":
                XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), "session=\(secret)")
                return (200, me, nil)
            default: throw URLError(.badURL)
            }
        }
        await session.startPairing(remember: true)
        XCTAssertEqual(session.pairing?.id, id)
        for _ in 0..<100 {
            if session.pairing == nil { break }
            try await Task.sleep(for: .milliseconds(50))
        }
        XCTAssertEqual(session.workspace?.user.id, user.id)
        XCTAssertEqual(vault.saved?.value, secret)
        XCTAssertNil(session.pairing)
    }

    @MainActor
    func testOfflineRestoreCanRetryWithoutEnteringPassword() async throws {
        let site = try WorkerSite("https://flashmind.example")
        let vault = TestVault()
        let url = try site.url("auth/login")
        vault.saved = try SessionCookie(header: "session=opaque; Secure; HttpOnly; Path=/; Max-Age=600", url: url)
        let session = Session(host: "flashmind.example", storage: { _ in vault }, configuration: StubProtocol.configuration)
        defer { StubProtocol.reply = nil }
        StubProtocol.reply = { _ in throw URLError(.notConnectedToInternet) }
        await session.restore()
        XCTAssertTrue(session.canRetryRestore)
        XCTAssertNil(session.workspace)
        XCTAssertNotNil(vault.saved)
        let me = try responseData("me")
        StubProtocol.reply = { request in
            XCTAssertEqual(request.url?.path, "/api/auth/me")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), "session=opaque")
            return (200, me, nil)
        }
        await session.restore()
        XCTAssertNotNil(session.workspace)
        XCTAssertFalse(session.canRetryRestore)
    }

    @MainActor
    func testPracticeOptInsAreIsolatedAndOnlyTranslateNewAnswers() async throws {
        let suite = UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite); StubProtocol.reply = nil }
        let api = WorkerClient(site: try WorkerSite("https://flashmind.example"), configuration: StubProtocol.configuration())
        let account = Account(id: UUID().uuidString, email: "a@example.invalid", primaryProvider: "email")
        let other = Account(id: UUID().uuidString, email: "b@example.invalid", primaryProvider: "email")
        let workspace = Workspace(user: account, api: api, defaults: defaults)
        workspace.saveAudio = true
        workspace.autoMemory = true
        workspace.autoTranslate = true
        let previousChatID = UUID().uuidString
        workspace.collectionChatID = previousChatID
        let second = Workspace(user: other, api: api, defaults: defaults)
        XCTAssertNil(second.collectionChatID)
        XCTAssertEqual(Workspace(user: account, api: api, defaults: defaults).collectionChatID, previousChatID)
        XCTAssertFalse(second.saveAudio)
        XCTAssertFalse(second.autoMemory)
        XCTAssertFalse(second.autoTranslate)
        XCTAssertTrue(Workspace(user: account, api: api, defaults: defaults).autoTranslate)

        let session = PracticeSession(id: UUID().uuidString, clientSessionId: UUID().uuidString,
                                      source: "APP", title: "練習", startedAt: PracticeClock.timestamp(),
                                      endedAt: nil, summary: nil, revision: 0, messageCount: 0, reviewed: false)
        defer { try? workspace.disk.remove(session.id) }
        let sessionData = try responseData("session")
        var response = try XCTUnwrap(JSONSerialization.jsonObject(with: sessionData) as? [String: Any])
        var updated = try XCTUnwrap(response["data"] as? [String: Any])
        updated["id"] = session.id
        updated["clientSessionId"] = session.clientSessionId
        response["data"] = updated
        let result = try JSONSerialization.data(withJSONObject: response)
        StubProtocol.reply = { request in
            let path = try XCTUnwrap(request.url?.path)
            switch path {
            case "/api/speaking/chat":
                return (201, Data(#"{"data":{"reply":"I like spring."}}"#.utf8), nil)
            case "/api/speaking/translate":
                XCTAssertEqual(try StubProtocol.body(request)["text"] as? String, "I like spring.")
                return (201, Data(#"{"data":{"translatedText":"我喜歡春天。"}} "#.utf8), nil)
            case "/api/speaking/sessions/\(session.id)/messages":
                let messages = try XCTUnwrap(StubProtocol.body(request)["messages"] as? [[String: Any]])
                XCTAssertNil(messages.first?["translatedText"])
                XCTAssertEqual(messages.last?["translatedText"] as? String, "我喜歡春天。")
                return (200, result, nil)
            default: throw URLError(.unsupportedURL)
            }
        }
        let log = PracticeLog(session, workspace: workspace)
        let ok = await log.textTurn("What is your favorite season?", prompt: "")
        XCTAssertTrue(ok)
        XCTAssertFalse(log.waiting)
        XCTAssertEqual(log.messages.last?.translatedText, "我喜歡春天。")
        XCTAssertTrue(try workspace.disk.read(session.id).messages.isEmpty)
    }

    func testCookieRequiresSecureHTTPOnlyAndCorrectDomain() throws {
        let url = try WorkerSite("https://flashmind.example").url("auth/login")
        let cookie = "session=opaque; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=86400"
        XCTAssertEqual(try SessionCookie(header: cookie, url: url).header, "session=opaque")
        for invalid in ["session=bad; Path=/; Max-Age=60", cookie + "; Domain=unrelated.example",
                        "session=bad; Secure; HttpOnly; Max-Age=0; Path=/"] {
            XCTAssertThrowsError(try SessionCookie(header: invalid, url: url))
        }
    }

    @MainActor
    func testWorkerLoginReviewAndExpiration() async throws {
        let vault = TestVault()
        let session = Session(host: "flashmind.example", storage: { _ in vault }, configuration: StubProtocol.configuration)
        defer { StubProtocol.reply = nil }
        let fixtureKeys = ["me", "deckList", "study", "review", "unauthorized"]
        let data = try Dictionary(uniqueKeysWithValues: fixtureKeys.map { ($0, try responseData($0)) })
        let deck = try fixture("deckList", [Deck].self)[0]
        let user = try fixture("me", Account.self)
        let card = try XCTUnwrap(fixture("study", [StudyCard].self).first)
        let path = "/api/decks/\(deck.id)/study/"
        let opaque = UUID().uuidString
        let password = UUID().uuidString
        StubProtocol.reply = { request in
            XCTAssertEqual(request.url?.host, "flashmind.example")
            if request.url?.path == "/api/auth/login" {
                XCTAssertEqual(request.httpMethod, "POST")
                XCTAssertNil(request.value(forHTTPHeaderField: "Cookie"))
                let body = try StubProtocol.body(request)
                XCTAssertEqual(body["email"] as? String, user.email)
                XCTAssertEqual(body["password"] as? String, password)
                XCTAssertEqual(body["rememberMe"] as? Bool, true)
                return (200, try XCTUnwrap(data["me"]), "session=\(opaque); Path=/; Secure; HttpOnly; Max-Age=86400; SameSite=Strict")
            }
            XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), "session=\(opaque)")
            switch request.url?.path ?? "" {
            case "/api/auth/me":
                return (200, try XCTUnwrap(data["me"]), nil)
            case "/api/decks":
                return (200, try XCTUnwrap(data["deckList"]), nil)
            case path + "cards":
                XCTAssertEqual(request.httpMethod, "GET")
                return (200, try XCTUnwrap(data["study"]), nil)
            case path + "review":
                XCTAssertEqual(request.httpMethod, "POST")
                XCTAssertEqual(request.value(forHTTPHeaderField: "Content-Type"), "application/json")
                let body = try StubProtocol.body(request)
                XCTAssertEqual(body["cardId"] as? String, card.id)
                XCTAssertEqual(body["direction"] as? String, card.direction.rawValue)
                XCTAssertEqual(body["rating"] as? String, "known")
                return (201, try XCTUnwrap(data["review"]), nil)
            case "/api/auth/logout":
                return (204, Data(), nil)
            default: return (401, try XCTUnwrap(data["unauthorized"]), nil)
            }
        }
        await session.restore()
        XCTAssertNil(session.workspace)
        await session.signIn(email: " " + user.email + " ", password: password, remember: true)
        XCTAssertEqual(vault.saved?.value, opaque)
        XCTAssertEqual(session.workspace?.user.id, user.id)
        let restored = Session(host: "flashmind.example", storage: { _ in vault }, configuration: StubProtocol.configuration)
        await restored.restore()
        let workspace = try XCTUnwrap(restored.workspace)
        XCTAssertEqual(workspace.user.id, user.id)
        await workspace.refresh()
        XCTAssertEqual(workspace.decks.first?.id, deck.id)
        let api = workspace.api
        let cards = try await api.studyCards(in: deck.id)
        var queue = ReviewQueue(cards: cards)
        queue.reveal()
        let request = try XCTUnwrap(queue.begin(.known))
        try await api.submitReview(request, in: deck.id)
        queue.confirm(request)
        XCTAssertEqual(queue.completed, 1)
        await session.signOut()
        XCTAssertNil(session.workspace)
        XCTAssertNil(vault.saved)
        StubProtocol.reply = { _ in (401, try XCTUnwrap(data["unauthorized"]), nil) }
        do {
            let _: Account = try await api.get("auth/me")
            XCTFail("已登出的 Cookie 不得取得帳號")
        } catch let error as ErrorEnvelope.Failure {
            XCTAssertEqual(error.code, "UNAUTHORIZED")
        }
        XCTAssertNil(restored.workspace)
        XCTAssertNil(api.credential)
        XCTAssertNotNil(restored.message)
    }

    @MainActor
    func testFailedLoginAndTransientLoginNeverSaveCredentials() async throws {
        let vault = TestVault()
        let session = Session(host: "flashmind.example", storage: { _ in vault }, configuration: StubProtocol.configuration)
        defer { StubProtocol.reply = nil }
        let user = try fixture("me", Account.self)
        let me = try responseData("me")
        let password = UUID().uuidString
        StubProtocol.reply = { _ in (401, Data(#"{"error":{"code":"AUTH_INVALID_CREDENTIALS","message":"登入失敗"}}"#.utf8), nil) }
        await session.signIn(email: user.email, password: password, remember: true)
        XCTAssertNil(session.workspace)
        XCTAssertNil(vault.saved)
        XCTAssertEqual(session.message, "登入失敗")
        StubProtocol.reply = { _ in (200, me, nil) }
        await session.signIn(email: user.email, password: password, remember: true)
        XCTAssertNil(session.workspace)
        XCTAssertNil(vault.saved)
        StubProtocol.reply = { request in
            let body = try StubProtocol.body(request)
            XCTAssertEqual(body["rememberMe"] as? Bool, false)
            return (200, me, "session=\(UUID().uuidString); Path=/; Secure; HttpOnly; Max-Age=86400")
        }
        await session.signIn(email: user.email, password: password, remember: false)
        XCTAssertNotNil(session.workspace)
        XCTAssertNil(vault.saved)
    }

    @MainActor
    func testMismatchedReceiptAndConflictDoNotSilentlyPass() async throws {
        let api = WorkerClient(site: try WorkerSite("https://flashmind.example"), configuration: StubProtocol.configuration())
        defer { StubProtocol.reply = nil; api.invalidate() }
        let result = try responseData("review")
        let deck = try fixture("deckList", [Deck].self)[0]
        let receipt = try fixture("review", ReviewReceipt.self)
        let request = ReviewRequest(cardId: receipt.cardId, rating: .unknown, direction: .reverse)
        StubProtocol.reply = { _ in (201, result, nil) }
        do {
            try await api.submitReview(request, in: deck.id)
            XCTFail("評分不符應視為失敗")
        } catch is AppError {}
        StubProtocol.reply = { _ in (409, Data(#"{"error":{"code":"REVIEW_CONFLICT","message":"請重新載入"}}"#.utf8), nil) }
        do {
            try await api.submitReview(request, in: deck.id)
            XCTFail("不得略過與其他裝置的排程衝突")
        } catch let failure as ErrorEnvelope.Failure {
            XCTAssertEqual(failure.code, "REVIEW_CONFLICT")
        }
    }
}
