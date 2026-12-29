import SwiftUI

struct TargetWord: Decodable, Identifiable {
    let id, term, zhMeaning, status: String
    let useCount, recommendationCount: Int
    let expressionContext, naturalSentence, recommendationReason: String?

    var label: String {
        switch status {
        case "PRACTICING": return "練習中"
        case "USED": return "已用過"
        case "ADDED": return "已入牌組"
        default: return "待練習"
        }
    }
}

struct VocabularyView: View {
    @EnvironmentObject private var workspace: Workspace
    @State private var words: [TargetWord] = []
    @State private var filter = ""
    @State private var search = ""
    @State private var selected: TargetWord?
    @State private var importing = false
    @State private var creating = false
    @State private var loaded = false
    @State private var error: String?
    @State private var generation = UUID()

    private var filtered: [TargetWord] {
        words.filter {
            (filter.isEmpty || filter == $0.status)
            && (search.trimmed.isEmpty || $0.term.localizedCaseInsensitiveContains(search.trimmed)
                || $0.zhMeaning.localizedCaseInsensitiveContains(search.trimmed))
        }
    }

    var body: some View {
        List {
            Section {
                Picker("狀態", selection: $filter) {
                    Text("全部").tag("")
                    Text("待練習").tag("UNSEEN")
                    Text("練習中").tag("PRACTICING")
                    Text("已用過").tag("USED")
                    Text("已加入").tag("ADDED")
                }.pickerStyle(.segmented)
            } footer: { Text("先在口說練習中用過單字，確認回顧後就可以加入牌組。") }
            if let error { Notice(message: error) { Task { await load() } } }
            else if !loaded { ProgressView() }
            else if filtered.isEmpty {
                ContentUnavailableView("沒有符合的單字", systemImage: "scope",
                                       description: Text("可以新增單字、匯入 JSON，或切換篩選條件。"))
            } else {
                ForEach(filtered) { word in
                    Button { selected = word } label: {
                        HStack {
                            VStack(alignment: .leading, spacing: 6) {
                                Text(word.term).font(.headline)
                                Text(word.zhMeaning).foregroundStyle(.secondary).font(.subheadline)
                            }
                            Spacer()
                            Text(word.label).font(.caption.bold())
                                .foregroundStyle(word.status == "USED" ? Color.green : Color.ocean)
                                .padding(.horizontal, 9).padding(.vertical, 5).background(Color.ocean.opacity(0.08), in: Capsule())
                        }.contentShape(Rectangle())
                    }.buttonStyle(.plain)
                }
            }
        }
        .navigationTitle("目標單字")
        .searchable(text: $search, prompt: "英文或中文")
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button { importing = true } label: { Label("匯入", systemImage: "square.and.arrow.down") }
                Button { creating = true } label: { Label("新增", systemImage: "plus") }
            }
        }
        .task { await load() }.refreshable { await load() }
        .sheet(isPresented: $importing) { ImportView(target: .words) { Task { await load() } } }
        .sheet(isPresented: $creating, onDismiss: { Task { await load() } }) { WordView() }
        .sheet(item: $selected, onDismiss: { Task { await load() } }) { WordView(word: $0) }
    }

    private func load() async {
        let id = UUID()
        generation = id
        do {
            let result: [TargetWord] = try await workspace.api.get("target-vocabulary")
            guard generation == id else { return }
            words = result
            loaded = true
            error = nil
        } catch { if generation == id && !Task.isCancelled { self.error = error.displayMessage } }
    }
}

struct WordView: View {
    var word: TargetWord?
    @EnvironmentObject private var workspace: Workspace
    @Environment(\.dismiss) private var dismiss
    @State private var term = ""
    @State private var meaning = ""
    @State private var example = ""
    @State private var translation = ""
    @State private var deckID = ""
    @State private var error: String?
    @State private var result: String?
    @State private var busy = false
    @State private var rejecting = false
    private var canAdd: Bool { word?.status == "USED" }

    var body: some View {
        NavigationStack {
            Form {
                if let result {
                    Text(result)
                    Button("完成") { dismiss() }
                } else {
                    Section {
                        HStack {
                            TextField("英文單字", text: $term).disabled(word != nil && !canAdd)
                            if let text = term.nonempty { Pronunciation(text: text, word: true) }
                        }
                        TextField("中文解釋", text: $meaning, axis: .vertical).disabled(word != nil && !canAdd)
                    }
                    if let word {
                        Section(word.label) {
                            LabeledContent("使用次數", value: "\(word.useCount)")
                            LabeledContent("推薦次數", value: "\(word.recommendationCount)")
                            if let reason = word.recommendationReason { Text(reason) }
                            if let context = word.expressionContext { Text(context) }
                            if !canAdd, let sentence = word.naturalSentence {
                                ExampleView(sentence: sentence, translation: nil)
                            }
                        }
                        if canAdd {
                            Section("加入複習") {
                                TextField("英文例句", text: $example, axis: .vertical)
                                TextField("例句翻譯", text: $translation, axis: .vertical)
                                Picker("牌組", selection: $deckID) {
                                    Text("選擇牌組").tag("")
                                    ForEach(workspace.decks) { Text($0.name).tag($0.id) }
                                }
                                if workspace.decks.isEmpty { Text("請先在「今天」建立牌組。").foregroundStyle(.secondary) }
                                Button("加入牌組") { Task { await save() } }
                                    .disabled(deckID.isEmpty || term.nonempty == nil || meaning.nonempty == nil)
                            }
                            Button("我沒有用過這個字", role: .destructive) { rejecting = true }
                        }
                    } else {
                        Button("加入目標單字") { Task { await save() } }
                            .disabled(term.nonempty == nil || meaning.nonempty == nil)
                    }
                }
                if busy { ProgressView() }
            }
            .textInputAutocapitalization(.never).autocorrectionDisabled()
            .navigationTitle(word == nil ? "新增目標單字" : "單字詳情").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("關閉") { dismiss() } } }
            .disabled(busy).interactiveDismissDisabled(busy)
            .onAppear {
                term = word?.term ?? ""
                meaning = word?.zhMeaning ?? ""
                example = word?.naturalSentence ?? ""
            }
            .confirmationDialog("清除這個字的使用次數和例句？", isPresented: $rejecting, titleVisibility: .visible) {
                Button("撤銷使用", role: .destructive) { Task { await save(reject: true) } }
            }
            .failed($error)
        }
    }

    private func save(reject: Bool = false) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            if let word {
                if reject {
                    let _: TargetWord = try await workspace.api.send("target-vocabulary/\(word.id)/reject-use", EmptyBody())
                } else {
                    let payload = ["deckId": deckID, "term": term.trimmed, "zhMeaning": meaning.trimmed,
                                   "naturalSentence": example.trimmed, "zhExample": translation.trimmed]
                    let _: TargetWord = try await workspace.api.send("target-vocabulary/\(word.id)/add-to-deck", payload)
                    await workspace.refresh()
                }
                dismiss()
            } else {
                let input = WordInput(term: term.trimmed, zhMeaning: meaning.trimmed)
                let response: WordImportResult = try await workspace.api.send("target-vocabulary/import", ["words": [input]])
                result = response.message
            }
        } catch { self.error = error.displayMessage }
    }
}
