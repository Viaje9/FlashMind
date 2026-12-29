import AVFoundation
import Combine

@MainActor
final class VoiceSession: ObservableObject {
    enum Phase { case idle, connecting, recording, waiting, closing }

    @Published private(set) var phase: Phase = .idle
    @Published private(set) var visible: [VoiceLine] = []
    @Published var error: String?

    private var mode: VoiceMode = .turn
    private var socket: URLSessionWebSocketTask?
    private var engine: SpeechEngine?
    private var inputTask: Task<Void, Never>?
    private var receiveTask: Task<Void, Never>?
    private var timeout: Task<Void, Never>?
    private var grace: Task<Void, Never>?
    private var live = LiveTranscript()
    private var turns: [VoiceLine] = []
    private var userText = ""
    private var replyText = ""
    private var recorded = Data()
    private var replyAudio = Data()
    private var responseDone = false
    private var generation = UUID()
    private var completion: (([VoiceLine]) -> Void)?
    private var remember: ((String) -> Void)?

    var active: Bool { phase != .idle }

    func start(api: WorkerClient, mode: VoiceMode, configuration: VoiceConfiguration,
               remember: @escaping (String) -> Void, completion: @escaping ([VoiceLine]) -> Void) {
        guard !active else { return }
        self.mode = mode
        self.completion = completion
        self.remember = remember
        phase = .connecting
        error = nil
        let id = generation
        receiveTask = Task { [weak self] in
            do {
                let permission = await AVAudioApplication.requestRecordPermission()
                guard !Task.isCancelled, self?.generation == id else { return }
                guard permission else { throw AppError("請到 iOS 設定中允許 FlashMind 使用麥克風。") }
                let socket = try api.realtime()
                self?.socket = socket
                socket.resume()
                self?.limit(seconds: 30, message: "語音連線逾時，請重新連線。")
                let config = try JSONEncoder().encode(configuration)
                try await socket.send(.string(String(decoding: config, as: UTF8.self)))
                while !Task.isCancelled {
                    let message = try await socket.receive()
                    guard self?.generation == id else { return }
                    let data: Data
                    switch message {
                    case .string(let text): data = Data(text.utf8)
                    case .data(let value): data = value
                    @unknown default: continue
                    }
                    try self?.handle(JSONDecoder().decode(VoiceEvent.self, from: data))
                }
            } catch {
                guard self?.generation == id else { return }
                if let code = (self?.socket?.response as? HTTPURLResponse)?.statusCode, code == 401 {
                    api.onExpired?()
                }
                self?.finish(reason: self?.phase == .closing ? nil : error.displayMessage)
            }
        }
    }

