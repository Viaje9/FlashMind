import AVFoundation

enum PCM {
    static let rate = 24_000.0

    // 與 Worker 的單聲道、16 位元、小端序 PCM 一致。
    static func wave(_ samples: Data) -> Data {
        var data = Data("RIFF".utf8)
        func append<T: FixedWidthInteger>(_ sample: T) {
            var value = sample.littleEndian
            withUnsafeBytes(of: &value) { data.append(contentsOf: $0) }
        }
        append(UInt32(36 + samples.count))
        data.append(Data("WAVEfmt ".utf8))
        append(UInt32(16))
        append(UInt16(1))
        append(UInt16(1))
        append(UInt32(rate))
        append(UInt32(rate * 2))
        append(UInt16(2))
        append(UInt16(16))
        data.append(Data("data".utf8))
        append(UInt32(samples.count))
        data.append(samples)
        return data
    }
}

// 轉換器只在單一麥克風 tap 使用，音訊回呼不存取主執行緒的 UI 狀態。
private final class MicrophoneTap {
    let converter: AVAudioConverter
    let output: AVAudioFormat
    let sink: AsyncThrowingStream<Data, Error>.Continuation

    init(input: AVAudioFormat, sink: AsyncThrowingStream<Data, Error>.Continuation) throws {
        guard input.sampleRate > 0, input.channelCount > 0,
              let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: PCM.rate,
                                         channels: 1, interleaved: false),
              let converter = AVAudioConverter(from: input, to: format) else {
            throw AppError("目前的音訊裝置不支援錄音。")
        }
        self.converter = converter
        output = format
        self.sink = sink
    }

    func receive(_ input: AVAudioPCMBuffer, at time: AVAudioTime) {
        let count = ceil(Double(input.frameLength) * PCM.rate / input.format.sampleRate)
        guard let buffer = AVAudioPCMBuffer(pcmFormat: output, frameCapacity: AVAudioFrameCount(count + 64)) else { return }
        var supplied = false
        var error: NSError?
        let status = converter.convert(to: buffer, error: &error) { _, state in
            if supplied { state.pointee = .noDataNow; return nil }
            supplied = true
            state.pointee = .haveData
            return input
        }
        guard status != .error else {
            sink.finish(throwing: AppError("錄音轉換失敗，請檢查音訊裝置。"))
            return
        }
        if let channel = buffer.int16ChannelData?[0], buffer.frameLength > 0 {
            let packet = Data(bytes: channel, count: Int(buffer.frameLength) * 2)
            if case .dropped = sink.yield(packet) {
                sink.finish(throwing: AppError("網路傳輸速度不足，已停止錄音。"))
            }
        }
    }
}

@MainActor
final class SpeechEngine {
    private let engine = AVAudioEngine()
    private let player = AVAudioPlayerNode()
    private var sink: AsyncThrowingStream<Data, Error>.Continuation?
    private var playback: AVAudioFormat?
    private var recording = false
    private var active = false

    func start(duplex: Bool) throws -> AsyncThrowingStream<Data, Error> {
        let audio = AVAudioSession.sharedInstance()
        try audio.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetooth])
        try audio.setActive(true)
        active = true
        let input = engine.inputNode
        if duplex { try input.setVoiceProcessingEnabled(true) }
        let source = input.outputFormat(forBus: 0)
        let (stream, continuation) = AsyncThrowingStream<Data, Error>.makeStream(bufferingPolicy: .bufferingOldest(150))
        let tap = try MicrophoneTap(input: source, sink: continuation)
        sink = continuation
        if duplex {
            guard let format = AVAudioFormat(standardFormatWithSampleRate: PCM.rate, channels: 1) else {
                throw AppError("無法初始化語音播放。")
            }
            playback = format
            engine.attach(player)
            engine.connect(player, to: engine.mainMixerNode, format: format)
        }
        input.installTap(onBus: 0, bufferSize: 2048, format: source, block: tap.receive)
        recording = true
        engine.prepare()
        try engine.start()
        if duplex { player.play() }
        return stream
    }

    func play(_ pcm: Data) {
        guard let playback, pcm.count >= 2, engine.isRunning else { return }
        let frames = AVAudioFrameCount(pcm.count / 2)
        guard let buffer = AVAudioPCMBuffer(pcmFormat: playback, frameCapacity: frames),
              let channel = buffer.floatChannelData?[0] else { return }
        buffer.frameLength = frames
        pcm.withUnsafeBytes { (bytes: UnsafeRawBufferPointer) in
            for index in 0..<Int(frames) {
                let sample = bytes.loadUnaligned(fromByteOffset: index * 2, as: Int16.self)
                channel[index] = Float(Int16(littleEndian: sample)) / 32768
            }
        }
        player.scheduleBuffer(buffer)
    }

    func interruptPlayback() {
        guard playback != nil, engine.isRunning else { return }
        player.stop()
        player.play()
    }

    func finishInput() {
        if recording { engine.inputNode.removeTap(onBus: 0); recording = false }
        sink?.finish()
        sink = nil
    }

    func stop() {
        finishInput()
        if playback != nil { player.stop() }
        engine.stop()
        if active {
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            active = false
        }
    }
}

// 24 kHz 的 PCM 音量偵測。先累積 200 ms 的人聲，再等 1.3 秒停頓。
struct PauseDetector {
    private var spoken = 0
    private var quiet = 0

    mutating func accept(_ packet: Data) -> Bool {
        let count = packet.count / 2
        guard count > 0 else { return false }
        let energy = packet.withUnsafeBytes { (data: UnsafeRawBufferPointer) -> Double in
            var sum = 0.0
            for i in 0..<count {
                let value = Double(Int16(littleEndian: data.loadUnaligned(fromByteOffset: i * 2, as: Int16.self)))
                sum += value * value
            }
            return sum / Double(count)
        }
        if energy > 450 * 450 {
            spoken += count
            quiet = 0
        } else {
            quiet += count
            if spoken < 4800 && quiet >= 12000 { spoken = 0 }
        }
        return spoken >= 4800 && quiet >= 31200
    }
}
