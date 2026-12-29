import Foundation

struct WorkerSite: Equatable {
    let origin: String

    init(_ value: String) throws {
        let clean = value.trimmed
        guard !clean.contains("\\"), !clean.contains("%"),
              var parts = URLComponents(string: clean),
              parts.scheme?.lowercased() == "https",
              let host = parts.host?.lowercased(), !host.isEmpty,
              parts.user == nil, parts.password == nil, parts.query == nil,
              parts.fragment == nil, ["", "/", "/api", "/api/"].contains(parts.path),
              parts.port == nil || parts.port == 443 else {
            throw AppError("請輸入 FlashMind 的完整 HTTPS 站台網址。")
        }
        parts.scheme = "https"
        parts.host = host
        parts.port = nil
        parts.path = ""
        guard let url = parts.url else { throw AppError("站台網址無效。") }
        origin = url.absoluteString
    }

    func url(_ path: String, query: [String: String] = [:]) throws -> URL {
        let safe = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_"))
        guard path.components(separatedBy: "/").allSatisfy({
            !$0.isEmpty && $0.rangeOfCharacter(from: safe.inverted) == nil
        }), var parts = URLComponents(string: origin) else { throw AppError("API 路徑無效。") }
        parts.path = "/api/" + path
        if !query.isEmpty {
            parts.queryItems = query.sorted { $0.key < $1.key }.map { URLQueryItem(name: $0.key, value: $0.value) }
            // URLComponents 允許保留 +，但 Worker 解析查詢參數時會將它當成空格。
            parts.percentEncodedQuery = parts.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        }
        guard let url = parts.url else { throw AppError("無法建立連線網址。") }
        return url
    }
}

struct AppError: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

struct ErrorEnvelope: Decodable {
    struct Failure: LocalizedError, Decodable {
        let code: String
        let message: String
        var errorDescription: String? { message }
    }
    let error: Failure
}

struct Envelope<T: Decodable>: Decodable {
    let data: T
    let meta: PageInfo?
}

struct PageInfo: Decodable {
    let hasMore: Bool
    let nextCursor: String?
}

struct Identifier: Decodable { let id: String }
struct EmptyBody: Codable {}

extension String {
    var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
    var nonempty: String? { trimmed.isEmpty ? nil : trimmed }
}

extension Error {
    var displayMessage: String {
        if self is DecodingError { return "無法讀取伺服器回應，請確認站台與 App 版本。" }
        if let error = self as? URLError {
            switch error.code {
            case .timedOut: return "連線逾時，請確認網路後再試。"
            case .notConnectedToInternet, .networkConnectionLost: return "網路已中斷，請稍後再試。"
            default: return "無法連線到 FlashMind，請確認網路與站台。"
            }
        }
        return localizedDescription
    }
}

// 包含密碼或 Cookie 的請求不跟隨任何重新導向。
private final class DirectConnection: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

@MainActor
final class WorkerClient {
    let site: WorkerSite
    var onExpired: (() -> Void)?
    private let session: URLSession
    private(set) var credential: SessionCookie?

    init(site: WorkerSite, credential: SessionCookie? = nil, configuration: URLSessionConfiguration = .ephemeral) {
        self.site = site
        self.credential = credential
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        configuration.urlCredentialStorage = nil
        configuration.urlCache = nil
        configuration.timeoutIntervalForRequest = 90
        session = URLSession(configuration: configuration, delegate: DirectConnection(), delegateQueue: nil)
    }

    deinit { session.invalidateAndCancel() }

    func invalidate() {
        credential = nil
        session.invalidateAndCancel()
    }

