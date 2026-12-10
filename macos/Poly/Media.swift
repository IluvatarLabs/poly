import AVFoundation
// Dictation recording, started by user action, in this process using AVAudioEngine (no external recording CLI). The
// page shows the transcript before inserting it into the message box; nothing is kept.
import Accelerate
import AppKit
import CoreAudio

@MainActor
final class Media {
    private var audioEngine: AVAudioEngine?
    private var recording: MediaRecording?
    private var deadline: Task<Void, Never>?
    private let transcription = MediaTranscription()

    static var microphoneConfigured: Bool {
        !(Bundle.main.object(forInfoDictionaryKey: "NSMicrophoneUsageDescription") as? String ?? "").isEmpty
    }

    func request(_ body: Any) async throws -> Any {
        guard let fields = body as? [String: Any], let action = fields["action"] as? String else {
            throw Self.failure("Name the media action.")
        }
        switch action {
        case "capabilities":
            return [
                "audio": Self.microphoneConfigured,
                "dictation": Self.microphoneConfigured && MediaTranscription.available,
            ]
        case "record":
            try await startRecording(
                device: fields["microphone"] as? String, noiseReduction: fields["noiseReduction"] as? Bool ?? true)
            return ["recording": true]
        // The input's loudest level since the last read, for the page's meter while it records.
        case "level": return ["level": recording?.level() ?? 0]
        case "stop": return try finishRecording()
        case "cancel":
            cancel()
            return [:] as [String: String]
        case "microphones": return Self.microphones()
        case "languages": return MediaTranscription.languages()
        case "transcribe":
            guard let data = fields["data"] as? String else { throw Self.failure("Give the dictation recording.") }
            let language = fields["language"] as? String
            return ["text": try await transcription.recognize(data: data, language: language)]
        default: throw Self.failure("Unknown media action.")
        }
    }

    static func failure(_ message: String) -> NSError {
        NSError(domain: "Poly.Media", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }

    func startRecording(device: String?, noiseReduction: Bool) async throws {
        guard Self.microphoneConfigured else { throw Self.failure("This build lacks NSMicrophoneUsageDescription.") }
        guard audioEngine == nil, recording == nil else { throw Self.failure("A recording is already active.") }
        guard await AVCaptureDevice.requestAccess(for: .audio) else {
            throw Self.failure("Allow microphone access for Poly in System Settings.")
        }
        // Recheck after the system permission prompt: a second window or request may have started meanwhile.
        guard recording == nil else { throw Self.failure("A recording is already active.") }
        let engine = AVAudioEngine()
        let input = engine.inputNode
        // Noise reduction is the system's own, not Poly's: macOS voice processing (noise suppression, echo cancellation
        // and gain), turned on before the device is chosen because it replaces the input's audio unit.
        if noiseReduction {
            try input.setVoiceProcessingEnabled(true)
            // Leave other apps' sound as loud as it was (voice processing ducks it by default).
            input.voiceProcessingOtherAudioDuckingConfiguration = .init(
                enableAdvancedDucking: false, duckingLevel: .min)
        }
        if let device, !device.isEmpty {
            guard let chosen = Self.microphones().first(where: { $0["id"] as? String == device }),
                let id = chosen["device"] as? UInt32
            else {
                throw Self.failure("The selected microphone is disconnected. Choose another microphone in Settings.")
            }
            try input.auAudioUnit.setDeviceID(id)
        }
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            throw Self.failure("The selected microphone has no input.")
        }
        let capture = try MediaRecording(format: format)
        // `@Sendable`: AVFAudio calls the tap on its own real-time queue; inferred main-actor isolation traps there (Swift 6).
        input.installTap(onBus: 0, bufferSize: 4096, format: format) { @Sendable buffer, _ in capture.write(buffer) }
        do { try engine.start() } catch {
            input.removeTap(onBus: 0)
            capture.discard()
            throw error
        }
        audioEngine = engine
        recording = capture
        deadline = Task { [weak self] in
            try? await Task.sleep(for: .seconds(60))
            guard !Task.isCancelled else { return }
            self?.stopInput()
        }
    }

    private func stopInput() {
        deadline?.cancel()
        deadline = nil
        audioEngine?.stop()
        audioEngine?.inputNode.removeTap(onBus: 0)
        audioEngine = nil
    }

    func finishRecording() throws -> [String: Any] {
        stopInput()
        guard let capture = recording else { throw Self.failure("No recording is active.") }
        recording = nil
        let data = try capture.finish()
        return ["type": "audio/wav", "data": data.base64EncodedString()]
    }

