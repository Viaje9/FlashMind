import AVFoundation
import Combine

@MainActor
final class AudioPlayer: ObservableObject {
    @Published private(set) var loading: String?
    private var player: AVAudioPlayer?
    private var generation = UUID()

    func speak(_ text: String, word: Bool, api: WorkerClient) async throws {
        stop()
        let id = generation
        loading = text
        defer { if id == generation { loading = nil } }
        do {
            let data = try await api.speech(text, word: word)
            guard generation == id, !Task.isCancelled else { return }
            try play(data)
        } catch {
            if generation == id { throw error }
        }
    }

    func play(_ data: Data) throws {
        stop()
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playback, mode: .spokenAudio)
        try session.setActive(true)
        let player = try AVAudioPlayer(data: data)
        guard player.play() else { throw AppError("無法播放語音。") }
        self.player = player
    }

    func waitUntilFinished() async {
        let id = generation
        while id == generation && player?.isPlaying == true {
            do { try await Task.sleep(for: .milliseconds(80)) } catch { return }
        }
    }

    func stop() {
        generation = UUID()
        loading = nil
        player?.stop()
        if player != nil { try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation) }
        player = nil
    }
}
