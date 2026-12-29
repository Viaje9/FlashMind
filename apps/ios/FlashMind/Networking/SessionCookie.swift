import Foundation
import Security

struct SessionCookie: Codable {
    let value: String
    let expires: Date
    var header: String { "session=" + value }

    init(header: String, url: URL) throws {
        let cookies = HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": header], for: url)
        let now = Date()
        let maxAge = header.components(separatedBy: ";").compactMap { attribute -> TimeInterval? in
            let parts = attribute.split(separator: "=", maxSplits: 1)
            guard parts.count == 2, String(parts[0]).trimmed.lowercased() == "max-age" else { return nil }
            return TimeInterval(String(parts[1]).trimmed)
        }.first
        guard url.scheme?.lowercased() == "https",
              let cookie = cookies.first(where: { $0.name == "session" }),
              cookie.isHTTPOnly, cookie.isSecure, cookie.path == "/",
              cookie.domain.caseInsensitiveCompare(url.host ?? "") == .orderedSame,
              !cookie.value.isEmpty,
              let expiry = maxAge.map({ now.addingTimeInterval($0) }) ?? cookie.expiresDate,
              expiry > now else {
            throw AppError("未取得有效的登入 Cookie，請確認站台設定。")
        }
        value = cookie.value
        expires = expiry
    }
}

protocol SessionStorage {
    func read() throws -> SessionCookie?
    func save(_ cookie: SessionCookie) throws
    func remove() throws
}

// 每個 Worker 來源各自儲存，只允許本機解鎖時存取。密碼不落地。
struct SessionVault: SessionStorage {
    let site: WorkerSite
    private var query: [String: Any] {
        [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "FlashMind.WorkerSession",
         kSecAttrAccount as String: site.origin]
    }

    func read() throws -> SessionCookie? {
        var attributes = query
        attributes[kSecReturnData as String] = true
        var result: CFTypeRef?
        let status = SecItemCopyMatching(attributes as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = result as? Data else {
            throw AppError("無法讀取鑰匙圈，請解鎖裝置後重試。")
        }
        let cookie = try JSONDecoder().decode(SessionCookie.self, from: data)
        guard cookie.expires > Date() else { try remove(); return nil }
        return cookie
    }

    func save(_ cookie: SessionCookie) throws {
        var attributes = query
        attributes[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        attributes[kSecValueData as String] = try JSONEncoder().encode(cookie)
        try remove()
        guard SecItemAdd(attributes as CFDictionary, nil) == errSecSuccess else {
            throw AppError("無法將登入狀態儲存至鑰匙圈。")
        }
    }

    func remove() throws {
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else {
            throw AppError("無法清除鑰匙圈，請解鎖裝置後重試。")
        }
    }
}