    private func request(_ path: String, method: String, query: [String: String] = [:], body: Data? = nil) throws -> URLRequest {
        var request = URLRequest(url: try site.url(path, query: query))
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = body
        }
        if let credential {
            request.setValue(credential.header, forHTTPHeaderField: "Cookie")
        }
        return request
    }

    private func execute(_ request: URLRequest, acceptSession: Bool = false) async throws -> Data {
        let (data, raw) = try await session.data(for: request)
        guard let response = raw as? HTTPURLResponse else { throw AppError("站台回應無效。") }
        guard (200...299).contains(response.statusCode) else {
            let failure = try? JSONDecoder().decode(ErrorEnvelope.self, from: data).error
            if credential != nil && (response.statusCode == 401 || failure?.code == "WHITELIST_DENIED") {
                onExpired?()
            }
            if let failure { throw failure }
            throw AppError("FlashMind 暫時無法提供服務（HTTP \(response.statusCode)）。")
        }
        if acceptSession, let header = response.value(forHTTPHeaderField: "Set-Cookie"),
           let url = request.url {
            credential = try SessionCookie(header: header, url: url)
        }
        return data
    }

    func page<T: Decodable>(_ path: String, query: [String: String] = [:]) async throws -> Envelope<T> {
        let data = try await execute(request(path, method: "GET", query: query))
        return try JSONDecoder().decode(Envelope<T>.self, from: data)
    }

    func get<T: Decodable>(_ path: String, query: [String: String] = [:]) async throws -> T {
        let result: Envelope<T> = try await page(path, query: query)
        return result.data
    }

    func send<T: Decodable, Body: Encodable>(_ path: String, _ payload: Body, method: String = "POST",
                                            acceptSession: Bool = false) async throws -> T {
        let data = try await execute(request(path, method: method, body: JSONEncoder().encode(payload)),
                                     acceptSession: acceptSession)
        return try JSONDecoder().decode(Envelope<T>.self, from: data).data
    }

    func delete(_ path: String) async throws {
        _ = try await execute(request(path, method: "DELETE"))
    }

    func logout() async throws {
        var req = try request("auth/logout", method: "POST")
        req.timeoutInterval = 8
        _ = try await execute(req)
    }

    func speech(_ text: String, word: Bool) async throws -> Data {
        var req = try request(word ? "tts/word" : "tts/synthesize", method: "POST",
                              body: JSONEncoder().encode(["text": text]))
        req.setValue("audio/mpeg", forHTTPHeaderField: "Accept")
        return try await execute(req)
    }

    func realtime() throws -> URLSessionWebSocketTask {
        guard credential != nil else { throw AppError("請重新登入。") }
        var req = try request("speaking/realtime", method: "GET")
        var parts = URLComponents(url: try site.url("speaking/realtime"), resolvingAgainstBaseURL: false)
        parts?.scheme = "wss"
        guard let url = parts?.url else { throw AppError("語音連線網址無效。") }
        req.url = url
        req.setValue(site.origin, forHTTPHeaderField: "Origin")
        return session.webSocketTask(with: req)
    }
}

// Hono 的 streamSSE 每個事件只傳一行 JSON。只有 result 是可提交的最終結果。
struct StreamParser {
    enum Output: Equatable { case delta(String), result(Data) }
    private var event = ""

    mutating func consume(_ line: String) throws -> Output? {
        if line.hasPrefix("event:") { event = String(line.dropFirst(6)).trimmed }
        guard line.hasPrefix("data:") else { return nil }
        defer { event = "" }
        let data = Data(line.dropFirst(5).utf8)
        switch event {
        case "assistant_delta":
            let fragment = try JSONDecoder().decode([String: String].self, from: data)
            return .delta(fragment["delta"] ?? "")
        case "result": return .result(data)
        case "error":
            let failure = try? JSONDecoder().decode([String: String].self, from: data)
            throw AppError(failure?["message"] ?? "無法取得 AI 回覆。")
        default: return nil
        }
    }
}

extension WorkerClient {
    func stream<T: Decodable, Body: Encodable>(_ path: String, _ payload: Body,
                                              onDelta: (String) -> Void) async throws -> T {
        var req = try request(path, method: "POST", body: JSONEncoder().encode(payload))
        req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        let (bytes, raw) = try await session.bytes(for: req)
        guard let response = raw as? HTTPURLResponse else { throw AppError("無法建立串流。") }
        if !(200...299).contains(response.statusCode) {
            var data = Data()
            for try await byte in bytes {
                if data.count >= 8192 { break }
                data.append(byte)
            }
            let failure = try? JSONDecoder().decode(ErrorEnvelope.self, from: data).error
            if response.statusCode == 401 || failure?.code == "WHITELIST_DENIED" { onExpired?() }
            if let failure { throw failure }
            throw AppError("伺服器拒絕這次連線。")
        }
        var parser = StreamParser()
        for try await line in bytes.lines {
            try Task.checkCancellation()
            switch try parser.consume(line) {
            case .delta(let text): onDelta(text)
            case .result(let data): return try JSONDecoder().decode(Envelope<T>.self, from: data).data
            case nil: continue
            }
        }
        throw AppError("回覆中斷，請重新讀取對話。")
    }
}
