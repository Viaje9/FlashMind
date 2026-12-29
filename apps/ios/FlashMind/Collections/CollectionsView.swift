import SwiftUI

enum ExpressionKind: String, Codable, CaseIterable {
    case sentence, collocation, phrase, clause
    var title: String {
        switch self {
        case .sentence: return "句子"
        case .collocation: return "搭配詞"
        case .phrase: return "片語"
        case .clause: return "子句"
        }
    }
}

struct SavedExpression: Identifiable, Decodable {
    struct Relation: Decodable, Identifiable {
        let id, text, meaning: String
    }
    let id, text, meaning: String
    let note: String?
    let kind: ExpressionKind
    let sourceWords: [String]
    let breakdownItems, relatedChunks, relatedSentences: [Relation]
}

struct ExpressionInput: Encodable {
    var kind: ExpressionKind = .sentence
    var text = ""
    var meaning = ""
    var note = ""
    var sourceCardIds: [String] = []

    var valid: Bool {
        text.nonempty != nil && text.count <= 500 && meaning.count <= 500 && note.count <= 1000
    }
}

struct CollectionsView: View {
    @EnvironmentObject private var workspace: Workspace
    @StateObject private var pages = Pages<SavedExpression>()
    @State private var kind: ExpressionKind?
    @State private var query = ""
    @State private var creating = false
    @State private var selected: SavedExpression?
    @State private var chatting = false

    var body: some View {
        List {
            Section {
                Button { chatting = true } label: {
                    Label("請 AI 分析英文、推薦例句", systemImage: "sparkles").font(.headline)
                }
                Picker("類別", selection: $kind) {
                    Text("全部").tag(nil as ExpressionKind?)
                    ForEach(ExpressionKind.allCases, id: \.self) { Text($0.title).tag(Optional($0)) }
                }
            }
            Section {
                ForEach(pages.items) { item in
                    Button { selected = item } label: {
                        VStack(alignment: .leading, spacing: 7) {
                            Text(item.kind.title).font(.caption.bold()).foregroundStyle(Color.ocean)
                            Text(item.text).font(.headline).foregroundStyle(.primary)
                            if !item.meaning.isEmpty { Text(item.meaning).font(.callout).foregroundStyle(.secondary) }
                            if !item.sourceWords.isEmpty {
                                Label(item.sourceWords.joined(separator: " · "), systemImage: "rectangle.stack")
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                        }.padding(.vertical, 6).frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                    }.buttonStyle(.plain)
                }
                PageFooter(pages: pages, empty: "沒有符合的收藏") { more in Task { await load(more) } }
            }
        }
        .navigationTitle("收藏包")
        .toolbar { Button { creating = true } label: { Label("新增收藏", systemImage: "plus") } }
        .searchable(text: $query, prompt: "英文、釋義或來源單字")
        .task(id: query + ":" + (kind?.rawValue ?? "")) {
            if !query.isEmpty { try? await Task.sleep(for: .milliseconds(300)) }
            if !Task.isCancelled { await load() }
        }
        .refreshable { await load() }
        .sheet(item: $selected, onDismiss: refresh) { ExpressionEditor(item: $0) }
        .sheet(isPresented: $creating, onDismiss: refresh) { ExpressionEditor() }
        .sheet(isPresented: $chatting, onDismiss: refresh) { CollectionChat() }
    }

    private func refresh() { Task { await load() } }

    private func load(_ more: Bool = false) async {
        var params: [String: String] = [:]
        params["kind"] = kind?.rawValue
        params["q"] = query.nonempty
        await pages.load(workspace.api, "collections", query: params, more: more)
    }
}

struct ExpressionEditor: View {
    var item: SavedExpression?
    var seed = ExpressionInput()
    var onSave: (() -> Void)?
    @EnvironmentObject private var workspace: Workspace
    @Environment(\.dismiss) private var dismiss
    @State private var draft = ExpressionInput()
    @State private var busy = false
    @State private var confirming = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Picker("類別", selection: $draft.kind) {
                        ForEach(ExpressionKind.allCases, id: \.self) { Text($0.title).tag($0) }
                    }.disabled(item != nil)
                    HStack {
                        TextField("英文內容", text: $draft.text, axis: .vertical).lineLimit(2...8)
                        if let text = draft.text.nonempty { Pronunciation(text: text) }
                    }
                    TextField("中文釋義", text: $draft.meaning, axis: .vertical)
                    if item == nil { TextField("筆記", text: $draft.note, axis: .vertical) }
                    else if let note = item?.note { Text(note).foregroundStyle(.secondary) }
                } footer: { Text("英文及釋義各最多 500 字，筆記最多 1,000 字。") }
                if let item {
                    if !item.sourceWords.isEmpty {
                        Section("來源單字") { Text(item.sourceWords.joined(separator: " · ")) }
                    }
                    relations("句子拆解", item.breakdownItems)
                    relations("關聯片語", item.relatedChunks)
                    relations("關聯例句", item.relatedSentences)
                    Button("刪除收藏", role: .destructive) { confirming = true }
                }
            }
            .disabled(busy)
            .navigationTitle(item == nil ? "新增收藏" : "編輯收藏")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                EditorActions(canSave: draft.valid, busy: busy) { Task { await submit() } }
            }
            .onAppear {
                if let item { draft = ExpressionInput(kind: item.kind, text: item.text, meaning: item.meaning) }
                else { draft = seed }
            }
            .confirmationDialog("刪除這筆收藏？", isPresented: $confirming, titleVisibility: .visible) {
                Button("刪除", role: .destructive) { Task { await submit(delete: true) } }
            }
            .interactiveDismissDisabled(busy)
            .failed($error)
        }
    }

    @ViewBuilder
    private func relations(_ title: String, _ entries: [SavedExpression.Relation]) -> some View {
        if !entries.isEmpty {
            Section(title) {
                ForEach(entries) { ExampleView(sentence: $0.text, translation: $0.meaning) }
            }
        }
    }

    private func submit(delete: Bool = false) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            if let item {
                if delete { try await workspace.api.delete("collections/\(item.id)") }
                else {
                    let values = ["text": draft.text.trimmed, "meaning": draft.meaning.trimmed]
                    let _: SavedExpression = try await workspace.api.send("collections/\(item.id)", values, method: "PATCH")
                }
            } else {
                let _: SavedExpression = try await workspace.api.send("collections", draft)
            }
            onSave?()
            dismiss()
        } catch { self.error = error.displayMessage }
    }
}
