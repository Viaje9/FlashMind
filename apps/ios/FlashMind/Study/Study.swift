import Foundation

struct DeckSettings: Codable, Equatable {
    var name = ""
    var dailyNewCards = 20
    var dailyReviewCards = 100
    var dailyResetHour = 4
    var learningSteps = "1m,10m"
    var relearningSteps = "10m"
    var requestRetention = 0.9
    var maximumInterval = 36500
    var enableReverse = false

    static func validSteps(_ value: String) -> Bool {
        value.components(separatedBy: ",").allSatisfy {
            let step = $0.trimmed
            guard let unit = step.last, "mhd".contains(unit) else { return false }
            let digits = step.dropLast()
            return digits.allSatisfy { $0.isASCII && $0.isNumber } && (Int(digits) ?? 0) > 0
        }
    }

    var isValid: Bool {
        !name.trimmed.isEmpty && name.trimmed.count <= 100
        && (5...100).contains(dailyNewCards) && (10...500).contains(dailyReviewCards)
        && (0...23).contains(dailyResetHour) && (0.7...0.97).contains(requestRetention)
        && (30...36500).contains(maximumInterval)
        && Self.validSteps(learningSteps) && Self.validSteps(relearningSteps)
    }
}

struct CardRow: Decodable, Identifiable {
    let id, cardId, front, summary, state: String
    let direction: Direction
    let due, proficiency: String?

    var status: String {
        switch state {
        case "NEW": return "新卡"
        case "LEARNING": return "學習中"
        case "RELEARNING": return "重新學習"
        default: return "複習"
        }
    }
}

extension Meaning: Identifiable {}

struct CardDraft: Codable, Equatable {
    var front = ""
    var note: String? = ""
    var meanings = [Meaning()]

    var isValid: Bool {
        front.nonempty != nil && !meanings.isEmpty && meanings.allSatisfy { $0.zhMeaning.nonempty != nil }
    }

    var cleaned: Self {
        // PATCH 省略 note 會保留舊值，空字串才會清除。
        Self(front: front.trimmed, note: note?.trimmed ?? "", meanings: meanings.map {
            Meaning(zhMeaning: $0.zhMeaning.trimmed, enExample: $0.enExample?.nonempty,
                    zhExample: $0.zhExample?.nonempty)
        })
    }
}

struct ReviewReceipt: Decodable {
    let cardId: String
    let rating: Rating
    let nextDue: String
}

extension WorkerClient {
    func studyCards(in deckID: String) async throws -> [StudyCard] {
        try await get("decks/\(deckID)/study/cards")
    }

    func submitReview(_ request: ReviewRequest, in deckID: String) async throws {
        let result: ReviewReceipt = try await send("decks/\(deckID)/study/review", request)
        guard result.cardId == request.cardId, result.rating == request.rating else {
            throw AppError("伺服器確認的卡片或評分不符。")
        }
    }
}

struct RelatedExample: Decodable {
    let zhMeaning, enExample, zhExample: String
    let unfamiliarWords: [String]
}

extension ReviewQueue {
    mutating func update(id: String, using draft: CardDraft) {
        update(id: id, front: draft.front, note: draft.note, meanings: draft.meanings)
    }
}

struct CardFilter {
    let status: String
    let direction: Direction?
    let search: String
    let start: String
    let end: String?

    init(status: String, direction: Direction?, search: String, now: Date = Date()) {
        self.status = status
        self.direction = direction
        self.search = search.trimmed
        start = PracticeClock.timestamp(now)
        end = Int(status).map { PracticeClock.timestamp(now.addingTimeInterval(Double($0) * 3600)) }
    }

    func matches(_ row: CardRow) -> Bool {
        guard direction == nil || direction == row.direction,
              search.isEmpty || row.front.localizedCaseInsensitiveContains(search)
                || row.summary.localizedCaseInsensitiveContains(search) else { return false }
        // Worker 回傳一律為 UTC ISO 8601，含三位毫秒。
        if let end {
            guard row.state != "NEW", let due = row.due else { return false }
            return start <= due && due <= end
        }
        return status == "ALL" || row.state == status || (row.state != "NEW" && row.proficiency == status)
    }

    static func earlier(_ lhs: CardRow, _ rhs: CardRow) -> Bool {
        if lhs.due != rhs.due { return (lhs.due ?? "~") < (rhs.due ?? "~") }
        return lhs.front.localizedStandardCompare(rhs.front) == .orderedAscending
    }
}
