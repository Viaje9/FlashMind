import SwiftUI
import UIKit
import UniformTypeIdentifiers

struct DeckArchive: Codable {
    struct Card: Codable {
        struct Entry: Codable {
            let zhMeaning: String
            let enExample, zhExample: String?
            let sortOrder: Int
        }
        let front: String
        let note: String?
        let meanings: [Entry]
    }
    let version: Int
    let name: String
    let dailyNewCards, dailyReviewCards, dailyResetHour, maximumInterval: Int
    let learningSteps, relearningSteps: String
    let requestRetention: Double
    let enableReverse: Bool
    let cards: [Card]
}

struct ArchiveDocument: FileDocument {
    static var readableContentTypes: [UTType] { [.json] }
    let backup: DeckArchive

    init(_ backup: DeckArchive) { self.backup = backup }

    init(configuration: ReadConfiguration) throws {
        guard let data = configuration.file.regularFileContents else { throw CocoaError(.fileReadCorruptFile) }
        backup = try JSONDecoder().decode(DeckArchive.self, from: data)
    }

    func fileWrapper(configuration: WriteConfiguration) throws -> FileWrapper {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        return FileWrapper(regularFileWithContents: try encoder.encode(backup))
    }
}

struct WordInput: Codable {
    var term, zhMeaning: String
}

struct WordImportResult: Decodable {
    let added, alreadyInTargets, alreadyInCards: Int
    var message: String { "新增 \(added) 筆，已在清單 \(alreadyInTargets) 筆，已在牌組 \(alreadyInCards) 筆。" }
}

enum ImportTarget {
    case deck, cards(Deck), words

    var title: String {
        switch self {
        case .deck: return "匯入牌組"
        case .cards: return "匯入卡片"
        case .words: return "匯入目標單字"
        }
    }
    var hint: String {
        switch self {
        case .deck: return "請選擇 FlashMind 匯出的第 1 版牌組 JSON。會建立新牌組，不會覆蓋既有資料。"
        case .cards(let deck): return "將卡片加到「\(deck.name)」。JSON 的 cards 陣列需包含 front 及 meanings，釋義需有 zhMeaning。"
        case .words: return "請選擇包含 words 陣列的 JSON，每筆需有 term 與 zhMeaning。"
        }
    }

    func parse(_ data: Data) throws -> ImportPreview {
        let decoder = JSONDecoder()
        let limit = 1024 * 1024
        switch self {
        case .deck:
            guard data.count <= 16 * limit else { throw AppError("牌組上限為 16 MiB。") }
            let archive = try decoder.decode(DeckArchive.self, from: data)
            guard archive.version == 1, archive.name.nonempty != nil, archive.cards.count <= 10000 else {
                throw AppError("只支援第 1 版牌組，最多 10,000 張卡片。")
            }
            return .deck(archive)
        case .cards(let deck):
            guard data.count <= 16 * limit else { throw AppError("卡片上限為 16 MiB。") }
            let rows = try Self.rows(in: data, key: "cards")
            var skipped: [Int] = []
            var cards: [CardDraft] = []
            for (index, row) in rows.enumerated() {
                guard let card = row as? [String: Any], let front = (card["front"] as? String)?.nonempty,
                      let entries = card["meanings"] as? [Any] else {
                    skipped.append(index + 1)
                    continue
                }
                let meanings = entries.compactMap { entry -> Meaning? in
                    guard let item = entry as? [String: Any], let zh = (item["zhMeaning"] as? String)?.nonempty else { return nil }
                    return Meaning(zhMeaning: zh, enExample: (item["enExample"] as? String)?.nonempty,
                                   zhExample: (item["zhExample"] as? String)?.nonempty)
                }
                guard !meanings.isEmpty else { skipped.append(index + 1); continue }
                cards.append(CardDraft(front: front, note: (card["note"] as? String)?.nonempty, meanings: meanings))
            }
            guard !cards.isEmpty else { throw AppError("找不到同時有正面和有效中文釋義的卡片。") }
            return .cards(deck.id, cards, skipped)
        case .words:
            guard data.count <= 2 * limit else { throw AppError("目標單字上限為 2 MiB。") }
            let rows = try Self.rows(in: data, key: "words")
            var skipped: [Int] = []
            var words: [WordInput] = []
            for (index, row) in rows.enumerated() {
                guard let item = row as? [String: Any], let term = (item["term"] as? String)?.nonempty,
                      let zh = (item["zhMeaning"] as? String)?.nonempty else {
                    skipped.append(index + 1)
                    continue
                }
                words.append(WordInput(term: term, zhMeaning: zh))
            }
            guard !words.isEmpty else { throw AppError("找不到同時有單字和中文解釋的資料。") }
            return .words(words, skipped)
        }
    }

    private static func rows(in data: Data, key: String) throws -> [Any] {
        guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let rows = object[key] as? [Any], !rows.isEmpty else {
            throw AppError("請確認 JSON 格式正確，且 \(key) 陣列裡有資料。")
        }
        return rows
    }

