import XCTest
@testable import FlashMind

final class AudioTests: XCTestCase {
    func testLiveTranscriptDeduplicatesAndGroupsBySpeakerAndTime() {
        var lines = LiveTranscript()
        lines.add(id: "2", role: "user", text: " world", start: 900, end: 1200)
        lines.add(id: "1", role: "user", text: "Hello", start: 0, end: 900)
        lines.add(id: "1", role: "user", text: "Hello", start: 0, end: 900)
        lines.add(id: "3", role: "assistant", text: "Hi", start: 1150, end: 1570)
        lines.add(id: "4", role: "user", text: "Bye", start: 5300, end: 5600)
        XCTAssertEqual(lines.groups.map(\.text), ["Hello world", "Hi", "Bye"])
        XCTAssertEqual(lines.groups.map(\.role), ["user", "assistant", "user"])
    }

    func testPauseRequiresSpeechBeforeSilence() {
        let quiet = Data(repeating: 0, count: 4800)
        let loud = Data(repeating: 12, count: 4800)
        var detector = PauseDetector()
        for _ in 0..<30 { XCTAssertFalse(detector.accept(quiet)) }
        for _ in 0..<6 { XCTAssertFalse(detector.accept(loud)) }
        for _ in 0..<12 { XCTAssertFalse(detector.accept(quiet)) }
        XCTAssertTrue(detector.accept(quiet))
    }

    func testPCMHeaderMatchesWorkerFormat() {
        let samples = Data([0x00, 0x00, 0xff, 0x7f])
        let wav = PCM.wave(samples)
        XCTAssertEqual(wav.count, 48)
        XCTAssertEqual(String(decoding: wav.prefix(4), as: UTF8.self), "RIFF")
        XCTAssertEqual(Array(wav[22..<28]), [1, 0, 192, 93, 0, 0])
        XCTAssertEqual(Array(wav[34..<36]), [16, 0])
        XCTAssertEqual(wav.suffix(4), samples)
    }
}
