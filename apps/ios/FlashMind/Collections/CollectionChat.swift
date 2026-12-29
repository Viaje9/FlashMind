import SwiftUI

struct CollectionChatLine: Decodable, Identifiable {
    let id, role, content: String
}

private struct CollectionReply: Decodable {
    struct Candidate: Decodable, Identifiable {
        let id, text, meaning: String
        let kind: ExpressionKind
        let sourceCards: [Identifier]
        let existing: Bool
    }
    struct Suggestion: Decodable, Identifiable {
        let id, front, reason: String
        let meanings: [Meaning]
        let existingCardId: String?
    }
    let userMessage, assistantMessage: String
    let candidates: [Candidate]
    let suggestedCards: [Suggestion]
}

struct CollectionChat: View {
    @EnvironmentObject private var workspace: Workspace
    @Environment(\.dismiss) private var dismiss
    @State private var sessionID: String?
    @State private var history: [CollectionChatLine] = []
    @State private var restoring = false
    @State private var text = ""
    @State private var partial = ""
    @State private var busy = false
    @State private var results: [CollectionReply] = []
    @State private var selected: CollectionReply.Candidate?
    @State private var suggestion: CollectionReply.Suggestion?
    @State private var saved: Set<String> = []
    @State private var error: String?

    var body: some View {
        NavigationStack {
            ThreadScroll(change: history.count + results.count + partial.count) {
                if history.isEmpty && results.isEmpty && !busy {
                    ContentUnavailableView("收藏助理", systemImage: "sparkles",
                                           description: Text("輸入想理解的句子，或請助理用牌組裡的單字造句。確認後才會加入收藏或牌組。"))
                    if sessionID == nil, let id = workspace.collectionChatID {
                        Button("繼續上次對話", systemImage: "clock.arrow.circlepath") {
                            Task { await restore(id) }
                        }.buttonStyle(.bordered).disabled(restoring)
                    }
                    if restoring { ProgressView("正在讀取對話…") }
                }
                ForEach(history) { row in
                    ChatBubble(text: row.content, user: row.role == "user")
                }
                ForEach(results.indices, id: \.self) { index in
                    result(results[index])
                }
                if busy {
                    ChatBubble(text: text, user: true)
                    if !partial.isEmpty { ChatBubble(text: partial, user: false, allowTranslate: false) }
                }
            }
            .safeAreaInset(edge: .bottom) {
                Composer(text: $text, prompt: "輸入句子或問題", limit: 2000, busy: busy || restoring) { Task { await send() } }
            }
            .navigationTitle("收藏助理").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("完成") { dismiss() }.disabled(busy || restoring)
                }
                ToolbarItem(placement: .primaryAction) {
                    if sessionID != nil {
                        Button("新對話", systemImage: "square.and.pencil") {
                            sessionID = nil
                            history = []
                            results = []
                            saved = []
                        }.disabled(busy || restoring)
                    }
                }
            }
            .interactiveDismissDisabled(busy || restoring)
            .sheet(item: $selected) { item in
                ExpressionEditor(seed: ExpressionInput(kind: item.kind, text: item.text, meaning: item.meaning,
                                                       sourceCardIds: item.sourceCards.map(\.id))) {
                    saved.insert(item.id)
                }
            }
            .sheet(item: $suggestion) { item in
                SuggestedCardView(card: item) { saved.insert(item.id) }
            }
            .failed($error)
        }
    }

    @ViewBuilder
    private func result(_ reply: CollectionReply) -> some View {
        ChatBubble(text: reply.userMessage, user: true)
        ChatBubble(text: reply.assistantMessage, user: false)
        ForEach(reply.candidates) { item in
            VStack(alignment: .leading, spacing: 8) {
                ExampleView(sentence: item.text, translation: item.meaning)
                let exists = item.existing || saved.contains(item.id)
                Button(exists ? "已收藏" : "加入收藏") { selected = item }.disabled(exists)
            }.padding().background(Color.panel, in: RoundedRectangle(cornerRadius: 16))
        }
        ForEach(reply.suggestedCards) { item in
            let exists = item.existingCardId != nil || saved.contains(item.id)
            Button { suggestion = item } label: {
                Label(item.front + (exists ? " · 已在牌組" : " · 加入牌組"), systemImage: "rectangle.stack.badge.plus")
            }.disabled(exists)
        }
    }

    private func restore(_ id: String) async {
        guard !restoring, !busy, sessionID == nil else { return }
        restoring = true
        defer { restoring = false }
        do {
            history = try await workspace.api.get("collections/chat-sessions/\(id)/messages")
            sessionID = id
        } catch {
            if (error as? ErrorEnvelope.Failure)?.code == "NOT_FOUND" { workspace.collectionChatID = nil }
            self.error = error.displayMessage
        }
    }

    private func send() async {
        guard !busy, !restoring, let value = text.nonempty else { return }
        busy = true
        defer { busy = false; partial = "" }
        do {
            if sessionID == nil {
                let session: Identifier = try await workspace.api.send("collections/chat-sessions", EmptyBody())
                sessionID = session.id
                workspace.collectionChatID = session.id
            }
            guard let sessionID else { return }
            let result: CollectionReply = try await workspace.api.stream("collections/chat-sessions/\(sessionID)/messages/stream",
                                                                         ["message": value]) { partial += $0 }
            results.append(result)
            text = ""
        } catch { self.error = error.displayMessage }
    }
}

private struct SuggestedCardView: View {
    let card: CollectionReply.Suggestion
    let saved: () -> Void
    @EnvironmentObject private var workspace: Workspace
    @Environment(\.dismiss) private var dismiss
    @State private var deck: Deck?

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Text(card.front).font(.title2.bold())
                    Text(card.reason).foregroundStyle(.secondary)
                }
                Section("加入哪個牌組？") {
                    if workspace.decks.isEmpty { Text("請先建立牌組。") }
                    ForEach(workspace.decks) { target in Button(target.name) { deck = target } }
                }
            }
            .toolbar { Button("關閉") { dismiss() } }
            .sheet(item: $deck) { target in
                CardEditor(deckID: target.id, cardID: nil, seed: CardDraft(front: card.front, meanings: card.meanings)) {
                    saved()
                    Task { await workspace.refresh() }
                    dismiss()
                }
            }
        }
    }
}
