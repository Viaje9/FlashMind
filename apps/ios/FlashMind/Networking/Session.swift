import SwiftUI
import CryptoKit

struct Account: Decodable {
    let id, email, primaryProvider: String
}

struct Pairing: Decodable, Identifiable {
    let authorizationId, pairingCode, verificationUrl, expiresAt: String
    let pollIntervalMs: Int
    var id: String { authorizationId }
}

private struct PairingResult: Decodable {
    let status: String
    let userId: String?
}

private struct Credentials: Encodable {
    let email, password: String
    let rememberMe: Bool
}

@MainActor
final class Session: ObservableObject {
    @Published private(set) var workspace: Workspace?
    @Published private(set) var checking: Bool
    @Published private(set) var busy = false
    @Published private(set) var canRetryRestore = false
    var appIsActive = true
    @Published private(set) var pairing: Pairing?
    @Published var message: String?
    @Published var address: String

    private let defaults: UserDefaults
    private let storage: (WorkerSite) -> any SessionStorage
    private let configuration: () -> URLSessionConfiguration
    private var polling: Task<Void, Never>?
    private var candidate: WorkerClient?
    let configured: Bool

    init(defaults: UserDefaults = .standard,
         host: String? = Bundle.main.object(forInfoDictionaryKey: "FlashMindWorkerHost") as? String,
         storage: @escaping (WorkerSite) -> any SessionStorage = { SessionVault(site: $0) },
         configuration: @escaping () -> URLSessionConfiguration = { .ephemeral },
         restoreSession: Bool = true) {
        self.defaults = defaults
        self.storage = storage
        self.configuration = configuration
        checking = restoreSession
        if let host = host?.nonempty {
            address = "https://" + host
            configured = true
        } else {
            address = defaults.string(forKey: "workerOrigin") ?? ""
            configured = false
        }
    }

    func restore() async {
        guard (checking || canRetryRestore), !busy, pairing == nil, workspace == nil else { return }
        busy = true
        canRetryRestore = false
        message = nil
        defer { checking = false; busy = false }
        guard let site = try? WorkerSite(address) else { return }
        do {
            guard let cookie = try storage(site).read() else { return }
            let api = WorkerClient(site: site, credential: cookie, configuration: configuration())
            let user: Account = try await api.get("auth/me")
            connect(user, api: api)
        } catch {
            if let failure = error as? ErrorEnvelope.Failure,
               ["UNAUTHORIZED", "WHITELIST_DENIED"].contains(failure.code) {
                try? storage(site).remove()
            } else {
                canRetryRestore = true
            }
            message = error.displayMessage
        }
    }

    private func connect(_ user: Account, api: WorkerClient) {
        api.onExpired = { [weak self, weak api] in
            guard let self, let api, self.workspace?.api === api else { return }
            try? self.storage(api.site).remove()
            self.disconnect()
            self.message = "登入已失效，請重新登入。"
        }
        if !configured { defaults.set(api.site.origin, forKey: "workerOrigin") }
        canRetryRestore = false
        workspace = Workspace(user: user, api: api, defaults: defaults)
        message = nil
        candidate = nil
        pairing = nil
    }

    private func finish(_ user: Account, api: WorkerClient, remember: Bool) throws {
        guard let cookie = api.credential else { throw AppError("站台未回傳登入 Cookie。") }
        let vault = storage(api.site)
        if remember { try vault.save(cookie) } else { try vault.remove() }
        connect(user, api: api)
    }

    func signIn(email: String, password: String, remember: Bool) async {
        guard !busy, pairing == nil else { return }
        busy = true
        message = nil
        defer { busy = false }
        do {
            let api = WorkerClient(site: try WorkerSite(address), configuration: configuration())
            canRetryRestore = false
            let payload = Credentials(email: email.trimmed, password: password, rememberMe: remember)
            let user: Account = try await api.send("auth/login", payload, acceptSession: true)
            try finish(user, api: api, remember: remember)
        } catch { message = error.displayMessage }
    }

