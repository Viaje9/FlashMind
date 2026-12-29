import SwiftUI

struct PracticeView: View {
    @EnvironmentObject private var workspace: Workspace
    @StateObject private var sessions = Pages<PracticeSession>()
    @State private var context: PracticeContext?
    @State private var selected: PracticeSession?
    @State private var removing: PracticeSession?
    @State private var busy = false
    @State private var error: String?
    @State private var settings = false
    @State private var assistant = false

    var body: some View {
        List {
            Section {
                Button { Task { await create() } } label: {
                    HStack(spacing: 16) {
                        Image(systemName: "waveform").font(.largeTitle).foregroundStyle(Color.aqua)
                        VStack(alignment: .leading, spacing: 5) {
                            Text("開始口說練習").font(.title3.bold())
                            Text("語音或文字對話").font(.subheadline).foregroundStyle(.white.opacity(0.75))
                        }
                        Spacer()
                        if busy { ProgressView().tint(.white) }
                        else { Image(systemName: "play.circle.fill").font(.title).foregroundStyle(Color.aqua) }
                    }
                    .foregroundStyle(.white).padding(.vertical, 12).contentShape(Rectangle())
                }.buttonStyle(.plain).disabled(busy).listRowBackground(Color.ink)
            }
            if let plan = context?.nextPractice {
                Section("下一次練習") {
                    PlanView(plan: plan)
                }
            }
            Section {
                NavigationLink { TopicList() } label: {
                    Label("主題對話", systemImage: "bubble.left.and.bubble.right.fill")
                }
                Button { assistant = true } label: { Label("英語學習助理", systemImage: "sparkles") }
            }
            Section("口說紀錄") {
                ForEach(sessions.items) { entry in
                    Button {
                        selected = entry
                    } label: {
                        VStack(alignment: .leading, spacing: 6) {
                            HStack(alignment: .firstTextBaseline) {
                                Text(entry.title).font(.headline).lineLimit(2)
                                Spacer()
                                if entry.reviewed {
                                    Image(systemName: "checkmark.seal.fill").foregroundStyle(.green).accessibilityLabel("已整理")
                                }
                            }
                            if let summary = entry.summary { Text(summary).lineLimit(2).foregroundStyle(.secondary) }
                            Text("\(PracticeClock.label(entry.startedAt)) · \(entry.messageCount) 則訊息")
                                .font(.caption).foregroundStyle(.secondary)
                        }.padding(.vertical, 5).contentShape(Rectangle())
                    }.buttonStyle(.plain)
                    .swipeActions(allowsFullSwipe: false) {
                        Button("刪除", role: .destructive) { removing = entry }
                    }
                }
                PageFooter(pages: sessions, empty: "還沒有口說紀錄") { more in
                    Task { await sessions.load(workspace.api, "speaking/sessions", more: more) }
                }
            }
        }
        .navigationTitle("練習")
        .toolbar { Button { settings = true } label: { Label("設定", systemImage: "gearshape") } }
        .sheet(isPresented: $settings) { SettingsView() }
        .sheet(isPresented: $assistant) { AssistantView() }
        .task { await refresh() }
        .refreshable { await refresh() }
        .fullScreenCover(item: $selected, onDismiss: { Task { await refresh() } }) { session in
            PracticeRoom(session: session, workspace: workspace, context: context)
        }
        .confirmationDialog("永久刪除這場口說紀錄及本機錄音？", isPresented: Binding(get: { removing != nil },
                                                                     set: { if !$0 { removing = nil } }),
                            titleVisibility: .visible, presenting: removing) { item in
            Button("刪除", role: .destructive) { Task { await remove(item) } }
        }
        .failed($error)
    }

    private func refresh() async {
        await sessions.load(workspace.api, "speaking/sessions")
        do {
            let data: PracticeContext = try await workspace.api.get("speaking/practice-context")
            if data.userId == workspace.user.id { context = data }
        } catch {
            if !Task.isCancelled { context = nil }
        }
    }

    private func create() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        let payload = SessionCreation(expectedUserId: workspace.user.id, clientSessionId: UUID().uuidString,
                                      title: "口說練習 · " + Date.now.formatted(date: .abbreviated, time: .shortened),
                                      startedAt: PracticeClock.timestamp())
        do { selected = try await workspace.api.send("speaking/sessions", payload) }
        catch { self.error = error.displayMessage }
    }

    private func remove(_ item: PracticeSession) async {
        do {
            try await workspace.api.delete("speaking/sessions/\(item.id)")
            try workspace.disk.remove(item.id)
        } catch { self.error = error.displayMessage }
        await refresh()
    }
}

