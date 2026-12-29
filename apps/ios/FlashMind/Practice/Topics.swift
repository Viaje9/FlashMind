import SwiftUI

struct Topic: Decodable {
    let title, scenario: String
}

struct TopicEntry: Decodable, Identifiable {
    let id: String
    let topic: Topic
    let lastMessagePreview: String
    let messageCount: Int
}

struct TopicHints: Decodable { let suggestions: [String] }

struct TopicDraft: Codable, Equatable {
    var title = ""
    var scenario = ""
    var openingMessage = ""
    var valid: Bool {
        title.nonempty != nil && scenario.nonempty != nil && openingMessage.nonempty != nil &&
        title.count <= 100 && scenario.count <= 500 && openingMessage.count <= 1000
    }
}

struct TopicMessage: Decodable, Identifiable {
    struct Correction: Decodable {
        let status: String
        let suggestedText, explanation: String?
    }
    let id, role, content: String
    let correction: Correction?
}

struct TopicConversation: Decodable, Identifiable {
    let id: String
    let topic: Topic
    var messages: [TopicMessage]
}

private struct TopicReply: Decodable {
    let userMessage, assistantMessage: TopicMessage
}

struct TopicList: View {
    @EnvironmentObject private var workspace: Workspace
    @StateObject private var pages = Pages<TopicEntry>()
    @State private var drafting = false
    @State private var conversation: TopicConversation?
    @State private var removing: TopicEntry?
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        List {
            Button("開始新主題", systemImage: "plus.bubble") { drafting = true }
            Section("對話紀錄") {
                ForEach(pages.items) { entry in
                    Button {
                        Task { await open(entry) }
                    } label: {
                        VStack(alignment: .leading, spacing: 7) {
                            Text(entry.topic.title).font(.headline)
                            Text(entry.lastMessagePreview).foregroundStyle(.secondary).lineLimit(2)
                            Text("\(entry.messageCount) 則訊息").foregroundStyle(Color.ocean).font(.caption)
                        }.frame(maxWidth: .infinity, alignment: .leading).padding(.vertical, 6).contentShape(Rectangle())
                    }.buttonStyle(.plain)
                    .swipeActions(allowsFullSwipe: false) {
                        Button("刪除", role: .destructive) { removing = entry }
                        Button("重練") { Task { await open(entry, replay: true) } }.tint(.ocean)
                    }
                    .contextMenu {
                        Button("用相同主題重新練習", systemImage: "arrow.clockwise") { Task { await open(entry, replay: true) } }
                        Button("刪除", systemImage: "trash", role: .destructive) { removing = entry }
                    }
                }
                PageFooter(pages: pages, empty: "開始第一場主題對話，練習用英文回應不同情境。") { more in
                    Task { await load(more) }
                }
            }
        }
        .navigationTitle("主題對話")
        .disabled(busy).overlay { if busy { ProgressView() } }
        .task { await load() }
        .refreshable { await load() }
        .sheet(isPresented: $drafting) {
            TopicEditor { result in
                drafting = false
                conversation = result
            }
        }
        .navigationDestination(isPresented: Binding(get: { conversation != nil }, set: { if !$0 { conversation = nil } })) {
            if let conversation { TopicChat(initial: conversation) }
        }
        .confirmationDialog("刪除這場主題對話？", isPresented: Binding(get: { removing != nil },
                                                            set: { if !$0 { removing = nil } }),
                            titleVisibility: .visible, presenting: removing) { entry in
            Button("刪除", role: .destructive) { Task { await remove(entry) } }
        }
        .failed($error)
    }

    private func load(_ more: Bool = false) async {
        await pages.load(workspace.api, "topic-conversations", more: more)
    }

    private func open(_ entry: TopicEntry, replay: Bool = false) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            if replay {
                conversation = try await workspace.api.send("topic-conversations/\(entry.id)/replay", EmptyBody())
            } else {
                conversation = try await workspace.api.get("topic-conversations/\(entry.id)")
            }
        } catch { self.error = error.displayMessage }
    }

    private func remove(_ entry: TopicEntry) async {
        do {
            try await workspace.api.delete("topic-conversations/\(entry.id)")
            await load()
        } catch { self.error = error.displayMessage }
    }
}

