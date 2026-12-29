import SwiftUI
import UniformTypeIdentifiers

struct DeckDetailView: View {
    let original: Deck
    @EnvironmentObject private var workspace: Workspace
    @Environment(\.dismiss) private var dismiss
    @State private var cards: [CardRow] = []
    @State private var loaded = false
    @State private var search = ""
    @State private var filter = "ALL"
    @State private var direction: Direction?
    @State private var ascending = true
    @State private var modal: Modal?
    @State private var studying = false
    @State private var deleted = false
    @State private var loadError: String?
    @State private var error: String?
    @State private var archive: ArchiveDocument?
    @State private var exporting = false
    @State private var preparing = false
    @State private var requestID = UUID()

    enum Modal: Identifiable {
        case card(String?), settings, limits, batch
        var id: String {
            switch self {
            case .card(let id): return "card-" + (id ?? "new")
            case .settings: return "settings"
            case .limits: return "limits"
            case .batch: return "batch"
            }
        }
    }

    private var deck: Deck { workspace.decks.first(where: { $0.id == original.id }) ?? original }
    private var filtered: [CardRow] {
        let predicate = CardFilter(status: filter, direction: direction, search: search)
        let matches = cards.filter(predicate.matches)
        return ascending ? matches : Array(matches.reversed())
    }

    var body: some View {
        List {
            Section {
                HStack {
                    Text("待複習 \(deck.due)").foregroundStyle(Color.ocean)
                    Spacer()
                    Text("新卡 \(deck.fresh)")
                    Spacer()
                    Text("已學 \(deck.studied)").foregroundStyle(.secondary)
                }.font(.subheadline.bold())
                if deck.pending > 0 {
                    Button("開始學習 \(deck.pending) 張") { studying = true }
                        .buttonStyle(PrimaryAction()).accessibilityIdentifier("deck-study")
                } else if deck.totalCount > 0 {
                    Button("目前沒有待學卡片，調整今日上限") { modal = .limits }
                }
            }
            Section {
                if let loadError {
                    Notice(message: loadError) { Task { await load() } }
                } else if !loaded {
                    ProgressView().frame(maxWidth: .infinity)
                } else if cards.isEmpty {
                    Button("新增第一張卡片") { modal = .card(nil) }
                } else if filtered.isEmpty {
                    Text("沒有符合的卡片").foregroundStyle(.secondary)
                } else {
                    ForEach(filtered) { card in
                        Button {
                            modal = .card(card.cardId)
                        } label: { CardListRow(card: card) }
                        .buttonStyle(.plain)
                    }
                }
            } header: {
                HStack {
                    Text("卡片 · \(deck.totalCount)")
                    Spacer()
                    Button { ascending.toggle() } label: {
                        Image(systemName: ascending ? "arrow.up" : "arrow.down")
                    }.accessibilityLabel("依到期日排序")
                    if deck.enableReverse {
                        Picker("方向", selection: $direction) {
                            Text("雙向").tag(nil as Direction?)
                            Text("正向").tag(Optional(Direction.forward))
                            Text("反向").tag(Optional(Direction.reverse))
                        }.labelsHidden()
                    }
                    Picker("篩選", selection: $filter) {
                        Text("全部").tag("ALL")
                        Text("新卡").tag("NEW")
                        Text("學習中").tag("LEARNING")
                        Text("複習").tag("REVIEW")
                        Text("重新學習").tag("RELEARNING")
                        Text("待加強").tag("NEEDS_WORK")
                        Text("熟練").tag("PROFICIENT")
                        Text("尚可").tag("FAIR")
                        Text("不穩定").tag("UNSTABLE")
                        Text("12 小時內到期").tag("12")
                        Text("一天內到期").tag("24")
                        Text("兩天內到期").tag("48")
                    }.labelsHidden()
                }
            }
        }
        .navigationTitle(deck.name)
        .searchable(text: $search, prompt: "搜尋單字或釋義")
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button { modal = .card(nil) } label: { Label("新增卡片", systemImage: "plus") }
                    .accessibilityIdentifier("card-new")
                Menu {
                    Button("牌組設定", systemImage: "slider.horizontal.3") { modal = .settings }
                    Button("只調整今天", systemImage: "calendar.badge.clock") { modal = .limits }
                    Button("批次匯入卡片", systemImage: "square.and.arrow.down") { modal = .batch }
                    Button("匯出牌組", systemImage: "square.and.arrow.up") { Task { await export() } }
                } label: {
                    if preparing { ProgressView() } else { Label("更多", systemImage: "ellipsis.circle") }
                }.disabled(preparing)
            }
        }
        .task { await load() }
        .refreshable { await reloadAll() }
        .sheet(item: $modal, onDismiss: {
            if deleted { dismiss() }
            else { Task { await load() } }
        }) { modal in
            switch modal {
            case .card(let id):
                CardEditor(deckID: deck.id, cardID: id) { Task { await workspace.refresh() } }
            case .settings: DeckEditor(deck: deck) { deleted = true }
            case .limits: DailyLimitView(deck: deck)
            case .batch: ImportView(target: .cards(deck)) { Task { await workspace.refresh() } }
            }
        }
        .fullScreenCover(isPresented: $studying, onDismiss: { Task { await reloadAll() } }) { StudyView(deck: deck) }
        .fileExporter(isPresented: $exporting, document: archive, contentType: .json,
                      defaultFilename: deck.name + ".json") { result in
            if case .failure(let reason) = result { error = reason.displayMessage }
            archive = nil
        }
        .failed($error)
    }

    private func reloadAll() async {
        await workspace.refresh()
        await load()
    }

    private func load() async {
        let id = UUID()
        requestID = id
        do {
            let rows: [CardRow] = try await workspace.api.get("decks/\(deck.id)/cards")
            guard requestID == id else { return }
            cards = rows.sorted(by: CardFilter.earlier)
            if !deck.enableReverse { direction = nil }
            loaded = true
            loadError = nil
        } catch { if requestID == id && !Task.isCancelled { loadError = error.displayMessage } }
    }

    private func export() async {
        preparing = true
        defer { preparing = false }
        do {
            let backup: DeckArchive = try await workspace.api.get("decks/\(deck.id)/export")
            archive = ArchiveDocument(backup)
            exporting = true
        } catch { self.error = error.displayMessage }
    }
}

private struct CardListRow: View {
    let card: CardRow
    var body: some View {
        HStack {
            VStack(alignment: .leading, spacing: 5) {
                Text(card.front).font(.headline)
                Text(card.summary).font(.subheadline).foregroundStyle(.secondary).lineLimit(2)
            }
            Spacer()
            VStack(alignment: .trailing, spacing: 4) {
                Text(card.direction.title).foregroundStyle(Color.ocean)
                Text(card.status).foregroundStyle(.secondary)
            }.font(.caption)
            Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
        }
        .padding(.vertical, 4).contentShape(Rectangle())
    }
}
