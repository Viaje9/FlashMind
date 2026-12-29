import SwiftUI
import UIKit

struct ChatBubble: View {
    let text: String
    let user: Bool
    var translation: String? = nil
    var allowTranslate = true
    @EnvironmentObject private var workspace: Workspace
    @State private var translated: String?
    @State private var translating = false
    @State private var error: String?

    var body: some View {
        HStack {
            if user { Spacer(minLength: 25) }
            VStack(alignment: .leading, spacing: 9) {
                Text(text).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                if let value = translated ?? translation {
                    Divider()
                    Text(value).font(.callout).foregroundStyle(.secondary).textSelection(.enabled)
                }
                if translating { ProgressView() }
            }
            .padding(14)
            .background(user ? Color.ocean.opacity(0.14) : Color.panel, in: RoundedRectangle(cornerRadius: 19))
            .contextMenu {
                if allowTranslate && !text.isEmpty && text.count <= 4000 {
                    Button("翻譯成繁體中文", systemImage: "character.bubble") { Task { await translate() } }
                }
                if !text.isEmpty && text.count <= 500 {
                    Button("播放句子", systemImage: "speaker.wave.2") {
                        Task {
                            do { try await workspace.audio.speak(text, word: false, api: workspace.api) }
                            catch { self.error = error.displayMessage }
                        }
                    }
                }
                Button("複製文字", systemImage: "doc.on.doc") { UIPasteboard.general.string = text }
            }
            if !user { Spacer(minLength: 25) }
        }
        .accessibilityLabel((user ? "我，" : "助理，") + text)
        .failed($error)
    }

    private func translate() async {
        translating = true
        defer { translating = false }
        do {
            translated = try await workspace.api.translate(text)
        } catch { self.error = error.displayMessage }
    }
}

struct Composer: View {
    @Binding var text: String
    let prompt: String
    let limit: Int
    let busy: Bool
    let send: () -> Void

    var body: some View {
        VStack(spacing: 4) {
            if text.count > limit { Text("訊息上限為 \(limit) 字。").font(.caption).foregroundStyle(.red) }
            HStack(alignment: .bottom, spacing: 10) {
                TextField(prompt, text: $text, axis: .vertical).lineLimit(1...5)
                    .padding(12).background(Color.panel, in: RoundedRectangle(cornerRadius: 20))
                    .disabled(busy)
                Button(action: send) {
                    if busy { ProgressView().frame(width: 44, height: 44) }
                    else { Image(systemName: "arrow.up.circle.fill").font(.system(size: 36)).frame(width: 44, height: 44) }
                }
                .disabled(busy || text.nonempty == nil || text.count > limit)
                .accessibilityLabel("送出")
            }
        }.padding(.horizontal).padding(.vertical, 10).background(.bar)
    }
}

struct ThreadScroll<Content: View>: View {
    let change: Int
    @ViewBuilder let content: () -> Content

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 12) {
                    content()
                    Color.clear.frame(height: 1).id("end")
                }.padding().frame(maxWidth: 700).frame(maxWidth: .infinity)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(Color.surface)
            .onChange(of: change, initial: true) { _, _ in proxy.scrollTo("end", anchor: .bottom) }
        }
    }
}
