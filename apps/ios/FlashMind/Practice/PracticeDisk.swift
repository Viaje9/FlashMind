import Foundation
import CryptoKit

// 原始錄音僅存裝置。以來源、帳號及場次隔離，檔名不直接使用伺服器輸入。
struct PracticeDisk {
    struct Pending: Codable {
        var messages: [PracticeMessage] = []
        var review: ReviewDraft?
    }

    private let directory: URL

    private static func name(_ key: String) -> String {
        SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    init(site: WorkerSite, account: String) {
        let base = URL.applicationSupportDirectory.appending(path: "FlashMind", directoryHint: .isDirectory)
        directory = base.appending(path: Self.name(site.origin + "\n" + account), directoryHint: .isDirectory)
    }

    private func folder(_ id: String) -> URL {
        directory.appending(path: Self.name(id), directoryHint: .isDirectory)
    }

    private func write(_ data: Data, _ url: URL) throws {
        var parent = url.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: parent, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try parent.setResourceValues(values)
        try data.write(to: url, options: [.atomic, .completeFileProtection])
    }

    func read(_ session: String) throws -> Pending {
        let url = folder(session).appending(path: "pending.json")
        guard FileManager.default.fileExists(atPath: url.path) else { return Pending() }
        return try JSONDecoder().decode(Pending.self, from: Data(contentsOf: url))
    }

    func save(_ pending: Pending, session: String) throws {
        let url = folder(session).appending(path: "pending.json")
        if pending.messages.isEmpty && pending.review == nil {
            if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
        } else {
            try write(JSONEncoder().encode(pending), url)
        }
    }

    func audioURL(_ message: String, session: String) -> URL {
        folder(session).appending(path: Self.name(message) + ".wav")
    }

    func saveAudio(_ data: Data, message: String, session: String) throws {
        try write(data, audioURL(message, session: session))
    }

    func remove(_ id: String) throws {
        let url = folder(id)
        if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
    }

    func clearAudio() throws {
        guard FileManager.default.fileExists(atPath: directory.path) else { return }
        for subdir in try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil) {
            let files = try FileManager.default.contentsOfDirectory(at: subdir, includingPropertiesForKeys: nil)
            for file in files where file.pathExtension == "wav" { try FileManager.default.removeItem(at: file) }
        }
    }
}

extension Workspace {
    var disk: PracticeDisk { PracticeDisk(site: api.site, account: user.id) }
}