    func cancel() {
        transcription.cancel()
        stopInput()
        recording?.discard()
        recording = nil
    }

    static func microphones() -> [[String: Any]] {
        var property = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDevices, mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain)
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &property, 0, nil, &size) == noErr
        else { return [] }
        var devices = [AudioDeviceID](repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.size)
        guard
            AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &property, 0, nil, &size, &devices)
                == noErr
        else { return [] }
        return devices.compactMap { device in
            var streams = AudioObjectPropertyAddress(
                mSelector: kAudioDevicePropertyStreams, mScope: kAudioDevicePropertyScopeInput,
                mElement: kAudioObjectPropertyElementMain)
            var bytes: UInt32 = 0
            guard AudioObjectGetPropertyDataSize(device, &streams, 0, nil, &bytes) == noErr, bytes > 0 else {
                return nil
            }
            var nameProperty = AudioObjectPropertyAddress(
                mSelector: kAudioObjectPropertyName, mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain)
            var rawName: Unmanaged<CFString>?
            bytes = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
            guard AudioObjectGetPropertyData(device, &nameProperty, 0, nil, &bytes, &rawName) == noErr, let rawName
            else { return nil }
            let name = rawName.takeRetainedValue()
            var uidProperty = AudioObjectPropertyAddress(
                mSelector: kAudioDevicePropertyDeviceUID, mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain)
            var rawUID: Unmanaged<CFString>?
            bytes = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
            guard AudioObjectGetPropertyData(device, &uidProperty, 0, nil, &bytes, &rawUID) == noErr, let rawUID
            else { return nil }
            return ["id": rawUID.takeRetainedValue() as String, "name": name as String, "device": device]
        }
    }
}

// The audio render callback owns no UI state. File writes and closure are serialized; an I/O failure is returned
// when recording stops, never replaced with an empty successful clip. The temporary WAV is removed on every exit.
private final class MediaRecording: @unchecked Sendable {
    private let lock = NSLock()
    private let url = FileManager.default.temporaryDirectory.appendingPathComponent("poly-\(UUID().uuidString).wav")
    private var file: AVAudioFile?
    private var error: Error?
    private var frames: AVAudioFramePosition = 0
    private var peak: Float = 0
    private let limit: AVAudioFramePosition

    init(format: AVAudioFormat) throws {
        limit = AVAudioFramePosition(Double(18 * 1024 * 1024) / Double(format.channelCount * 2))
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: format.sampleRate,
            AVNumberOfChannelsKey: format.channelCount, AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false,
            AVLinearPCMIsBigEndianKey: false, AVLinearPCMIsNonInterleaved: false,
        ]
        file = try AVAudioFile(
            forWriting: url, settings: settings, commonFormat: format.commonFormat, interleaved: format.isInterleaved)
    }

    func write(_ buffer: AVAudioPCMBuffer) {
        var rms: Float = 0
        if let samples = buffer.floatChannelData?[0], buffer.frameLength > 0 {
            vDSP_rmsqv(samples, vDSP_Stride(buffer.stride), &rms, vDSP_Length(buffer.frameLength))
        }
        lock.lock()
        defer { lock.unlock() }
        peak = max(peak, rms)
        guard error == nil, file != nil else { return }
        guard frames + AVAudioFramePosition(buffer.frameLength) <= limit else {
            error = NSError(
                domain: "Poly.Media", code: 3,
                userInfo: [
                    NSLocalizedDescriptionKey:
                        "The recording exceeded its duration or size limit. Record a shorter clip."
                ])
            return
        }
        do {
            try file?.write(from: buffer)
            frames += AVAudioFramePosition(buffer.frameLength)
        } catch { self.error = error }
    }

    /// The first channel's loudest RMS since the last read (OpenWhispr's held peak between its meter's frames).
    func level() -> Float {
        lock.lock()
        defer { lock.unlock() }
        let value = peak
        peak = 0
        return value
    }

    func finish() throws -> Data {
        lock.lock()
        defer {
            lock.unlock()
            try? FileManager.default.removeItem(at: url)
        }
        file = nil
        if let error { throw error }
        guard frames > 0 else {
            throw NSError(
                domain: "Poly.Media", code: 2, userInfo: [NSLocalizedDescriptionKey: "The recording contains no audio."]
            )
        }
        return try Data(contentsOf: url)
    }

    func discard() {
        lock.lock()
        file = nil
        lock.unlock()
        try? FileManager.default.removeItem(at: url)
    }
    deinit { try? FileManager.default.removeItem(at: url) }
}
