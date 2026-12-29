import SwiftUI

struct CardEditor: View {
    let deckID: String
    let cardID: String?
    var canDelete = true
    var seed = CardDraft()
    let onSave: () -> Void

    @EnvironmentObject private var workspace: Workspace
    @Environment(\.dismiss) private var dismiss
    @State private var draft = CardDraft()
    @State private var original = CardDraft()
    @State private var loaded = false
    @State private var busy = false
    @State private var error: String?
    @State private var loadError: String?
    @State private var confirmDelete = false
    @State private var confirmReplace = false

    private var path: String { "decks/\(deckID)/cards" + (cardID.map { "/" + $0 } ?? "") }

    var body: some View {
        NavigationStack {
            Group {
                if loaded { form }
                else if let loadError { Notice(message: loadError) { Task { await load() } }.padding() }
                else { ProgressView() }
            }
            .navigationTitle(cardID == nil ? "新增卡片" : "編輯卡片")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                EditorActions(canSave: loaded && draft.isValid && draft != original, busy: busy) {
                    Task { await save() }
                }
            }
            .interactiveDismissDisabled(busy || draft != original)
            .task { await load() }
            .failed($error)
            .confirmationDialog("刪除這張卡片和正反向複習紀錄？", isPresented: $confirmDelete, titleVisibility: .visible) {
                Button("永久刪除", role: .destructive) { Task { await save(deleting: true) } }
            }
            .confirmationDialog("以 AI 結果取代目前的釋義和例句？", isPresented: $confirmReplace, titleVisibility: .visible) {
                Button("產生並取代") { Task { await generate() } }
            }
            .onDisappear { workspace.audio.stop() }
        }
    }

    private var form: some View {
        Form {
            Section("正面") {
                HStack {
                    TextField("英文單字或片語", text: $draft.front, axis: .vertical)
                        .accessibilityIdentifier("card-front")
                    if let word = draft.front.nonempty, word.count <= 100 { Pronunciation(text: word, word: true) }
                }
                Button {
                    if draft.meanings.contains(where: { $0 != Meaning() }) { confirmReplace = true }
                    else { Task { await generate() } }
                } label: { Label("AI 產生釋義和例句", systemImage: "sparkles") }
                    .disabled(draft.front.nonempty == nil || draft.front.trimmed.count > 200)
            }
            ForEach($draft.meanings) { $meaning in
                let id = meaning.id
                let index = draft.meanings.firstIndex { $0.id == id } ?? 0
                Section("釋義 \(index + 1)") {
                    TextField("中文解釋（必填）", text: $meaning.zhMeaning, axis: .vertical)
                        .accessibilityIdentifier("card-meaning-\(index)")
                    HStack {
                        TextField("英文例句", text: $meaning.enExample.text, axis: .vertical)
                        if let example = meaning.enExample?.nonempty, example.count <= 500 {
                            Pronunciation(text: example)
                        }
                    }
                    TextField("例句翻譯", text: $meaning.zhExample.text, axis: .vertical)
                    if draft.meanings.count > 1 {
                        Button("移除此釋義", role: .destructive) { draft.meanings.removeAll { $0.id == id } }
                    }
                }
            }
            Button("新增釋義", systemImage: "plus.circle") { draft.meanings.append(Meaning()) }
            Section("筆記") { TextField("補充說明", text: $draft.note.text, axis: .vertical).lineLimit(2...8) }
            if canDelete && cardID != nil {
                Button("刪除卡片", role: .destructive) { confirmDelete = true }
            }
        }
        .disabled(busy).textInputAutocapitalization(.never).autocorrectionDisabled()
    }

    private func load() async {
        guard !loaded else { return }
        loadError = nil
        do {
            if cardID != nil { draft = try await workspace.api.get(path) }
            if cardID == nil { draft = seed }
            original = cardID == nil ? CardDraft() : draft
            loaded = true
        } catch { loadError = error.displayMessage }
    }

    private struct Generated: Decodable { let meanings: [Meaning] }

    private func generate() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let result: Generated = try await workspace.api.send("ai/generate-card-content", ["text": draft.front.trimmed])
            guard !result.meanings.isEmpty else { throw AppError("沒有取得釋義。") }
            draft.meanings = result.meanings
        } catch { self.error = error.displayMessage }
    }

    private func save(deleting: Bool = false) async {
        guard !busy, deleting || draft.isValid else { return }
        busy = true
        defer { busy = false }
        do {
            if deleting { try await workspace.api.delete(path) }
            else {
                let _: Identifier = try await workspace.api.send(path, draft.cleaned, method: cardID == nil ? "POST" : "PATCH")
            }
            onSave()
            dismiss()
        } catch { self.error = error.displayMessage }
    }
}
