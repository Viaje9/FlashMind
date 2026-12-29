import SwiftUI

struct DecksView: View {
    @EnvironmentObject private var workspace: Workspace
    @State private var settings = false
    @State private var creating = false
    @State private var importing = false
    @State private var study: Deck?
    @State private var filter = ""

    private var filtered: [Deck] {
        workspace.decks.filter { filter.trimmed.isEmpty || $0.name.localizedCaseInsensitiveContains(filter.trimmed) }
    }

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 14) {
                if filter.isEmpty, workspace.loaded {
                    TodayPanel(decks: workspace.decks) { study = $0 }
                }
                if let error = workspace.deckError {
                    Notice(message: error) { Task { await workspace.refresh() } }
                } else if !workspace.loaded {
                    ProgressView("載入牌組…").frame(maxWidth: .infinity).padding()
                }
                if workspace.loaded {
                    HStack {
                        Text("我的牌組").font(.title3.bold())
                        Text("\(filtered.count)").font(.subheadline.monospacedDigit()).foregroundStyle(.secondary)
                        Spacer()
                        Button { creating = true } label: { Label("新增", systemImage: "plus") }
                            .accessibilityIdentifier("deck-new")
                    }.padding(.top, 10)
                    if workspace.decks.isEmpty {
                        ContentUnavailableView {
                            Label("建立第一個牌組", systemImage: "rectangle.stack.badge.plus")
                        } description: {
                            Text("按主題整理單字，也可以從網頁版匯出的 JSON 檔案開始。")
                        } actions: {
                            Button("新增牌組") { creating = true }.buttonStyle(.borderedProminent)
                            Button("匯入牌組") { importing = true }
                        }
                    } else if filtered.isEmpty {
                        ContentUnavailableView.search(text: filter)
                    }
                    ForEach(filtered) { deck in
                        NavigationLink {
                            DeckDetailView(original: deck)
                        } label: { DeckTile(deck: deck) }
                        .buttonStyle(.plain).accessibilityIdentifier("deck-" + deck.id)
                    }
                }
            }
            .padding(18).frame(maxWidth: 700).frame(maxWidth: .infinity)
        }
        .background(Color.surface)
        .navigationTitle("FlashMind")
        .searchable(text: $filter, prompt: "尋找牌組")
        .refreshable { await workspace.refresh() }
        .toolbar {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button { importing = true } label: { Label("匯入牌組", systemImage: "square.and.arrow.down") }
                Button { settings = true } label: { Label("設定", systemImage: "gearshape") }
            }
        }
        .sheet(isPresented: $settings) { SettingsView() }
        .sheet(isPresented: $creating) { DeckEditor() }
        .sheet(isPresented: $importing) { ImportView(target: .deck) { Task { await workspace.refresh() } } }
        .fullScreenCover(item: $study, onDismiss: { Task { await workspace.refresh() } }) { StudyView(deck: $0) }
    }
}

struct SettingsView: View {
    @EnvironmentObject private var workspace: Workspace
    @EnvironmentObject private var session: Session
    @Environment(\.dismiss) private var dismiss
    @AppStorage("autoPronounce") private var autoPronounce = false
    @AppStorage("voice") private var voice = "marin"
    @AppStorage("playSpokenReply") private var playReply = true
    @AppStorage("showTranscript") private var showTranscript = true
    @State private var prompt = ""
    @State private var memory = ""
    @State private var clearRecordings = false
    @State private var previewing = false
    @State private var notice: String?
    @State private var confirming = false

