import SwiftUI

struct Notice: View {
    let message: String
    var retry: (() -> Void)?
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label(message, systemImage: "exclamationmark.circle")
                .font(.subheadline).fixedSize(horizontal: false, vertical: true)
            if let retry { Button("再試一次", action: retry).buttonStyle(.bordered) }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding().background(.orange.opacity(0.12), in: RoundedRectangle(cornerRadius: 14))
    }
}

extension View {
    func failed(_ error: Binding<String?>) -> some View {
        alert("未能完成操作", isPresented: Binding(get: { error.wrappedValue != nil },
                                               set: { if !$0 { error.wrappedValue = nil } })) {
            Button("好", role: .cancel) { error.wrappedValue = nil }
        } message: { Text(error.wrappedValue ?? "") }
    }
}

extension Binding where Value == String? {
    var text: Binding<String> {
        Binding<String>(get: { wrappedValue ?? "" }, set: { wrappedValue = $0 })
    }
}

struct EditorActions: ToolbarContent {
    @Environment(\.dismiss) private var dismiss
    var canSave: Bool
    var busy: Bool
    var save: () -> Void
    var body: some ToolbarContent {
        ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(busy) }
        ToolbarItem(placement: .confirmationAction) {
            if busy { ProgressView() }
            else { Button("儲存", action: save).disabled(!canSave) }
        }
    }
}

struct Pronunciation: View {
    @EnvironmentObject private var workspace: Workspace
    @EnvironmentObject private var audio: AudioPlayer
    let text: String
    var word = false
    @State private var error: String?

    var body: some View {
        Button {
            Task {
                do { try await audio.speak(text, word: word, api: workspace.api) }
                catch { self.error = error.displayMessage }
            }
        } label: {
            Group {
                if audio.loading == text { ProgressView() }
                else { Image(systemName: "speaker.wave.2.fill") }
            }
            .frame(width: 44, height: 44)
            .background(Color.ocean.opacity(0.1), in: Circle())
        }
        .buttonStyle(.borderless)
        .accessibilityLabel(word ? "播放單字" : "播放例句")
        .disabled(audio.loading == text).failed($error)
    }
}

// 每次從第一頁重讀都淘汰先前的結果，避免舊搜尋或舊游標覆蓋新資料。
@MainActor
final class Pages<Item: Decodable & Identifiable>: ObservableObject {
    @Published private(set) var items: [Item] = []
    @Published private(set) var cursor: String?
    @Published private(set) var loading = false
    @Published private(set) var error: String?
    private var generation = UUID()

    func load(_ api: WorkerClient, _ path: String, query: [String: String] = [:], more: Bool = false) async {
        if more && (loading || cursor == nil) { return }
        let id = UUID()
        generation = id
        var params = query
        if more { params["cursor"] = cursor }
        loading = true
        error = nil
        defer { if generation == id { loading = false } }
        do {
            let page: Envelope<[Item]> = try await api.page(path, query: params)
            guard id == generation, !Task.isCancelled else { return }
            let current = more ? items : []
            let known = Set(current.map(\.id))
            items = current + page.data.filter { !known.contains($0.id) }
            cursor = page.meta?.hasMore == true ? page.meta?.nextCursor : nil
        } catch {
            if generation == id && !Task.isCancelled { self.error = error.displayMessage }
        }
    }
}

struct PageFooter<Item: Decodable & Identifiable>: View {
    @ObservedObject var pages: Pages<Item>
    let empty: String
    let load: (Bool) -> Void

    var body: some View {
        if pages.loading { ProgressView().frame(maxWidth: .infinity) }
        else if let message = pages.error { Notice(message: message) { load(false) } }
        else if pages.items.isEmpty { Text(empty).foregroundStyle(.secondary) }
        else if pages.cursor != nil { Button("載入更多") { load(true) } }
    }
}
