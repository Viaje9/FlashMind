import SwiftUI

struct DeckEditor: View {
    var deck: Deck?
    var onDelete: (() -> Void)?
    @EnvironmentObject private var workspace: Workspace
    @Environment(\.dismiss) private var dismiss
    @State private var draft = DeckSettings()
    @State private var original = DeckSettings()
    @State private var busy = false
    @State private var loaded = false
    @State private var error: String?
    @State private var loadError: String?
    @State private var confirmDelete = false

    var body: some View {
        NavigationStack {
            Group {
                if loaded { form }
                else if let loadError { Notice(message: loadError) { Task { await load() } }.padding() }
                else { ProgressView() }
            }
            .navigationTitle(deck == nil ? "新增牌組" : "牌組設定")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                EditorActions(canSave: loaded && draft.isValid && draft != original, busy: busy) {
                    Task { await save() }
                }
            }
            .task { await load() }
            .failed($error)
            .interactiveDismissDisabled(busy || draft != original)
            .confirmationDialog("刪除「\(deck?.name ?? "")」及其中所有卡片和複習紀錄？",
                                isPresented: $confirmDelete, titleVisibility: .visible) {
                Button("永久刪除", role: .destructive) { Task { await delete() } }
            }
        }
    }

    private var form: some View {
        Form {
            Section("牌組") {
                TextField("牌組名稱", text: $draft.name).accessibilityIdentifier("deck-name")
                if draft.name.count > 100 { Text("名稱上限 100 字。").foregroundStyle(.red) }
                Toggle("反向學習（中翻英）", isOn: $draft.enableReverse)
            }
            Section("每日上限") {
                Stepper("新卡 \(draft.dailyNewCards) 張", value: $draft.dailyNewCards, in: 5...100)
                Stepper("複習 \(draft.dailyReviewCards) 張", value: $draft.dailyReviewCards, in: 10...500, step: 5)
                Stepper("重設時間 \(draft.dailyResetHour) 時", value: $draft.dailyResetHour, in: 0...23)
            }
            Section {
                LabeledContent("學習步驟") {
                    TextField("1m,10m", text: $draft.learningSteps).multilineTextAlignment(.trailing)
                }
                LabeledContent("重新學習") {
                    TextField("10m", text: $draft.relearningSteps).multilineTextAlignment(.trailing)
                }
                Text("目標記憶保留率 \(draft.requestRetention, format: .percent.precision(.fractionLength(0)))")
                Slider(value: $draft.requestRetention, in: 0.70...0.97, step: 0.01)
                    .accessibilityLabel("目標記憶保留率")
                LabeledContent("最長間隔（天）") {
                    TextField("36500", value: $draft.maximumInterval, format: .number.grouping(.never))
                        .multilineTextAlignment(.trailing).keyboardType(.numberPad)
                }
            } header: { Text("間隔重複（FSRS）") } footer: {
                Text("步驟使用 m（分鐘）、h（小時）、d（天），用逗號分隔，例如 1m,10m。最長間隔為 30 至 36500 天。")
            }
            if deck != nil {
                Button("刪除牌組", role: .destructive) { confirmDelete = true }
            }
        }.disabled(busy).textInputAutocapitalization(.never).autocorrectionDisabled()
    }

    private func load() async {
        guard !loaded else { return }
        loadError = nil
        do {
            if let deck {
                draft = try await workspace.api.get("decks/\(deck.id)")
                original = draft
            }
            loaded = true
        } catch { loadError = error.displayMessage }
    }

    private func save() async {
        guard !busy, draft.isValid else { return }
        busy = true
        defer { busy = false }
        do {
            draft.name = draft.name.trimmed
            let path = deck.map { "decks/" + $0.id } ?? "decks"
            let _: Identifier = try await workspace.api.send(path, draft, method: deck == nil ? "POST" : "PATCH")
            await workspace.refresh()
            dismiss()
        } catch { self.error = error.displayMessage }
    }

    private func delete() async {
        guard let deck, !busy else { return }
        busy = true
        defer { busy = false }
        do {
            try await workspace.api.delete("decks/\(deck.id)")
            await workspace.refresh()
            dismiss()
            onDelete?()
        } catch { self.error = error.displayMessage }
    }
}

struct DailyLimitView: View {
    let deck: Deck
    @EnvironmentObject private var workspace: Workspace
    @Environment(\.dismiss) private var dismiss
    @State private var extraNew = 0
    @State private var extraReview = 0
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        NavigationStack {
            Form {
                Section("今日上限") {
                    Stepper("新卡 \(deck.dailyNewCards + extraNew) 張", value: $extraNew, in: 0...500)
                    Stepper("複習 \(deck.dailyReviewCards + extraReview) 張", value: $extraReview, in: 0...1000, step: 5)
                }
                Button("恢復牌組預設上限") { Task { await update(reset: true) } }
            }
            .disabled(busy).failed($error)
            .navigationTitle("只調整今天").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                EditorActions(canSave: extraNew + extraReview > 0, busy: busy) {
                    Task { await update(reset: false) }
                }
            }
        }
    }

    private func update(reset: Bool) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let body = reset ? [:] : ["newCards": deck.dailyNewCards + extraNew, "reviewCards": deck.dailyReviewCards + extraReview]
            let _: EmptyBody = try await workspace.api.send("decks/\(deck.id)/daily-override", body, method: "PUT")
            await workspace.refresh()
            dismiss()
        } catch { self.error = error.displayMessage }
    }
}