    var body: some View {
        NavigationStack {
            Form {
                Section("帳號") {
                    Label(workspace.user.email, systemImage: "person.crop.circle")
                    Text(workspace.api.site.origin).font(.footnote).foregroundStyle(.secondary).textSelection(.enabled)
                }
                Section("複習") {
                    Reminder()
                    Toggle("顯示英文時自動播放單字", isOn: $autoPronounce)
                    Text("每日上限、反向學習與間隔設定可以在各牌組中調整。").font(.footnote).foregroundStyle(.secondary)
                }
                Section("口說練習") {
                    Toggle("自動播放單次語音回覆", isOn: $playReply)
                    Toggle("練習時顯示逐字稿", isOn: $showTranscript)
                    Toggle("自動翻譯最新回覆", isOn: $workspace.autoTranslate)
                    Text("開啟後，每次練習收到的最後一則助理回覆會另外送給 AI 翻譯並同步到紀錄，可能產生費用。")
                        .font(.footnote).foregroundStyle(.secondary)
                    Picker("語音", selection: $voice) {
                        ForEach(["marin", "cedar", "alloy", "ash", "ballad", "coral", "echo", "sage", "shimmer", "verse"], id: \.self) {
                            Text($0.capitalized).tag($0)
                        }
                    }
                    if ["alloy", "ash", "coral", "echo", "sage", "shimmer"].contains(voice) {
                        Button("試聽這個聲音", systemImage: "play.circle") { Task { await previewVoice() } }
                            .disabled(previewing)
                    } else {
                        Text("此聲音只可用於即時口說，沒有試聽音檔。").font(.footnote).foregroundStyle(.secondary)
                    }
                    TextField("自訂練習指示（選填）", text: $prompt, axis: .vertical).lineLimit(2...8)
                        .onChange(of: prompt) { _, text in if text.count > 3000 { prompt = String(text.prefix(3000)) } }
                    Text("指示會保存在這台裝置，並隨練習送給 AI。請勿填入敏感資料。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                Section("口說記憶") {
                    Toggle("允許 AI 更新記憶", isOn: $workspace.autoMemory)
                    TextField("想讓語音助理記住的事", text: $memory, axis: .vertical).lineLimit(2...6)
                        .onChange(of: memory) { _, text in if text.count > 1200 { memory = String(text.prefix(1200)) } }
                    Text("記憶依登入帳號保存在裝置上，語音練習時會送給 AI。關閉自動更新後仍可手動清空。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
                Section("錄音") {
                    Toggle("保留輪流說與停頓送出的錄音", isOn: $workspace.saveAudio)
                    Button("清除此帳號的本機錄音", role: .destructive) { clearRecordings = true }
                        .confirmationDialog("只清除本機音檔，雲端文字紀錄會保留。", isPresented: $clearRecordings, titleVisibility: .visible) {
                            Button("清除錄音", role: .destructive) {
                                workspace.audio.stop()
                                do { try workspace.disk.clearAudio() } catch { notice = error.displayMessage }
                            }
                        }
                }
                Section {
                    if let error = session.message { Notice(message: error) }
                    Button("登出", role: .destructive) { confirming = true }.disabled(session.busy)
                }
            }
            .onAppear {
                prompt = UserDefaults.standard.string(forKey: workspace.promptKey) ?? ""
                memory = UserDefaults.standard.string(forKey: workspace.memoryKey) ?? ""
            }
            .onDisappear {
                UserDefaults.standard.set(prompt.trimmed, forKey: workspace.promptKey)
                UserDefaults.standard.set(memory.trimmed, forKey: workspace.memoryKey)
                workspace.audio.stop()
            }
            .failed($notice)
            .navigationTitle("設定").navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("完成") { dismiss() }.disabled(session.busy) }
            .confirmationDialog("從這台裝置登出？", isPresented: $confirming, titleVisibility: .visible) {
                Button("登出", role: .destructive) { Task { await session.signOut() } }
            }
        }
    }

    private func previewVoice() async {
        struct Preview: Decodable { let audioBase64: String }
        previewing = true
        defer { previewing = false }
        do {
            let result: Preview = try await workspace.api.send("speaking/voice-preview", ["voice": voice])
            guard let audio = Data(base64Encoded: result.audioBase64) else { throw AppError("試聽音訊無效。") }
            try workspace.audio.play(audio)
        } catch { notice = error.displayMessage }
    }
}
