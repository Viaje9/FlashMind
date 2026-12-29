import SwiftUI
#if os(iOS)
import Foundation
#endif

struct Deck: Decodable, Identifiable {
    let id, name: String
    let newCount, reviewCount, totalCount, completedCount: Int
    let enableReverse: Bool
    let dailyNewCards, dailyReviewCards, todayNewStudied, todayReviewStudied: Int

    static func remaining(count: Int, limit: Int, studied: Int) -> Int {
        max(0, min(count, limit - studied))
    }

    var fresh: Int { Self.remaining(count: newCount, limit: dailyNewCards, studied: todayNewStudied) }
    var due: Int { Self.remaining(count: reviewCount, limit: dailyReviewCards, studied: todayReviewStudied) }
    var pending: Int { fresh + due }
    var studied: Int { todayNewStudied + todayReviewStudied }
}

struct Meaning: Codable, Equatable {
    #if os(iOS)
    let id = UUID()
    #endif
    enum CodingKeys: String, CodingKey { case zhMeaning, enExample, zhExample }
    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.zhMeaning == rhs.zhMeaning && lhs.enExample == rhs.enExample && lhs.zhExample == rhs.zhExample
    }

    var zhMeaning = ""
    var enExample: String?
    var zhExample: String?
}

enum Direction: String, Codable {
    case forward = "FORWARD"
    case reverse = "REVERSE"

    var title: String { self == .forward ? "英 → 中" : "中 → 英" }
}

enum Rating: String, Codable, CaseIterable {
    case unknown, unfamiliar, known

    var title: String {
        switch self {
        case .unknown: return "不知道"
        case .unfamiliar: return "不熟悉"
        case .known: return "知道"
        }
    }
}

struct StudyCard: Decodable {
    let id, front: String
    let note: String?
    let meanings: [Meaning]
    let direction: Direction
    let isNew: Bool

    var key: String { id + ":" + direction.rawValue }
    private var translation: String { meanings.map(\.zhMeaning).joined(separator: "；") }
    var question: String { direction == .forward ? front : translation }
    var answer: String { direction == .forward ? translation : front }
}

struct ReviewRequest: Encodable, Equatable {
    let cardId: String
    let rating: Rating
    let direction: Direction
}

struct ReviewQueue {
    private(set) var cards: [StudyCard]
    private(set) var revealed = false
    private(set) var pending: ReviewRequest?
    private(set) var completed = 0
    private var repeats: [Int] = []
    private var previousIndex: Int?
    var previous: StudyCard? { previousIndex.map { cards[$0] } }
    var retrying: Bool { completed >= cards.count && !repeats.isEmpty }
    var retryCount: Int { repeats.count }
    private var index: Int? { completed < cards.count ? completed : repeats.first }
    private var counts: [Rating: Int] = [:]

    init(cards: [StudyCard]) { self.cards = cards }
    var current: StudyCard? { index.map { cards[$0] } }
    func count(_ rating: Rating) -> Int { counts[rating, default: 0] }

    mutating func reveal() { revealed = current != nil }

    mutating func begin(_ rating: Rating) -> ReviewRequest? {
        guard let current, revealed, pending == nil else { return nil }
        let request = ReviewRequest(cardId: current.id, rating: rating, direction: current.direction)
        pending = request
        return request
    }

    mutating func fail() { pending = nil }

    mutating func confirm(_ request: ReviewRequest) {
        guard pending == request, let index else { return }
        previousIndex = index
        if retrying { repeats.removeFirst() }
        if request.rating == .unknown { repeats.append(index) }
        counts[request.rating, default: 0] += 1
        completed += 1
        revealed = false
        pending = nil
    }
}

extension ReviewQueue {
    mutating func update(id: String, front: String, note: String?, meanings: [Meaning]) {
        for index in cards.indices where cards[index].id == id {
            let old = cards[index]
            cards[index] = StudyCard(id: id, front: front, note: note, meanings: meanings,
                                     direction: old.direction, isNew: old.isNew)
        }
    }
}

extension Rating {
    static func swipe(x: CGFloat, y: CGFloat, inScrollView: Bool = false) -> Self? {
        if abs(x) >= 96 && abs(x) > abs(y) * 1.5 { return x > 0 ? .known : .unknown }
        if !inScrollView && y <= -110 && abs(y) > abs(x) * 1.5 { return .unfamiliar }
        return nil
    }
}