    // 沿用既有的一次性瀏覽器配對。Google 登入只在官方網站進行，App 不接收 Google 權杖。
    func startPairing(remember: Bool) async {
        guard !busy, pairing == nil else { return }
        busy = true
        message = nil
        defer { busy = false }
        do {
            let api = WorkerClient(site: try WorkerSite(address), configuration: configuration())
            canRetryRestore = false
            var rng = SystemRandomNumberGenerator()
            let bytes = (0..<32).map { _ in UInt8.random(in: .min ... .max, using: &rng) }
            let verifier = bytes.map { String(format: "%02x", $0) }.joined()
            let digest = SHA256.hash(data: Data(verifier.utf8)).map { String(format: "%02x", $0) }.joined()
            let ticket: Pairing = try await api.send("auth/cli/authorizations", ["verifierHash": digest])
            guard ticket.verificationUrl == api.site.origin + "/cli-login?authorization=" + ticket.id,
                  UUID(uuidString: ticket.id) != nil else { throw AppError("授權網址與登入站台不符。") }
            address = api.site.origin
            candidate = api
            pairing = ticket
            polling = Task { [weak self] in
                let deadline = ContinuousClock.now.advanced(by: .seconds(300))
                do {
                    while ContinuousClock.now < deadline {
                        try await Task.sleep(for: .milliseconds(max(1500, ticket.pollIntervalMs)))
                        try Task.checkCancellation()
                        guard let self, self.pairing?.id == ticket.id else { return }
                        // 等使用者從瀏覽器回來再兌換一次性授權，避免 App 被系統暫停時遺失回應。
                        guard self.appIsActive else { continue }
                        let result: PairingResult = try await api.send("auth/cli/authorizations/\(ticket.id)/exchange",
                                                                       ["verifier": verifier], acceptSession: true)
                        try Task.checkCancellation()
                        if result.status == "denied" { throw AppError("你已拒絕這次授權。") }
                        if result.status == "approved" {
                            let user: Account = try await api.get("auth/me")
                            try Task.checkCancellation()
                            guard user.id == result.userId else { throw AppError("授權帳號不符。") }
                            try self.finish(user, api: api, remember: remember)
                            return
                        }
                    }
                    throw AppError("配對碼已過期，請重新開始。")
                } catch {
                    guard !Task.isCancelled, self?.pairing?.id == ticket.id else { return }
                    self?.message = error.displayMessage
                    self?.cancelPairing()
                }
            }
        } catch { message = error.displayMessage }
    }

    func cancelPairing() {
        polling?.cancel()
        polling = nil
        candidate?.invalidate()
        candidate = nil
        pairing = nil
    }

    private func disconnect() {
        workspace?.audio.stop()
        workspace?.api.invalidate()
        workspace = nil
    }

    func signOut() async {
        guard let api = workspace?.api, !busy else { return }
        busy = true
        defer { busy = false }
        do {
            try storage(api.site).remove()
            api.onExpired = nil
            do { try await api.logout() }
            catch { message = "已從此裝置登出，伺服器未確認登出。" }
            disconnect()
        } catch { message = error.displayMessage }
    }
}

@MainActor
final class Workspace: ObservableObject {
    let user: Account
    let api: WorkerClient
    let audio = AudioPlayer()
    @Published private(set) var decks: [Deck] = []
    @Published private(set) var deckError: String?
    @Published private(set) var loaded = false
    private var loadID = UUID()

    // 保留錄音和額外傳送文字給 AI 都需要每個帳號各自選擇。
    private let defaults: UserDefaults
    private let settingsKey: String
    @Published var saveAudio: Bool {
        didSet { defaults.set(saveAudio, forKey: settingsKey + "saveAudio") }
    }
    @Published var autoMemory: Bool {
        didSet { defaults.set(autoMemory, forKey: settingsKey + "autoMemory") }
    }
    @Published var autoTranslate: Bool {
        didSet { defaults.set(autoTranslate, forKey: settingsKey + "autoTranslate") }
    }

    var collectionChatID: String? {
        get { defaults.string(forKey: settingsKey + "collectionChatID") }
        set { defaults.set(newValue, forKey: settingsKey + "collectionChatID") }
    }

    init(user: Account, api: WorkerClient, defaults: UserDefaults = .standard) {
        self.user = user
        self.api = api
        self.defaults = defaults
        let key = "FlashMind:" + api.site.origin + ":" + user.id + ":"
        settingsKey = key
        saveAudio = defaults.bool(forKey: key + "saveAudio")
        autoMemory = defaults.bool(forKey: key + "autoMemory")
        autoTranslate = defaults.bool(forKey: key + "autoTranslate")
    }

    func refresh() async {
        let id = UUID()
        loadID = id
        do {
            let result: [Deck] = try await api.get("decks")
            guard loadID == id else { return }
            decks = result
            loaded = true
            deckError = nil
        } catch {
            guard loadID == id, !Task.isCancelled else { return }
            deckError = error.displayMessage
        }
    }
}

extension Workspace {
    var promptKey: String { "speakingPrompt:" + api.site.origin + ":" + user.id }
    var memoryKey: String { "speakingMemory:" + api.site.origin + ":" + user.id }
}