private struct TopicEditor: View {
    let start: (TopicConversation) -> Void
    @EnvironmentObject private var workspace: Workspace
    @Environment(\.dismiss) private var dismiss
    @State private var draft = TopicDraft()
    @State private var suggestions: [String] = []
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                Button("請 AI 出題", systemImage: "sparkles") { Task { await submit(generate: true) } }
                Section("練習情境") {
                    TextField("主題", text: $draft.title)
                    TextField("情境描述", text: $draft.scenario, axis: .vertical).lineLimit(2...6)
                    TextField("助理的第一句英文", text: $draft.openingMessage, axis: .vertical).lineLimit(2...6)
                }
                Section("開場練習") {
                    Button("請 AI 提供回覆提示", systemImage: "lightbulb") {
                        Task { await hint() }
                    }.disabled(!draft.valid)
                    ForEach(suggestions, id: \.self) { text in
                        ExampleView(sentence: text, translation: nil)
                    }
                }
                if busy { ProgressView() }
                Button("開始對話") { Task { await submit(generate: false) } }.disabled(!draft.valid)
            }
            .disabled(busy).interactiveDismissDisabled(busy)
            .onChange(of: draft) { _, _ in suggestions = [] }
            .navigationTitle("新增主題").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(busy) } }
            .failed($error)
        }
    }

    private func hint() async {
        guard !busy, draft.valid else { return }
        busy = true
        defer { busy = false }
        do {
            let result: TopicHints = try await workspace.api.send("topic-conversations/draft/hint", draft)
            suggestions = result.suggestions
        } catch { self.error = error.displayMessage }
    }

    private func submit(generate: Bool) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            if generate { draft = try await workspace.api.send("topic-conversations/draft", EmptyBody()) }
            else {
                let value: TopicConversation = try await workspace.api.send("topic-conversations", draft)
                start(value)
            }
        } catch { self.error = error.displayMessage }
    }
}

private struct TopicChat: View {
    @EnvironmentObject private var workspace: Workspace
    @State private var conversation: TopicConversation
    @State private var text = ""
    @State private var pending = ""
    @State private var partial = ""
    @State private var hints: [String] = []
    @State private var busy = false
    @State private var error: String?
    @State private var collection: TopicMessage?

    init(initial: TopicConversation) { _conversation = State(initialValue: initial) }

    var body: some View {
        ThreadScroll(change: conversation.messages.count + pending.count + partial.count + hints.count) {
            Text(conversation.topic.scenario).font(.callout).foregroundStyle(.secondary)
            ForEach(conversation.messages) { item in
                ChatBubble(text: item.content, user: item.role == "user")
                if let correction = item.correction, let suggestion = correction.suggestedText {
                    VStack(alignment: .leading, spacing: 5) {
                        Label("建議說法", systemImage: "pencil.line").font(.caption.bold()).foregroundStyle(Color.ocean)
                        Text(suggestion).textSelection(.enabled)
                        if let reason = correction.explanation { Text(reason).font(.footnote).foregroundStyle(.secondary) }
                    }
                    .padding(.horizontal, 12)
                }
                if item.content.count <= 500 {
                    Button("收藏", systemImage: "bookmark") { collection = item }
                        .font(.caption).frame(maxWidth: .infinity, alignment: item.role == "user" ? .trailing : .leading)
                }
            }
            if !pending.isEmpty { ChatBubble(text: pending, user: true) }
            if !partial.isEmpty { ChatBubble(text: partial, user: false, allowTranslate: false) }
            ForEach(hints, id: \.self) { hint in
                Button(hint) { text = hint; hints = [] }.buttonStyle(.bordered)
            }
        }
        .navigationTitle(conversation.topic.title).navigationBarTitleDisplayMode(.inline)
        .safeAreaInset(edge: .bottom) {
            Composer(text: $text, prompt: "用英文回覆", limit: 4000, busy: busy) { Task { await send() } }
        }
        .toolbar {
            Button("提示", systemImage: "lightbulb") { Task { await suggest() } }.disabled(busy)
        }
        .sheet(item: $collection) { item in
            ExpressionEditor(seed: ExpressionInput(text: item.correction?.suggestedText ?? item.content))
        }
        .failed($error)
    }

    private func suggest() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let result: TopicHints = try await workspace.api.send("topic-conversations/\(conversation.id)/hint", EmptyBody())
            hints = result.suggestions
        } catch { self.error = error.displayMessage }
    }

    private func send() async {
        guard !busy, let value = text.nonempty else { return }
        busy = true
        hints = []
        pending = value
        text = ""
        defer { busy = false; pending = ""; partial = "" }
        let path = "topic-conversations/\(conversation.id)"
        do {
            let result: TopicReply = try await workspace.api.stream(path + "/messages/stream", ["message": value]) {
                partial += $0
            }
            conversation.messages += [result.userMessage, result.assistantMessage]
        } catch {
            // Worker 可能已先保存使用者訊息。重讀後再決定是否將原文放回輸入框。
            let previous = conversation.messages.last?.id
            if let fresh: TopicConversation = try? await workspace.api.get(path) { conversation = fresh }
            if conversation.messages.last?.id == previous { text = value }
            self.error = error.displayMessage
        }
    }
}