    var example: String? {
        switch self {
        case .deck: return nil
        case .cards: return #"{"cards":[{"front":"run","meanings":[{"zhMeaning":"跑","enExample":"I run every day.","zhExample":"我每天跑步。"}]}]}"#
        case .words: return #"{"words":[{"term":"walk","zhMeaning":"散步"}]}"#
        }
    }
}

enum ImportPreview {
    case deck(DeckArchive), cards(String, [CardDraft], [Int]), words([WordInput], [Int])

    var skipped: [Int] {
        switch self {
        case .deck: return []
        case .cards(_, _, let indices), .words(_, let indices): return indices
        }
    }

    var title: String {
        switch self {
        case .deck(let deck): return "「\(deck.name)」共 \(deck.cards.count) 張卡片"
        case .cards(_, let cards, _): return "共 \(cards.count) 張卡片"
        case .words(let words, _): return "共 \(words.count) 筆單字"
        }
    }

    var sample: [String] {
        switch self {
        case .deck(let deck): return deck.cards.prefix(5).map(\.front)
        case .cards(_, let cards, _): return cards.prefix(5).map(\.front)
        case .words(let words, _): return words.prefix(5).map { $0.term + " · " + $0.zhMeaning }
        }
    }

    @MainActor
    func upload(to api: WorkerClient) async throws -> String {
        switch self {
        case .deck(let deck):
            struct Created: Decodable { let name: String }
            let result: Created = try await api.send("decks/import", deck)
            return "已建立「\(result.name)」。"
        case .cards(let id, let cards, _):
            struct Imported: Decodable { let success, failed: Int }
            let result: Imported = try await api.send("decks/\(id)/cards/import", ["cards": cards])
            return "已匯入 \(result.success) 張，失敗 \(result.failed) 張。"
        case .words(let words, _):
            let result: WordImportResult = try await api.send("target-vocabulary/import", ["words": words])
            return result.message
        }
    }
}

struct ImportView: View {
    let target: ImportTarget
    let onSave: () -> Void
    @EnvironmentObject private var workspace: Workspace
    @Environment(\.dismiss) private var dismiss
    @State private var choosing = false
    @State private var preview: ImportPreview?
    @State private var error: String?
    @State private var message: String?
    @State private var busy = false
    @State private var input = ""

    var body: some View {
        NavigationStack {
            Form {
                if let message {
                    Label(message, systemImage: "checkmark.circle.fill")
                    Button("完成") { dismiss() }
                } else {
                    Section {
                        Button("從檔案選取 JSON", systemImage: "doc.badge.plus") { choosing = true }
                        if preview == nil {
                            if let example = target.example {
                                DisclosureGroup("JSON 範例") {
                                    Text(example).font(.caption.monospaced()).textSelection(.enabled)
                                    Button("複製範例") { UIPasteboard.general.string = example }
                                }
                            }
                            TextField("或貼上 JSON 內容", text: $input, axis: .vertical)
                                .lineLimit(3...7).autocorrectionDisabled().textInputAutocapitalization(.never)
                            Button("檢查內容") { parse(Data(input.utf8)) }.disabled(input.trimmed.isEmpty)
                        }
                    } footer: { Text(target.hint) }
                    if let preview {
                        Section(preview.title) {
                            ForEach(Array(preview.sample.enumerated()), id: \.offset) { Text($0.element) }
                        }
                        if !preview.skipped.isEmpty {
                            let rows = preview.skipped.prefix(20).map { String($0) }.joined(separator: "、")
                            let suffix = preview.skipped.count > 20 ? " 等" : ""
                            Notice(message: "第 \(rows)\(suffix) 共 \(preview.skipped.count) 筆缺少必要欄位，將略過這些資料。")
                        }
                        Button("返回編輯") { self.preview = nil }
                        Button(preview.skipped.isEmpty ? "確認匯入" : "只匯入有效資料") { Task { await submit(preview) } }
                    }
                    if busy { ProgressView() }
                }
            }
            .navigationTitle(target.title).navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("關閉") { dismiss() } } }
            .disabled(busy).interactiveDismissDisabled(busy)
            .fileImporter(isPresented: $choosing, allowedContentTypes: [.json, .plainText]) { result in
                do {
                    let url = try result.get()
                    let access = url.startAccessingSecurityScopedResource()
                    defer { if access { url.stopAccessingSecurityScopedResource() } }
                    let file = try FileHandle(forReadingFrom: url)
                    defer { try? file.close() }
                    parse(try file.read(upToCount: 16 * 1024 * 1024 + 1) ?? Data())
                } catch { self.error = error.displayMessage }
            }
            .failed($error)
        }
    }

    private func parse(_ data: Data) {
        preview = nil
        do { preview = try target.parse(data) }
        catch is DecodingError { self.error = "JSON 格式或欄位不符，請確認檔案類型。" }
        catch { self.error = error.displayMessage }
    }

    private func submit(_ value: ImportPreview) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            message = try await value.upload(to: workspace.api)
            onSave()
        } catch { self.error = error.displayMessage }
    }
}
