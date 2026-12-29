import Foundation

struct VoiceLine: Identifiable {
    let id = UUID()
    let role, text: String
    var audio: Data? = nil
}

struct LiveTranscript {
    private struct Fragment {
        let role, text: String
        let start, end, sequence: Int
    }
    private var seen: Set<String> = []
    private var fragments: [Fragment] = []

    mutating func add(id: String, role: String, text: String, start: Int, end: Int) {
        guard !text.isEmpty, seen.insert(id).inserted else { return }
        fragments.append(Fragment(role: role, text: text, start: start, end: end, sequence: fragments.count))
    }

    var groups: [VoiceLine] {
        var groups: [(role: String, end: Int, text: String)] = []
        var last: [String: Int] = [:]
        for piece in fragments.sorted(by: { ($0.start, $0.sequence) < ($1.start, $1.sequence) }) {
            if let index = last[piece.role], piece.start <= groups[index].end + 1500 {
                groups[index].text += piece.text
                groups[index].end = max(groups[index].end, piece.end)
            } else {
                last[piece.role] = groups.count
                groups.append((piece.role, piece.end, piece.text))
            }
        }
        return groups.map { VoiceLine(role: $0.role, text: $0.text) }
    }
}

enum VoiceMode: String, CaseIterable {
    case turn = "TURN_BASED"
    case automatic = "REALTIME"
    case duplex = "FULL_DUPLEX"
    case live = "GPT_LIVE"
    var isTurn: Bool { self == .turn || self == .automatic }
    var title: String {
        switch self {
        case .turn: return "輪流說"
        case .automatic: return "停頓送出"
        case .duplex: return "雙向對談"
        case .live: return "GPT Live"
        }
    }
}

struct VoiceConfiguration: Encodable {
    struct PreviousMessage: Encodable { let role, text: String }
    let type = "session.configure"
    let voice, interactionMode, instructions: String
    let history: [PreviousMessage]
    let lastPractice: PracticeContext.Previous?
    let nextPractice: PracticePlan?
    var memory: String?
    var autoMemoryEnabled: Bool
}

struct VoiceEvent: Decodable {
    struct Failure: Decodable { let message: String? }
    let type: String
    let error: Failure?
    let transcript, delta, memory: String?
    let event_id, item_id: String?
    let start_ms, end_ms: Int?
}
