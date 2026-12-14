// Dictation recording, started by user action, in this process using AVAudioEngine (no external recording CLI). Audio
// is recorded as 16 kHz mono 16-bit PCM WAV into a single overwritten temp cache file and transcribed directly in
// Swift with no artificial duration or size limit; the last clip stays cached for retry until the next dictation.
import AVFoundation
import Accelerate
import AppKit
import AudioToolbox
import CoreAudio
import Darwin

@MainActor
final class Media {
    private var audioEngine: AVAudioEngine?
    private var recording: MediaRecording?
    private var startingRecording = false
    private var lastRecordingURL: URL?
    private var lastNoiseReduction = true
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
            let dictation: Bool
            if Self.microphoneConfigured {
                dictation = await MediaTranscription.available
            } else {
                dictation = false
            }
            return [
                "audio": Self.microphoneConfigured,
                "dictation": dictation,
            ]
        case "record":
            try await startRecording(
                device: fields["microphone"] as? String, noiseReduction: fields["noiseReduction"] as? Bool ?? true)
            return ["recording": true]
        // The input's loudest level since the last read, for the page's meter while it records.
        case "level": return ["level": recording?.level() ?? 0]
        case "stop":
            return try await stopAndTranscribe(
                language: fields["language"] as? String,
                noiseReduction: fields["noiseReduction"] as? Bool ?? lastNoiseReduction)
        case "retry":
            return try await retryTranscription(
                language: fields["language"] as? String,
                noiseReduction: fields["noiseReduction"] as? Bool ?? lastNoiseReduction)
        case "cancel":
            cancel()
            return [:] as [String: String]
        case "microphones": return Self.microphones()
        case "languages": return await MediaTranscription.languages()
        default: throw Self.failure("Unknown media action.")
        }
    }

    nonisolated static func failure(_ message: String) -> NSError {
        NSError(domain: "Poly.Media", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }

    private static func selectInputDevice(_ deviceID: AudioDeviceID, on input: AVAudioInputNode) throws {
        guard let audioUnit = input.audioUnit else {
            throw Self.failure("The selected microphone could not be opened.")
        }
        var selected = deviceID
        let setStatus = AudioUnitSetProperty(
            audioUnit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &selected,
            UInt32(MemoryLayout<AudioDeviceID>.size))
        guard setStatus == noErr else {
            throw Self.failure("Could not switch to the selected microphone (CoreAudio error \(setStatus)).")
        }
        var actual: AudioDeviceID = kAudioObjectUnknown
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        let getStatus = AudioUnitGetProperty(
            audioUnit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &actual, &size)
        guard getStatus == noErr, actual == selected else {
            throw Self.failure("The selected microphone could not be activated. Choose another microphone in Settings.")
        }
    }

    private static func verifyInputDevice(_ expected: AudioDeviceID, on input: AVAudioInputNode) -> Bool {
        guard let audioUnit = input.audioUnit else { return false }
        var actual: AudioDeviceID = kAudioObjectUnknown
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        return AudioUnitGetProperty(
            audioUnit, kAudioOutputUnitProperty_CurrentDevice, kAudioUnitScope_Global, 0, &actual, &size) == noErr
            && actual == expected
    }

    func startRecording(device: String?, noiseReduction: Bool) async throws {
        guard Self.microphoneConfigured else { throw Self.failure("This build lacks NSMicrophoneUsageDescription.") }
        guard !startingRecording, audioEngine == nil, recording == nil else {
            throw Self.failure("A recording is already active.")
        }
        guard !transcription.isActive else { throw Self.failure("A transcription is already running.") }
        startingRecording = true
        defer { startingRecording = false }
        guard await AVCaptureDevice.requestAccess(for: .audio) else {
            throw Self.failure("Allow microphone access for Poly in System Settings.")
        }
        // Recheck after the system permission prompt: a second window, request, or retry may have started meanwhile.
        guard audioEngine == nil, recording == nil else { throw Self.failure("A recording is already active.") }
        guard !transcription.isActive else { throw Self.failure("A transcription is already running.") }
        let engine = AVAudioEngine()
        let input = engine.inputNode
        // Never enable AUVoiceIO (`setVoiceProcessingEnabled(true)`): on macOS it forces an aggregate device that
        // breaks selecting non-default USB/external microphones. Noise reduction runs offline via Apple's neural
        // `AUSoundIsolation` effect right before transcription instead.
        var selectedDeviceID: AudioDeviceID?
        if let device, !device.isEmpty {
            guard let chosen = Self.microphones().first(where: { $0["id"] as? String == device }),
                let id = chosen["device"] as? AudioDeviceID
            else {
                throw Self.failure("The selected microphone is disconnected. Choose another microphone in Settings.")
            }
            try Self.selectInputDevice(id, on: input)
            selectedDeviceID = id
        }
        // Read `inputFormat(forBus: 0)` (hardware format of the bound AUHAL device), not `outputFormat(forBus: 0)`,
        // which stays stale after changing `CurrentDevice` and delivers zero frames on USB mics.
        let format = input.inputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            throw Self.failure("The selected microphone has no input.")
        }
        lastNoiseReduction = noiseReduction
        lastRecordingURL = nil
        let capture = try MediaRecording(format: format)
        // `@Sendable`: AVFAudio calls the tap on its own real-time queue; inferred main-actor isolation traps there (Swift 6).
        input.installTap(onBus: 0, bufferSize: 4096, format: format) { @Sendable buffer, _ in capture.write(buffer) }
        do {
            try engine.start()
            if let selectedDeviceID, !Self.verifyInputDevice(selectedDeviceID, on: input) {
                throw Self.failure(
                    "The selected microphone could not stay active. Choose another microphone in Settings.")
            }
        } catch {
            engine.stop()
            input.removeTap(onBus: 0)
            capture.discard()
            throw error
        }
        audioEngine = engine
        recording = capture
    }

    private func stopInput() {
        audioEngine?.stop()
        audioEngine?.inputNode.removeTap(onBus: 0)
        audioEngine = nil
    }

    func stopAndTranscribe(language: String?, noiseReduction: Bool) async throws -> [String: Any] {
        stopInput()
        guard let capture = recording else { throw Self.failure("No recording is active.") }
        recording = nil
        let captured = try capture.finish()
        lastRecordingURL = captured.url
        let result = try await transcription.recognize(
            url: captured.url, language: language, noiseReduction: noiseReduction)
        var payload: [String: Any] = ["text": result.text]
        let warnings = [captured.warning, result.warning].compactMap { $0 }
        if !warnings.isEmpty { payload["warning"] = warnings.joined(separator: " ") }
        return payload
    }

    func retryTranscription(language: String?, noiseReduction: Bool) async throws -> [String: Any] {
        guard !startingRecording, audioEngine == nil, recording == nil else {
            throw Self.failure("Finish or cancel the active recording first.")
        }
        guard !transcription.isActive else { throw Self.failure("A transcription is already running.") }
        let url = lastRecordingURL ?? MediaRecording.cacheURL
        guard FileManager.default.fileExists(atPath: url.path) else {
            throw Self.failure("No cached dictation recording is available to retry.")
        }
        lastRecordingURL = url
        let result = try await transcription.recognize(url: url, language: language, noiseReduction: noiseReduction)
        var payload: [String: Any] = ["text": result.text]
        if let warning = result.warning { payload["warning"] = warning }
        return payload
    }

    /// Cancels any active transcription or in-progress recording. Never deletes a finished `lastRecordingURL` so
    /// post-error cleanup (`finally`) preserves the cached clip for retry.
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

