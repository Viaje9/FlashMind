import SwiftUI
import AVFoundation

struct PracticeRoom: View {
    let context: PracticeContext?
    @EnvironmentObject private var workspace: Workspace
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase
    @StateObject private var log: PracticeLog
    @StateObject private var voice = VoiceSession()
    @AppStorage("voice") private var speaker = "marin"
    @AppStorage("voiceMode") private var mode = VoiceMode.turn
    @AppStorage("playSpokenReply") private var playReply = true
    @AppStorage("showTranscript") private var showTranscript = true
    @State private var continuous = false
    @State private var text = ""
    @State private var discussing = false
    @State private var confirmClose = false
    @State private var clipping: PracticeMessage?

    init(session: PracticeSession, workspace: Workspace, context: PracticeContext?) {
        self.context = context
        _log = StateObject(wrappedValue: PracticeLog(session, workspace: workspace))
    }

    private var instruction: String {
        UserDefaults.standard.string(forKey: workspace.promptKey)?.nonempty ??
        "你是 CEFR B1 學習者的英語對話夥伴。用簡單自然的英文回應對方的內容，每次一兩句，最後問一個相關問題。對話中只在對方要求時糾正英文，留待練習後再回顧。"
    }

    var body: some View {
        NavigationStack {
            Group {
                if log.loaded { room }
                else if log.busy { ProgressView("正在讀取練習…") }
                else { Button("重新載入") { Task { await log.load() } } }
            }
            .navigationTitle(log.session.title).navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("關閉") {
                        if voice.active || continuous || log.waiting { confirmClose = true }
                        else { dismiss() }
                    }.disabled(log.busy && !continuous)
                }
                ToolbarItem(placement: .primaryAction) {
                    if log.loaded && log.session.editable && log.result == nil && !log.messages.isEmpty {
                        Button(log.pending.review == nil ? "整理回顧" : "查看草稿") { Task { await log.analyze() } }
                            .disabled(log.busy || voice.active || continuous || log.waiting)
                    }
                }
            }
            .confirmationDialog("離開口說練習？", isPresented: $confirmClose, titleVisibility: .visible) {
                if voice.active || continuous {
                    Button("停止錄音並保留已收到的對話") { stopVoice() }
                } else {
                    Button("關閉，稍後回來補傳") { dismiss() }
                }
            }
            .task { if !log.loaded { await log.load() } }
            .onChange(of: phase) { _, value in
                if value == .background { stopVoice() }
            }
            .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.interruptionNotification)) { _ in
                continuous = false
                voice.finish(reason: "音訊遭中斷，已停止收音。")
            }
            .onDisappear {
                continuous = false
                voice.finish(discard: true)
                workspace.audio.stop()
            }
            .sheet(isPresented: $log.reviewPresented) { preview }
            .sheet(isPresented: $discussing) {
                if let result = log.result { AssistantView(context: result.summary + "\n" + result.review) }
            }
            .sheet(item: $clipping) { item in ExpressionEditor(seed: ExpressionInput(text: item.text)) }
            .failed($voice.error)
            .failed(Binding(get: { log.reviewPresented ? nil : log.error }, set: { log.error = $0 }))
        }
    }

    private var room: some View {
        ThreadScroll(change: log.messages.count + voice.visible.reduce(0) { $0 + $1.text.count }) {
            if log.messages.isEmpty && !voice.active {
                ContentUnavailableView("今天想聊什麼？", systemImage: "waveform",
                                       description: Text("可以打字，也可以點麥克風。長按訊息能翻譯或播放例句。"))
                if let plan = context?.nextPractice { PlanView(plan: plan) }
            }
            if !showTranscript && log.editable && !log.messages.isEmpty {
                Button("顯示逐字稿（\(log.messages.count) 則）") { showTranscript = true }
            }
            ForEach(showTranscript || !log.editable ? log.messages : []) { message in
                ChatBubble(text: message.display, user: message.role == "user", translation: message.translatedText)
                    .disabled(voice.active || continuous)
                HStack {
                    if message.hasOriginalAudio && audioAvailable(message) {
                        Button("播放原音", systemImage: "play.circle") { replay(message) }
                    }
                    if message.text.nonempty != nil && message.text.count <= 500 {
                        Button("收藏", systemImage: "bookmark") { clipping = message }
                    }
                }
                .font(.caption).frame(maxWidth: .infinity, alignment: message.role == "user" ? .trailing : .leading)
                .disabled(voice.active || continuous)
            }
            ForEach(showTranscript ? voice.visible : []) { line in
                ChatBubble(text: line.text, user: line.role == "user", allowTranslate: false).disabled(true)
            }
            if log.busy { ProgressView().frame(maxWidth: .infinity) }
            ForEach(log.previous) { Text($0.text).padding().background(Color.panel, in: RoundedRectangle(cornerRadius: 18)) }
            if let result = log.result {
                PracticeReviewView(result: result)
                Button("繼續討論這份回顧", systemImage: "bubble.left.and.bubble.right") { discussing = true }
                    .buttonStyle(PrimaryAction())
            }
        }
        .safeAreaInset(edge: .bottom) {
            if log.waiting && !log.busy {
                Notice(message: "部分文字尚未同步，請先補傳再繼續。") { Task { await log.retry() } }.padding()
            } else if log.editable {
                tools
            } else if log.pending.review != nil {
                Button("確認或捨棄回顧草稿") { log.reviewPresented = true }
                    .buttonStyle(PrimaryAction()).padding()
            }
        }
    }

    private var tools: some View {
        VStack(spacing: 0) {
            if voice.active {
                VStack(spacing: 10) {
                    switch voice.phase {
                    case .connecting:
                        ProgressView("正在連線…")
                        Button("取消連線") { stopVoice() }
                    case .recording:
                        Label("收音中 · \(mode.title)", systemImage: "waveform").foregroundStyle(.red)
                        Button(mode.isTurn ? "說完了，送出" : "結束即時對談") { voice.stopRecording() }
                            .buttonStyle(PrimaryAction())
                        if continuous {
                            Button("結束自動收音") { continuous = false; voice.stopRecording() }
                        }
                    case .waiting, .closing:
                        ProgressView(voice.phase == .waiting ? "正在等候回覆…" : "正在收尾…")
                        Button("停止等候") { stopVoice() }
                    case .idle: EmptyView()
                    }
                }.padding()
            } else if continuous {
                Button("結束自動收音模式") { stopVoice() }.buttonStyle(.bordered).padding()
            } else {
                VStack(spacing: 8) {
                    HStack {
                        Picker("語音模式", selection: $mode) {
                            ForEach(VoiceMode.allCases, id: \.self) { Text($0.title).tag($0) }
                        }.pickerStyle(.menu).frame(maxWidth: .infinity)
                        Button { continuous = mode == .automatic; startVoice() } label: {
                            Image(systemName: "mic.fill").font(.title3).foregroundStyle(.white)
                                .frame(width: 48, height: 48).background(Color.ink, in: Circle())
                        }.accessibilityLabel("開始錄音")
                    }
                    if mode == .automatic {
                        Text("停頓後送出，回覆播完後會再次收音，直到你結束。").font(.caption.bold())
                    }
                    Text("語音會經由 FlashMind 傳給 AI，逐字稿同步至帳號。")
                        .font(.caption).foregroundStyle(.secondary)
                }.padding(.horizontal).padding(.top, 10).disabled(log.busy)
                Composer(text: $text, prompt: "用英文聊聊", limit: 1000, busy: log.busy) {
                    guard let value = text.nonempty else { return }
                    Task { if await log.textTurn(value, prompt: instruction) { text = "" } }
                }
            }
        }.background(.bar)
    }

    private var preview: some View {
        NavigationStack {
            ScrollView {
                if let draft = log.pending.review {
                    VStack(spacing: 18) {
                        PracticeReviewView(result: draft.result)
                        Text("確認儲存會更新目標單字，之後無法再追加訊息。")
                            .font(.footnote).foregroundStyle(.secondary)
                        if let error = log.error { Notice(message: error) }
                        if log.busy { ProgressView() }
                        Button("確認儲存回顧") { Task { await log.submitReview() } }.buttonStyle(PrimaryAction())
                        Button("捨棄草稿，繼續練習", role: .destructive) { log.discardPreview() }
                    }.padding().disabled(log.busy)
                }
            }
            .background(Color.surface)
            .navigationTitle("回顧草稿").navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("稍後") { log.reviewPresented = false }.disabled(log.busy) }
            .interactiveDismissDisabled(log.busy)
        }
    }

    private func stopVoice() {
        continuous = false
        voice.finish()
        workspace.audio.stop()
    }

    private func startVoice() {
        workspace.audio.stop()
        let history = log.messages.filter { $0.text.nonempty != nil }.suffix(30).map {
            VoiceConfiguration.PreviousMessage(role: $0.role, text: $0.text)
        }
        let config = VoiceConfiguration(voice: speaker, interactionMode: mode.rawValue, instructions: instruction,
                                        history: history, lastPractice: context?.lastPractice, nextPractice: context?.nextPractice,
                                        memory: UserDefaults.standard.string(forKey: workspace.memoryKey)?.nonempty,
                                        autoMemoryEnabled: workspace.autoMemory)
        voice.start(api: workspace.api, mode: mode, configuration: config) { memory in
            if workspace.autoMemory { UserDefaults.standard.set(String(memory.prefix(1200)), forKey: workspace.memoryKey) }
        } completion: { lines in
            if lines.isEmpty || voice.error != nil { continuous = false }
            if !lines.isEmpty, playReply, let last = lines.last, last.role == "assistant", let audio = last.audio, phase == .active {
                do { try workspace.audio.play(audio) } catch { log.error = error.displayMessage }
            }
            guard !lines.isEmpty else { return }
            Task {
                await log.voiceTurn(lines, saveAudio: workspace.saveAudio)
                guard continuous else { return }
                await workspace.audio.waitUntilFinished()
                if continuous && phase == .active && !log.waiting && log.error == nil && voice.error == nil {
                    startVoice()
                } else { continuous = false }
            }
        }
    }

    private func audioAvailable(_ message: PracticeMessage) -> Bool {
        FileManager.default.fileExists(atPath: workspace.disk.audioURL(message.id, session: log.session.id).path)
    }

    private func replay(_ message: PracticeMessage) {
        do {
            let data = try Data(contentsOf: workspace.disk.audioURL(message.id, session: log.session.id))
            try workspace.audio.play(data)
        } catch { log.error = error.displayMessage }
    }
}