struct PlanView: View {
    let plan: PracticePlan
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(plan.topic).font(.headline)
            Text(plan.speakingGoal).font(.subheadline)
            ForEach(plan.guidingQuestions.indices, id: \.self) { i in
                Text("• " + plan.guidingQuestions[i]).font(.callout).foregroundStyle(.secondary)
            }
            if !plan.recallTargets.isEmpty {
                Text(plan.recallTargets.joined(separator: " · ")).font(.subheadline.bold()).foregroundStyle(Color.ocean)
            }
        }.padding(.vertical, 5)
    }
}

struct AssistantView: View {
    var context = ""
    @EnvironmentObject private var workspace: Workspace
    @Environment(\.dismiss) private var dismiss
    @AppStorage("assistantEffort") private var effort = ""
    @State private var lines: [ChatLine] = []
    @State private var text = ""
    @State private var busy = false
    @State private var partial = ""
    @State private var error: String?

    var body: some View {
        NavigationStack {
            ThreadScroll(change: lines.count + partial.count) {
                if lines.isEmpty {
                    Text(context.isEmpty ? "可以問我英文用法、例句或牌組裡的單字。" : "這次提問會附上目前的卡片或練習內容。")
                        .font(.callout).foregroundStyle(.secondary)
                }
                ForEach(lines.indices, id: \.self) { index in
                    ChatBubble(text: lines[index].content, user: lines[index].role == "user")
                }
                if busy {
                    ChatBubble(text: text, user: true)
                    if !partial.isEmpty { ChatBubble(text: partial, user: false, allowTranslate: false) }
                }
            }
            .safeAreaInset(edge: .bottom) {
                Composer(text: $text, prompt: "問一個問題", limit: 4000, busy: busy) { Task { await ask() } }
            }
            .navigationTitle("英語學習助理").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("完成") { dismiss() } }
                ToolbarItem(placement: .primaryAction) {
                    Menu {
                        Picker("推理強度", selection: $effort) {
                            Text("伺服器預設").tag("")
                            Text("關閉").tag("none")
                            Text("低").tag("low")
                            Text("中").tag("medium")
                            Text("高").tag("high")
                            Text("更高").tag("xhigh")
                            Text("最高").tag("max")
                        }
                    } label: { Label("推理強度", systemImage: "slider.horizontal.3") }
                    .disabled(busy)
                }
            }
            .failed($error)
        }
    }

    private func ask() async {
        guard !busy, let value = text.nonempty else { return }
        busy = true
        defer { busy = false; partial = "" }
        var contextLines: [ChatLine] = []
        if !context.isEmpty { contextLines.append(ChatLine(role: "user", content: String(context.prefix(4000)))) }
        let history = lines.suffix(24).map { ChatLine(role: $0.role, content: String($0.content.prefix(4000))) }
        let request = ChatRequest(message: value, history: contextLines + history, effort: effort.nonempty)
        do {
            let result: ChatReply = try await workspace.api.stream("speaking/assistant/chat/stream", request) {
                partial += $0
            }
            lines.append(ChatLine(role: "user", content: value))
            lines.append(ChatLine(role: "assistant", content: result.reply))
            text = ""
        } catch { self.error = error.displayMessage }
    }
}

struct PracticeReviewView: View {
    let result: PracticeResult
    var body: some View {
        VStack(alignment: .leading, spacing: 15) {
            Label("練習摘要", systemImage: "text.alignleft").font(.headline).foregroundStyle(Color.ocean)
            Text(result.summary).textSelection(.enabled)
            Divider()
            Text("這次的回顧").font(.headline)
            Text(result.review).textSelection(.enabled)
            if !result.actualUses.isEmpty {
                Text("實際用過的單字").font(.headline)
                ForEach(result.actualUses) { item in
                    VStack(alignment: .leading, spacing: 6) {
                        Text(item.term).bold().foregroundStyle(Color.ocean)
                        Text(item.expressionContext).font(.subheadline)
                        ExampleView(sentence: item.naturalSentence, translation: nil)
                        ForEach(item.evidence.indices, id: \.self) { i in
                            Text("「" + item.evidence[i].quote + "」").font(.footnote).foregroundStyle(.secondary)
                        }
                    }
                }
            }
            if !result.recommendations.isEmpty {
                Text("下次可以試試").font(.headline)
                ForEach(result.recommendations) { item in
                    Text(item.term).bold().foregroundStyle(Color.ocean)
                    Text(item.recommendationReason).font(.subheadline)
                    ExampleView(sentence: item.naturalSentence, translation: nil)
                }
            }
            Divider()
            Text("下一次練習").font(.headline)
            PlanView(plan: result.nextPractice)
        }.padding(18).background(Color.panel, in: RoundedRectangle(cornerRadius: 20))
    }
}