// The audio render callback owns no UI state. Multi-channel inputs are mixed to mono Float32 before resampling so
// stereo and discrete multi-channel audio interfaces never drop a channel. Writes go directly to a single overwritten
// 16 kHz mono 16-bit PCM WAV (~32 KB/s) with no artificial duration or size cap. On an I/O failure after frames were
// already captured, the file is closed immediately and `finish()` still returns everything recorded so far.
private final class MediaRecording: @unchecked Sendable {
    static let cacheURL = FileManager.default.temporaryDirectory.appendingPathComponent("poly-last-dictation.wav")
    private static let targetSampleRate: Double = 16_000

    private let lock = NSLock()
    private let url = MediaRecording.cacheURL
    private let downmixFormat: AVAudioFormat?
    private let converter: AVAudioConverter?
    private let sampleRateRatio: Double
    private var file: AVAudioFile?
    private var writeError: Error?
    private var frames: AVAudioFramePosition = 0
    private var hasInput = false
    private var peak: Float = 0
    private var kept = false

    init(format: AVAudioFormat) throws {
        try Self.prepareCacheFile(at: url)
        let monoInput =
            format.channelCount > 1
            ? AVAudioFormat(standardFormatWithSampleRate: format.sampleRate, channels: 1) : nil
        let converterInput = monoInput ?? format
        let targetFormat = AVAudioFormat(
            commonFormat: .pcmFormatInt16, sampleRate: Self.targetSampleRate, channels: 1, interleaved: true)
        let chosenConverter: AVAudioConverter?
        let fileFormat: AVAudioFormat
        let sameFormat =
            targetFormat.map {
                converterInput.sampleRate == $0.sampleRate && converterInput.channelCount == $0.channelCount
                    && converterInput.commonFormat == $0.commonFormat
                    && converterInput.isInterleaved == $0.isInterleaved
            } ?? true
        if let targetFormat, !sameFormat, let audioConverter = AVAudioConverter(from: converterInput, to: targetFormat)
        {
            chosenConverter = audioConverter
            fileFormat = targetFormat
        } else {
            chosenConverter = nil
            fileFormat = converterInput
        }
        downmixFormat = monoInput
        converter = chosenConverter
        sampleRateRatio = fileFormat.sampleRate / converterInput.sampleRate
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatLinearPCM,
            AVSampleRateKey: fileFormat.sampleRate,
            AVNumberOfChannelsKey: fileFormat.channelCount,
            AVLinearPCMBitDepthKey: 16,
            AVLinearPCMIsFloatKey: false,
            AVLinearPCMIsBigEndianKey: false,
            AVLinearPCMIsNonInterleaved: false,
        ]
        do {
            file = try AVAudioFile(
                forWriting: url, settings: settings, commonFormat: fileFormat.commonFormat,
                interleaved: fileFormat.isInterleaved)
        } catch {
            try? FileManager.default.removeItem(at: url)
            throw error
        }
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    }

    private static func prepareCacheFile(at url: URL) throws {
        try? FileManager.default.removeItem(at: url)
        let fd = open(url.path, O_CREAT | O_TRUNC | O_WRONLY | O_NOFOLLOW, 0o600)
        guard fd >= 0 else {
            throw NSError(
                domain: NSPOSIXErrorDomain, code: Int(errno),
                userInfo: [NSLocalizedDescriptionKey: "Could not create the dictation cache file."])
        }
        close(fd)
    }

    /// Mixes any multi-channel PCM buffer (non-interleaved or interleaved Float32/Int16/Int32) down to mono Float32
    /// by averaging across all channels so signals on any input channel (e.g. Input 2 or discrete 4ch) are preserved.
    private static func downmixToMono(_ buffer: AVAudioPCMBuffer, format: AVAudioFormat) -> AVAudioPCMBuffer? {
        let frameCount = Int(buffer.frameLength)
        let channels = Int(buffer.format.channelCount)
        guard frameCount > 0, channels > 1,
            let mono = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: buffer.frameLength),
            let dst = mono.floatChannelData?[0]
        else { return nil }
        mono.frameLength = buffer.frameLength
        if let src = buffer.floatChannelData {
            var scale = Float(1.0 / Double(channels))
            if buffer.format.isInterleaved {
                let stride = vDSP_Stride(buffer.stride)
                vDSP_vsmul(src[0], stride, &scale, dst, 1, vDSP_Length(frameCount))
                for ch in 1..<channels {
                    vDSP_vsma(src[0].advanced(by: ch), stride, &scale, dst, 1, dst, 1, vDSP_Length(frameCount))
                }
            } else {
                vDSP_vsmul(src[0], 1, &scale, dst, 1, vDSP_Length(frameCount))
                for ch in 1..<channels {
                    vDSP_vsma(src[ch], 1, &scale, dst, 1, dst, 1, vDSP_Length(frameCount))
                }
            }
            return mono
        }
        if let src = buffer.int16ChannelData {
            let norm = Float(1.0 / (32_768.0 * Double(channels)))
            if buffer.format.isInterleaved {
                let base = src[0]
                for frame in 0..<frameCount {
                    var sum: Float = 0
                    let row = frame * channels
                    for ch in 0..<channels { sum += Float(base[row + ch]) }
                    dst[frame] = sum * norm
                }
            } else {
                for frame in 0..<frameCount {
                    var sum: Float = 0
                    for ch in 0..<channels { sum += Float(src[ch][frame]) }
                    dst[frame] = sum * norm
                }
            }
            return mono
        }
        if let src = buffer.int32ChannelData {
            let norm = Float(1.0 / (2_147_483_648.0 * Double(channels)))
            if buffer.format.isInterleaved {
                let base = src[0]
                for frame in 0..<frameCount {
                    var sum: Float = 0
                    let row = frame * channels
                    for ch in 0..<channels { sum += Float(base[row + ch]) }
                    dst[frame] = sum * norm
                }
            } else {
                for frame in 0..<frameCount {
                    var sum: Float = 0
                    for ch in 0..<channels { sum += Float(src[ch][frame]) }
                    dst[frame] = sum * norm
                }
            }
            return mono
        }
        return nil
    }

    private static func rmsLevel(of buffer: AVAudioPCMBuffer) -> Float {
        let count = Int(buffer.frameLength)
        guard count > 0 else { return 0 }
        var rms: Float = 0
        if let samples = buffer.floatChannelData?[0] {
            vDSP_rmsqv(samples, vDSP_Stride(buffer.stride), &rms, vDSP_Length(count))
            return rms
        }
        if let samples = buffer.int16ChannelData?[0] {
            let stride = buffer.stride
            var sum: Double = 0
            for index in 0..<count {
                let sample = Double(samples[index * stride]) / 32_768.0
                sum += sample * sample
            }
            return Float(sqrt(sum / Double(count)))
        }
        if let samples = buffer.int32ChannelData?[0] {
            let stride = buffer.stride
            var sum: Double = 0
            for index in 0..<count {
                let sample = Double(samples[index * stride]) / 2_147_483_648.0
                sum += sample * sample
            }
            return Float(sqrt(sum / Double(count)))
        }
        return 0
    }

    func write(_ buffer: AVAudioPCMBuffer) {
        guard buffer.frameLength > 0 else { return }
        let sourceBuffer = downmixFormat.flatMap { Self.downmixToMono(buffer, format: $0) } ?? buffer
        let rms = Self.rmsLevel(of: sourceBuffer)
        lock.lock()
        defer { lock.unlock() }
        peak = max(peak, rms)
        guard writeError == nil, let file else { return }
        hasInput = true
        do {
            if let converter {
                let capacity = max(
                    AVAudioFrameCount(ceil(Double(sourceBuffer.frameLength) * sampleRateRatio)) + 1024, 1024)
                var provided = false
                while true {
                    guard let converted = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: capacity)
                    else {
                        throw Media.failure("Could not allocate an audio buffer.")
                    }
                    var convertError: NSError?
                    let status = converter.convert(to: converted, error: &convertError) { _, outStatus in
                        if provided {
                            outStatus.pointee = .noDataNow
                            return nil
                        }
                        provided = true
                        outStatus.pointee = .haveData
                        return sourceBuffer
                    }
                    if status == .error {
                        throw convertError ?? Media.failure("Could not convert dictation audio.")
                    }
                    if converted.frameLength > 0 {
                        try file.write(from: converted)
                        frames += AVAudioFramePosition(converted.frameLength)
                    }
                    if status != .haveData || converted.frameLength == 0 { break }
                }
            } else {
                try file.write(from: sourceBuffer)
                frames += AVAudioFramePosition(sourceBuffer.frameLength)
            }
        } catch {
            // Stop further writes and close the file immediately so already-recorded frames stay readable on disk.
            writeError = error
            self.file = nil
        }
    }

    /// The mixed input's loudest RMS since the last read (OpenWhispr's held peak between its meter's frames).
    func level() -> Float {
        lock.lock()
        defer { lock.unlock() }
        let value = peak
        peak = 0
        return value
    }

    func finish() throws -> (url: URL, warning: String?) {
        lock.lock()
        defer { lock.unlock() }
        if let converter, let file, writeError == nil, hasInput {
            while let tail = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: 2048) {
                var flushError: NSError?
                let status = converter.convert(to: tail, error: &flushError) { _, outStatus in
                    outStatus.pointee = .endOfStream
                    return nil
                }
                if status == .error || tail.frameLength == 0 { break }
                do {
                    try file.write(from: tail)
                    frames += AVAudioFramePosition(tail.frameLength)
                } catch {
                    writeError = error
                    break
                }
                if status == .endOfStream { break }
            }
        }
        file = nil
        if frames > 0 {
            kept = true
            let warning = writeError.map {
                "Recording stopped writing early (\($0.localizedDescription)). Transcribing what was captured so far."
            }
            return (url, warning)
        }
        try? FileManager.default.removeItem(at: url)
        if let writeError { throw writeError }
        throw NSError(
            domain: "Poly.Media", code: 2, userInfo: [NSLocalizedDescriptionKey: "The recording contains no audio."])
    }

    func discard() {
        lock.lock()
        let shouldRemove = !kept
        file = nil
        lock.unlock()
        if shouldRemove { try? FileManager.default.removeItem(at: url) }
    }

    deinit {
        if !kept { try? FileManager.default.removeItem(at: url) }
    }
}
