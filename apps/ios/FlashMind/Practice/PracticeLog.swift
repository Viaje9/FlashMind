import SwiftUI

@MainActor
final class PracticeLog: ObservableObject {
    @Published private(set) var session: PracticeSession
    @Published private(set) var messages: [PracticeMessage] = []
    @Published private(set) var result: PracticeResult?
    @Published private(set) var previous: [SessionDetail.LegacySummary] = []
    @Published private(set) var pending = PracticeDisk.Pending()
    @Published private(set) var loaded = false
    @Published private(set) var busy = false
    @Published var error: String?
    @Published var reviewPresented = false

    private let workspace: Workspace
    private var api: WorkerClient { workspace.api }
    private var disk: PracticeDisk { workspace.disk }
    private var userID: String { workspace.user.id }
    var waiting: Bool { !pending.messages.isEmpty }
    var editable: Bool { session.editable && result == nil && pending.review == nil }

    init(_ original: PracticeSession, workspace: Workspace) {
        session = original
        self.workspace = workspace
    }

    func load() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            pending = try disk.read(session.id)
            try await refresh()
            loaded = true
        } catch { self.error = error.displayMessage }
    }

    private func refresh() async throws {
        let detail: SessionDetail = try await api.get("speaking/sessions/\(session.id)")
        let rows = try await api.practiceMessages(session.id)
        guard rows.count == detail.session.messageCount else {
            throw AppError("口說紀錄已更新，請重新載入。")
        }
        session = detail.session
        result = detail.review
        previous = detail.legacySummaries
        let saved = Set(rows.map(\.id))
        pending.messages.removeAll { saved.contains($0.id) }
        if result != nil { pending.review = nil }
        messages = rows + pending.messages
        try disk.save(pending, session: session.id)
    }

    private func persist(_ lines: [VoiceLine], saveAudio: Bool) async throws {
        for line in lines {
            guard line.text.nonempty != nil || line.audio != nil else { continue }
            var row = PracticeMessage(id: line.id.uuidString, role: line.role, text: line.text,
                                      createdAt: PracticeClock.timestamp())
            if row.text.nonempty == nil { row.transcriptStatus = "unavailable" }
            if saveAudio, let data = line.audio {
                do {
                    try disk.saveAudio(data, message: row.id, session: session.id)
                    row.hasOriginalAudio = true
                } catch { self.error = "錄音未能保存在這台裝置，仍會同步文字。" }
            }
            pending.messages.append(row)
            messages.append(row)
        }
        try disk.save(pending, session: session.id)
        // 先保留原文，翻譯失敗也要繼續同步。補傳時不重複要求翻譯。
        if workspace.autoTranslate, let last = pending.messages.last, last.role == "assistant",
           let text = last.text.nonempty, text.count <= 4000 {
            do {
                let translation = try await api.translate(text)
                if pending.messages.last?.id == last.id, messages.last?.id == last.id {
                    let local = pending.messages.count - 1
                    let visible = messages.count - 1
                    pending.messages[local].translatedText = translation
                    messages[visible].translatedText = translation
                }
            } catch {
                self.error = "自動翻譯失敗，保留英文原文。" + error.displayMessage
            }
            try disk.save(pending, session: session.id)
        }
        try await sync()
    }

    private func sync() async throws {
        guard let end = pending.messages.last else { return }
        guard session.editable else { throw AppError("此場次已整理，無法補傳新訊息。") }
        let append = MessagesAppend(expectedUserId: userID, revision: session.revision,
                                    messages: pending.messages, endedAt: end.createdAt)
        let updated: PracticeSession = try await api.send("speaking/sessions/\(session.id)/messages", append)
        guard updated.id == session.id, updated.clientSessionId == session.clientSessionId,
              updated.messageCount >= messages.count else {
            throw AppError("伺服器尚未確認這場練習的所有訊息，請重新同步。")
        }
        session = updated
        pending.messages = []
        try disk.save(pending, session: session.id)
    }

    func retry() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            try await refresh()
            try await sync()
        } catch { self.error = error.displayMessage }
    }

    func textTurn(_ text: String, prompt: String) async -> Bool {
        guard !busy, !waiting, editable else { return false }
        busy = true
        defer { busy = false }
        let count = messages.count
        do {
            let history = messages.filter { !$0.text.isEmpty }.suffix(30).map {
                ChatLine(role: $0.role, content: String($0.text.prefix(1000)))
            }
            let body = ChatRequest(message: text, history: history, systemPrompt: prompt.nonempty)
            let answer: ChatReply = try await api.send("speaking/chat", body)
            try await persist([VoiceLine(role: "user", text: text), VoiceLine(role: "assistant", text: answer.reply)],
                              saveAudio: false)
        } catch { self.error = error.displayMessage }
        return messages.count > count
    }

    func voiceTurn(_ lines: [VoiceLine], saveAudio: Bool) async {
        guard !busy, !waiting, editable else { return }
        busy = true
        defer { busy = false }
        do { try await persist(lines, saveAudio: saveAudio) }
        catch { self.error = error.displayMessage }
    }

    func analyze() async {
        guard !busy, !waiting else { return }
        if pending.review != nil { reviewPresented = true; return }
        busy = true
        defer { busy = false }
        do {
            try await refresh()
            guard session.editable, !messages.isEmpty else { return }
            let history = messages.filter { !$0.text.trimmed.isEmpty }.map {
                ["id": $0.id, "role": $0.role, "text": $0.text]
            }
            guard history.contains(where: { $0["role"] == "user" }) else {
                throw AppError("需要至少一則自己的逐字稿才能整理。")
            }
            let analysis: PracticeAnalysis = try await api.send("speaking/summarize", ["history": history])
            let context: PracticeContext = try await api.get("speaking/practice-context")
            pending.review = try ReviewDraft(site: api.site, accountID: userID, context: context,
                                             session: session, messages: messages, analysis: analysis)
            try disk.save(pending, session: session.id)
            reviewPresented = true
        } catch { self.error = error.displayMessage }
    }

    func discardPreview() {
        guard !busy else { return }
        pending.review = nil
        do { try disk.save(pending, session: session.id) } catch { self.error = error.displayMessage }
        reviewPresented = false
    }

    func submitReview() async {
        guard let draft = pending.review, !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let validation: PracticeValidation = try await api.send("speaking/reviews/validate", draft)
            guard validation.valid else {
                throw AppError(validation.errors.first?.message ?? "回顧驗證失敗，請重新整理。")
            }
            let receipt: PracticeReceipt = try await api.send("speaking/reviews", draft)
            guard receipt.sessionId == session.id, ["saved", "alreadySaved"].contains(receipt.status) else {
                throw AppError("未確認回顧的儲存結果。")
            }
            result = draft.result
            pending.review = nil
            reviewPresented = false
            try disk.save(pending, session: session.id)
        } catch { self.error = error.displayMessage }
    }
}
