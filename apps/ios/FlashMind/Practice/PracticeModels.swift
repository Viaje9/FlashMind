import Foundation

struct PracticeSession: Codable, Identifiable {
    let id, clientSessionId, source, title, startedAt: String
    let endedAt, summary: String?
    let revision, messageCount: Int
    let reviewed: Bool

    var editable: Bool { source == "APP" && !reviewed }
}

struct PracticeMessage: Codable, Identifiable {
    let id, role, text, createdAt: String
    var translatedText: String? = nil
    var hasOriginalAudio = false
    var transcriptStatus = "available"

    var display: String { text.nonempty ?? "（這則訊息沒有逐字稿）" }
}

struct PracticePlan: Codable {
    let topic, speakingGoal: String
    let guidingQuestions, recallTargets: [String]
}

struct PracticeContext: Decodable {
    struct Previous: Codable { let title, summary: String }
    let userId, vocabularyVersion: String
    let vocabularyCount: Int
    let targetVocabulary: [TargetWord]
    let lastPractice: Previous?
    let nextPractice: PracticePlan?
}

struct PracticeUse: Codable, Identifiable {
    struct Evidence: Codable { let messageId, quote: String }
    let targetVocabularyId, term, expressionContext, naturalSentence: String
    let evidence: [Evidence]
    var id: String { targetVocabularyId }
}

struct Recommendation: Codable, Identifiable {
    let targetVocabularyId, term, expressionContext, naturalSentence, recommendationReason: String
    var id: String { targetVocabularyId }
}

struct PracticeAnalysis: Decodable {
    let title, summary, review: String
    let actualUses: [PracticeUse]
    let recommendations: [Recommendation]
    let nextPractice: PracticePlan
}

struct PracticeResult: Codable {
    let summary, review: String
    let actualUses: [PracticeUse]
    let recommendations: [Recommendation]
    let nextPractice: PracticePlan
    let deckCandidates: [String]
}

struct SessionDetail: Decodable {
    struct LegacySummary: Decodable, Identifiable { let id, text: String }
    let session: PracticeSession
    let review: PracticeResult?
    let legacySummaries: [LegacySummary]
}

struct ReviewDraft: Codable {
    struct Target: Codable { let apiOrigin, userId: String }
    struct Source: Codable { let system, conversationId, sessionKey: String }
    struct Range: Codable { let firstMessageId, lastMessageId: String }
    struct Practice: Codable {
        let source: String
        let sourceRef: Source
        let sessionId, title, startedAt, endedAt: String
        let range: Range
        let messages: [PracticeMessage]
    }
    let schemaVersion: Int
    let target: Target
    let contextVersion: String
    let practice: Practice
    let result: PracticeResult

    init(site: WorkerSite, accountID: String, context: PracticeContext,
         session: PracticeSession, messages: [PracticeMessage], analysis: PracticeAnalysis) throws {
        guard accountID == context.userId, context.targetVocabulary.count == context.vocabularyCount else {
            throw AppError("帳號已切換或單字清單不完整，請重新載入。")
        }
        guard session.editable, messages.count == session.messageCount,
              let first = messages.first, let last = messages.last else {
            throw AppError("請確認口說紀錄已同步，且尚未整理。")
        }
        schemaVersion = 1
        target = Target(apiOrigin: site.origin, userId: accountID)
        contextVersion = context.vocabularyVersion
        practice = Practice(
            source: "APP",
            sourceRef: Source(system: "flashmind", conversationId: session.clientSessionId, sessionKey: "app"),
            sessionId: session.id, title: analysis.title, startedAt: session.startedAt,
            endedAt: session.endedAt ?? last.createdAt,
            range: Range(firstMessageId: first.id, lastMessageId: last.id), messages: messages
        )
        let added = Set(context.targetVocabulary.filter { $0.status == "ADDED" }.map(\.id))
        result = PracticeResult(summary: analysis.summary, review: analysis.review, actualUses: analysis.actualUses,
                                recommendations: analysis.recommendations, nextPractice: analysis.nextPractice,
                                deckCandidates: analysis.actualUses.map(\.id).filter { !added.contains($0) })
    }
}

struct PracticeValidation: Decodable {
    struct Issue: Decodable { let message: String }
    let valid: Bool
    let errors: [Issue]
}

struct PracticeReceipt: Decodable { let sessionId, status: String }

struct ChatLine: Codable {
    let role, content: String
}

struct ChatRequest: Encodable {
    let message: String
    let history: [ChatLine]
    var systemPrompt: String? = nil
    var effort: String? = nil
}

struct ChatReply: Decodable { let reply: String }

struct SessionCreation: Codable {
    let expectedUserId, clientSessionId, title, startedAt: String
}

struct MessagesAppend: Encodable {
    let expectedUserId: String
    let revision: Int
    let messages: [PracticeMessage]
    let endedAt: String
}

extension WorkerClient {
    func translate(_ text: String) async throws -> String {
        struct Translation: Decodable { let translatedText: String }
        let value: Translation = try await send("speaking/translate", ["text": text])
        return value.translatedText
    }

    func practiceMessages(_ id: String) async throws -> [PracticeMessage] {
        var result: [PracticeMessage] = []
        var params = ["limit": "100"]
        var seen = Set<String>()
        while true {
            let batch: Envelope<[PracticeMessage]> = try await page("speaking/sessions/\(id)/messages", query: params)
            result.append(contentsOf: batch.data)
            guard batch.meta?.hasMore == true else { return result }
            guard let cursor = batch.meta?.nextCursor, seen.insert(cursor).inserted else {
                throw AppError("無法取得完整逐字稿。")
            }
            params["cursor"] = cursor
        }
    }
}

enum PracticeClock {
    static func timestamp(_ date: Date = Date()) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: date)
    }

    static func label(_ string: String) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        guard let value = formatter.date(from: string) else { return string }
        return value.formatted(date: .abbreviated, time: .shortened)
    }
}