    private func limit(seconds: Int, message: String) {
        timeout?.cancel()
        timeout = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(seconds)) } catch { return }
            self?.finish(reason: message)
        }
    }

    private func beginRecording() throws {
        guard phase == .connecting, let socket else { return }
        let audio = SpeechEngine()
        engine = audio
        let packets = try audio.start(duplex: !mode.isTurn)
        phase = .recording
        let id = generation
        limit(seconds: mode.isTurn ? 120 : 1800, message: "已達本次錄音時間上限。")
        inputTask = Task { [weak self] in
            do {
                var detector = PauseDetector()
                for try await packet in packets {
                    guard self?.generation == id, !Task.isCancelled else { return }
                    if self?.mode.isTurn == true { self?.recorded.append(packet) }
                    if self?.mode == .automatic && detector.accept(packet) {
                        self?.stopRecording()
                    }
                    let data = try JSONEncoder().encode(["type": "input_audio_buffer.append", "audio": packet.base64EncodedString()])
                    try await socket.send(.string(String(decoding: data, as: UTF8.self)))
                }
                guard self?.generation == id, !Task.isCancelled else { return }
                switch self?.mode {
                case .turn, .automatic:
                    guard (self?.recorded.count ?? 0) >= 9600 else { throw AppError("錄音太短，請再說一次。") }
                    try await socket.send(.string(#"{"type":"input_audio_buffer.commit"}"#))
                case .live: try await socket.send(.string(#"{"type":"session.close"}"#))
                default: break
                }
            } catch {
                if self?.generation == id { self?.finish(reason: error.displayMessage) }
            }
        }
    }

    func stopRecording() {
        guard phase == .recording else { return }
        engine?.finishInput()
        engine?.stop()
        switch mode {
        case .turn, .automatic:
            phase = .waiting
            limit(seconds: 65, message: "回覆逾時，錄音已停止。")
        case .live:
            phase = .closing
            limit(seconds: 16, message: "連線已關閉，僅保留收到的逐字稿。")
        case .duplex:
            finish()
        }
    }

    private func handle(_ event: VoiceEvent) throws {
        switch event.type {
        case "flashmind.session.ready": try beginRecording()
        case "error": throw AppError(event.error?.message ?? "口說服務暫時無法使用。")
        case "flashmind.memory.updated":
            if let value = event.memory { remember?(value) }
        case "session.closed": finish()
        case "session.input_transcript.delta", "session.output_transcript.delta":
            live.add(id: event.event_id ?? UUID().uuidString,
                     role: event.type == "session.input_transcript.delta" ? "user" : "assistant",
                     text: event.delta ?? "", start: event.start_ms ?? 0, end: event.end_ms ?? 0)
            visible = live.groups
        case "input_audio_buffer.speech_started":
            if mode == .duplex {
                engine?.interruptPlayback()
                if !replyText.isEmpty || responseDone { captureTurn() }
            }
        case "conversation.item.input_audio_transcription.completed":
            userText = event.transcript?.trimmed ?? ""
        case "response.output_audio.delta", "session.output_audio.delta":
            if let delta = event.delta, let data = Data(base64Encoded: delta) {
                if mode.isTurn { replyAudio.append(data) }
                else if phase == .recording { engine?.play(data) }
            }
        case "response.output_audio_transcript.delta": replyText += event.delta ?? ""
        case "response.output_audio_transcript.done", "response.output_audio_transcript.completed":
            replyText = event.transcript?.nonempty ?? replyText
        case "response.done": responseDone = true
        default: return
        }
        guard mode != .live && active else { return }
        visible = turns + currentLines(audio: false)
        guard responseDone, !replyText.isEmpty else { return }
        if userText.isEmpty {
            if grace == nil {
                grace = Task { [weak self] in
                    do { try await Task.sleep(for: .milliseconds(1500)) } catch { return }
                    self?.completeTurn()
                }
            }
        } else {
            completeTurn()
        }
    }

    private func currentLines(audio: Bool) -> [VoiceLine] {
        var lines: [VoiceLine] = []
        if !userText.isEmpty || (audio && !recorded.isEmpty) {
            lines.append(VoiceLine(role: "user", text: userText,
                                   audio: audio && !recorded.isEmpty ? PCM.wave(recorded) : nil))
        }
        if !replyText.isEmpty {
            lines.append(VoiceLine(role: "assistant", text: replyText.trimmed,
                                   audio: audio && !replyAudio.isEmpty ? PCM.wave(replyAudio) : nil))
        }
        return lines
    }

    private func completeTurn() {
        if mode.isTurn { finish() }
        else { captureTurn() }
    }

    private func captureTurn() {
        grace?.cancel()
        grace = nil
        turns += currentLines(audio: true)
        visible = turns
        recorded = Data()
        replyAudio = Data()
        userText = ""
        replyText = ""
        responseDone = false
    }

    func finish(reason: String? = nil, discard: Bool = false) {
        guard active else { return }
        let wasRecording = phase == .recording
        generation = UUID()
        phase = .idle
        timeout?.cancel()
        grace?.cancel()
        inputTask?.cancel()
        receiveTask?.cancel()
        engine?.stop()
        engine = nil
        socket?.cancel(with: .normalClosure, reason: nil)
        socket = nil
        if wasRecording && mode.isTurn { recorded = Data() }
        captureTurn()
        let lines = mode == .live ? live.groups : turns
        let callback = completion
        live = LiveTranscript()
        turns = []
        visible = []
        completion = nil
        remember = nil
        if let reason { error = reason }
        if !discard { callback?(lines) }
    }
}
