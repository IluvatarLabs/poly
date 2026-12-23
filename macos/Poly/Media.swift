// Dictation recording, started by user action, using AVCaptureSession + AVCaptureAudioDataOutput on dedicated serial
// capture/sample queues (off the main thread, avoiding both AVAudioEngine/AUHAL CoreAudio listener leaks and Bluetooth
// HFP/SCO main-thread stalls). AVCaptureAudioDataOutput delivers 16 kHz mono 16-bit PCM directly into a single
// overwritten temp WAV file (with optional live PCM16 chunk streaming); the last clip stays cached for retry.
import AVFoundation
import CoreAudio
import CoreMedia
import Darwin

@MainActor
final class Media {
    private let captureQueue = DispatchQueue(label: "dev.poly.Poly.media.capture")
    private let sampleQueue = DispatchQueue(label: "dev.poly.Poly.media.samples", qos: .userInitiated)
    private var captureHandle: CaptureHandle?
    private var recording: MediaRecording?
    private var startingRecording = false
    private var stoppingRecording = false
    private var idleWaiters: [CheckedContinuation<Void, Never>] = []
    private var sessionGeneration: UInt64 = 0
    private var lastRecordingURL: URL?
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
            let appleSpeech = Self.microphoneConfigured ? await MediaTranscription.available : false
            return [
                "audio": Self.microphoneConfigured,
                "dictation": Self.microphoneConfigured,
                "appleSpeech": appleSpeech,
            ]
        case "record":
            let started = try await startRecording(
                device: fields["microphone"] as? String,
                streamChunks: fields["streamChunks"] as? Bool ?? false)
            var payload: [String: Any] = ["recording": true, "streaming": started.streaming]
            if let notice = started.notice { payload["notice"] = notice }
            return payload
        // The input's loudest level since the last read, for the page's meter while it records, and any notice.
        case "level":
            var payload: [String: Any] = ["level": recording?.level() ?? 0]
            if let notice = recording?.takeNotice() { payload["notice"] = notice }
            return payload
        case "drainChunks":
            guard let recording else { return ["level": Float(0), "pcm16Base64": ""] }
            let drained = recording.drainChunks()
            var payload: [String: Any] = [
                "level": drained.level,
                "pcm16Base64": drained.data.isEmpty ? "" : drained.data.base64EncodedString(),
            ]
            if let notice = recording.takeNotice() { payload["notice"] = notice }
            return payload
        case "stopAudio": return try await stopAudio()
        case "retryAudio": return try retryAudio()
        case "appleTranscribe":
            return try await appleTranscribe(
                wavPath: fields["wavPath"] as? String,
                language: fields["language"] as? String,
                noiseReduction: fields["noiseReduction"] as? Bool ?? false,
                contextualStrings: Self.parseContextualStrings(fields["contextualStrings"]))
        case "cancel":
            await cancelAndWait()
            return [:] as [String: String]
        case "microphones": return await Self.microphones()
        default: throw Self.failure("Unknown media action.")
        }
    }

    private static func parseContextualStrings(_ raw: Any?) -> [String] {
        guard let items = raw as? [Any] else { return [] }
        return items.compactMap { ($0 as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    private static func validatedWavURL(_ wavPath: String?, fallback: URL) throws -> URL {
        guard let wavPath, !wavPath.isEmpty else { return fallback }
        guard !wavPath.hasSuffix("/"), !wavPath.contains("\0") else {
            throw Self.failure("Invalid dictation audio path.")
        }
        let expectedName = MediaRecording.cacheURL.lastPathComponent
        let rawURL = URL(fileURLWithPath: wavPath).standardizedFileURL
        let tempDir = FileManager.default.temporaryDirectory.standardizedFileURL.resolvingSymlinksInPath()
        let resolvedParent = rawURL.deletingLastPathComponent().standardizedFileURL.resolvingSymlinksInPath()
        guard rawURL.lastPathComponent == expectedName, resolvedParent.path == tempDir.path else {
            throw Self.failure("Invalid dictation audio path.")
        }
        let candidate = resolvedParent.appendingPathComponent(expectedName)
        var st = stat()
        guard lstat(candidate.path, &st) == 0 else {
            throw Self.failure(
                errno == ENOENT
                    ? "No cached dictation recording is available to retry."
                    : "Invalid dictation audio path.")
        }
        guard (st.st_mode & S_IFMT) == S_IFREG else { throw Self.failure("Invalid dictation audio path.") }
        return candidate
    }

    nonisolated static func failure(_ message: String) -> NSError {
        NSError(domain: "Poly.Media", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }

    private func notifyIfIdle() {
        guard !startingRecording, !stoppingRecording, !idleWaiters.isEmpty else { return }
        let waiters = idleWaiters
        idleWaiters.removeAll()
        for waiter in waiters { waiter.resume() }
    }

    func startRecording(device: String?, streamChunks: Bool = false) async throws -> (
        streaming: Bool, notice: String?
    ) {
        guard Self.microphoneConfigured else { throw Self.failure("This build lacks NSMicrophoneUsageDescription.") }
        guard !startingRecording, !stoppingRecording, captureHandle == nil, recording == nil else {
            throw Self.failure("A recording is already active.")
        }
        guard !transcription.isActive else { throw Self.failure("A transcription is already running.") }
        startingRecording = true
        sessionGeneration &+= 1
        let gen = sessionGeneration
        defer {
            startingRecording = false
            notifyIfIdle()
        }

        guard await AVCaptureDevice.requestAccess(for: .audio) else {
            throw Self.failure("Allow microphone access for Poly in System Settings.")
        }
        guard gen == sessionGeneration else { throw Self.failure("Dictation was cancelled.") }
        // Recheck after the system permission prompt: a second window, request, or retry may have started meanwhile.
        guard !stoppingRecording, captureHandle == nil, recording == nil else {
            throw Self.failure("A recording is already active.")
        }
        guard !transcription.isActive else { throw Self.failure("A transcription is already running.") }

        lastRecordingURL = nil
        let queue = captureQueue
        let samples = sampleQueue
        let started: (handle: CaptureHandle, capture: MediaRecording, notice: String?) =
            try await withCheckedThrowingContinuation { continuation in
                queue.async {
                    do {
                        continuation.resume(
                            returning: try CaptureHandle.start(
                                deviceUID: device, streamChunks: streamChunks, captureQueue: queue, sampleQueue: samples
                            ))
                    } catch {
                        continuation.resume(throwing: error)
                    }
                }
            }

        if gen != sessionGeneration {
            await started.handle.stop(drainSamples: true)
            started.capture.discard()
            throw Self.failure("Dictation was cancelled.")
        }

        captureHandle = started.handle
        recording = started.capture
        return (started.capture.streamingActive, started.notice)
    }

    func stopAudio() async throws -> [String: Any] {
        guard !stoppingRecording else { throw Self.failure("Recording is already stopping.") }
        stoppingRecording = true
        defer {
            stoppingRecording = false
            notifyIfIdle()
        }
        sessionGeneration &+= 1
        let handle = captureHandle
        let capture = recording
        captureHandle = nil
        recording = nil
        if let handle { await handle.stop(drainSamples: true) }
        guard let capture else { throw Self.failure("No recording is active.") }
        let captured = try capture.finish()
        lastRecordingURL = captured.url
        var payload: [String: Any] = [
            "wavPath": captured.url.path,
            "durationMs": captured.durationMs,
            "pcm16Base64": captured.trailingPcm16Base64,
        ]
        if let warning = captured.warning { payload["warning"] = warning }
        return payload
    }

    func retryAudio() throws -> [String: Any] {
        guard !startingRecording, !stoppingRecording, captureHandle == nil, recording == nil else {
            throw Self.failure("Finish or cancel the active recording first.")
        }
        guard !transcription.isActive else { throw Self.failure("A transcription is already running.") }
        let url = lastRecordingURL ?? MediaRecording.cacheURL
        guard FileManager.default.fileExists(atPath: url.path) else {
            throw Self.failure("No cached dictation recording is available to retry.")
        }
        lastRecordingURL = url
        return ["wavPath": url.path]
    }

    func appleTranscribe(
        wavPath: String?, language: String?, noiseReduction: Bool, contextualStrings: [String] = []
    ) async throws -> [String: Any] {
        guard !startingRecording, !stoppingRecording, captureHandle == nil, recording == nil else {
            throw Self.failure("Finish or cancel the active recording first.")
        }
        guard !transcription.isActive else { throw Self.failure("A transcription is already running.") }
        let fallback = lastRecordingURL ?? MediaRecording.cacheURL
        let url = try Self.validatedWavURL(wavPath, fallback: fallback)
        guard FileManager.default.fileExists(atPath: url.path) else {
            throw Self.failure("No cached dictation recording is available to retry.")
        }
        lastRecordingURL = url
        let result = try await transcription.recognize(
            url: url, language: language, noiseReduction: noiseReduction, contextualStrings: contextualStrings)
        var payload: [String: Any] = ["text": result.text]
        if let warning = result.warning { payload["warning"] = warning }
        return payload
    }

    private func detachActive() -> CaptureHandle? {
        sessionGeneration &+= 1
        transcription.cancel()
        let handle = captureHandle
        captureHandle = nil
        recording?.discard()
        recording = nil
        return handle
    }

    /// Cancels any active transcription or in-progress recording synchronously (for WebView dismantle/reload).
    /// Never deletes a finished `lastRecordingURL` so post-error cleanup (`finally`) preserves the cached clip.
    func cancel() { detachActive()?.stopAsync() }

    /// Cancels any active transcription or in-progress recording and waits for teardown (including any in-flight start
    /// or stop) to finish so an immediate follow-up `record` never collides.
    func cancelAndWait() async {
        if let handle = detachActive() { await handle.stop(drainSamples: true) }
        while startingRecording || stoppingRecording {
            await withCheckedContinuation { continuation in
                idleWaiters.append(continuation)
            }
        }
    }

    @concurrent nonisolated static func microphones() async -> [[String: String]] {
        AVCaptureDevice.DiscoverySession(
            deviceTypes: [.microphone, .external], mediaType: .audio, position: .unspecified
        ).devices
            .filter(\.isConnected)
            .map { ["id": $0.uniqueID, "name": $0.localizedName] }
    }
}

/// Owns a single `AVCaptureSession` lifecycle on `captureQueue` so session setup, Bluetooth HFP/SCO negotiation, and
/// teardown never block `@MainActor`.
private final class CaptureHandle: NSObject, AVCaptureAudioDataOutputSampleBufferDelegate, @unchecked Sendable {
    private let session: AVCaptureSession
    private var input: AVCaptureDeviceInput
    private let output: AVCaptureAudioDataOutput
    private let capture: MediaRecording
    private let captureQueue: DispatchQueue
    private let sampleQueue: DispatchQueue
    private var runtimeErrorObserver: NSObjectProtocol?
    private var stopped = false

    private init(
        session: AVCaptureSession,
        input: AVCaptureDeviceInput,
        output: AVCaptureAudioDataOutput,
        capture: MediaRecording,
        captureQueue: DispatchQueue,
        sampleQueue: DispatchQueue
    ) {
        self.session = session
        self.input = input
        self.output = output
        self.capture = capture
        self.captureQueue = captureQueue
        self.sampleQueue = sampleQueue
        super.init()
    }

    func captureOutput(
        _ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection
    ) {
        capture.write(sampleBuffer)
    }

    /// Connected audio inputs in the order to try: `first` (the chosen microphone), the system default, the built-in
    /// microphone (macOS's own pick when the default goes, and the default may lag an unplug), then the rest of
    /// `Media.microphones()`'s list.
    private static func inputs(first: String?, excluding gone: String? = nil) -> [AVCaptureDevice] {
        let listed = AVCaptureDevice.DiscoverySession(
            deviceTypes: [.microphone, .external], mediaType: .audio, position: .unspecified
        ).devices
        let builtIn = Int32(bitPattern: kAudioDeviceTransportTypeBuiltIn)
        let ordered =
            [first.flatMap { AVCaptureDevice(uniqueID: $0) }, AVCaptureDevice.default(for: .audio)]
            + listed.filter { $0.transportType == builtIn } + listed.filter { $0.transportType != builtIn }
        var seen: Set<String> = gone.map { [$0] } ?? []
        return ordered.compactMap { $0 }.filter {
            $0.isConnected && $0.hasMediaType(.audio) && seen.insert($0.uniqueID).inserted
        }
    }

    static func start(
        deviceUID: String?,
        streamChunks: Bool,
        captureQueue: DispatchQueue,
        sampleQueue: DispatchQueue
    ) throws -> (handle: CaptureHandle, capture: MediaRecording, notice: String?) {
        let chosen = deviceUID?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let meant = chosen.isEmpty ? AVCaptureDevice.default(for: .audio)?.uniqueID : chosen
        var firstError: Error?
        // A chosen or default microphone that is gone, or fails to open, gives way to the next connected input.
        for device in inputs(first: chosen.isEmpty ? nil : chosen) {
            do {
                let opened = try openSession(
                    device: device, streamChunks: streamChunks, captureQueue: captureQueue, sampleQueue: sampleQueue)
                let notice = device.uniqueID == meant ? nil : "Microphone unavailable — using \(device.localizedName)."
                return (opened.handle, opened.capture, notice)
            } catch {
                firstError = firstError ?? error
            }
        }
        throw firstError ?? Media.failure("No microphone is available. Connect a microphone or check System Settings.")
    }

    /// The microphone in use was disconnected: the same session and recording carry on with the system default (else
    /// the built-in microphone, else another connected input). The output's fixed 16 kHz mono format keeps the WAV and
    /// stream whole. Any other runtime error, or no input left, ends capture as before (`finish` keeps what was said).
    private func recover(from error: Error) {
        captureQueue.async { [self] in
            guard !stopped else { return }
            let gone = input.device
            guard (error as? AVError)?.code == .deviceWasDisconnected || !gone.isConnected else {
                capture.noteRuntimeError(error)
                return
            }
            session.beginConfiguration()
            session.removeInput(input)
            var replacement: AVCaptureDevice?
            for device in Self.inputs(first: nil, excluding: gone.uniqueID) {
                guard let next = try? AVCaptureDeviceInput(device: device), session.canAddInput(next) else { continue }
                session.addInput(next)
                input = next
                replacement = device
                break
            }
            session.commitConfiguration()
            if replacement != nil, !session.isRunning { session.startRunning() }
            guard let replacement, session.isRunning else {
                capture.noteRuntimeError(Media.failure("Microphone “\(gone.localizedName)” was disconnected"))
                return
            }
            capture.note("Microphone disconnected — using \(replacement.localizedName).")
        }
    }

    private static func openSession(
        device: AVCaptureDevice,
        streamChunks: Bool,
        captureQueue: DispatchQueue,
        sampleQueue: DispatchQueue
    ) throws -> (handle: CaptureHandle, capture: MediaRecording) {
        let capture = try MediaRecording(streamChunks: streamChunks)
        let session = AVCaptureSession()
        session.beginConfiguration()
        let input: AVCaptureDeviceInput
        do {
            input = try AVCaptureDeviceInput(device: device)
        } catch {
            session.commitConfiguration()
            capture.discard()
            throw Media.failure("Could not open microphone “\(device.localizedName)” (\(error.localizedDescription)).")
        }
        let output = AVCaptureAudioDataOutput()
        output.audioSettings = MediaRecording.pcmSettings
        let handle = CaptureHandle(
            session: session, input: input, output: output, capture: capture, captureQueue: captureQueue,
            sampleQueue: sampleQueue)
        output.setSampleBufferDelegate(handle, queue: sampleQueue)
        guard session.canAddInput(input), session.canAddOutput(output) else {
            session.commitConfiguration()
            output.setSampleBufferDelegate(nil, queue: nil)
            capture.discard()
            throw Media.failure("Could not configure microphone “\(device.localizedName)”.")
        }
        session.addInput(input)
        session.addOutput(output)
        session.commitConfiguration()

        final class StartupState: @unchecked Sendable {
            private let lock = NSLock()
            private var started = false
            private var initialError: Error?

            func recordOrForward(_ error: Error, to handle: CaptureHandle?) {
                lock.lock()
                let inStartup = !started
                if inStartup && initialError == nil { initialError = error }
                lock.unlock()
                if !inStartup { handle?.recover(from: error) }
            }

            func finishStartup(running: Bool) -> Error? {
                lock.lock()
                defer { lock.unlock() }
                if initialError == nil && running { started = true }
                return initialError
            }
        }

        let startupState = StartupState()
        let observer = NotificationCenter.default.addObserver(
            forName: AVCaptureSession.runtimeErrorNotification, object: session, queue: nil
        ) { [weak handle] note in
            let err =
                (note.userInfo?[AVCaptureSessionErrorKey] as? Error)
                ?? Media.failure("The microphone capture session encountered a runtime error.")
            startupState.recordOrForward(err, to: handle)
        }
        handle.runtimeErrorObserver = observer

        session.startRunning()

        let running = session.isRunning
        if let initialError = startupState.finishStartup(running: running) {
            handle.stopOnCaptureQueue(drainSamples: true)
            capture.discard()
            throw Media.failure(
                "Could not start microphone “\(device.localizedName)” (\(initialError.localizedDescription)).")
        }
        guard running else {
            handle.stopOnCaptureQueue(drainSamples: true)
            capture.discard()
            throw Media.failure("Microphone “\(device.localizedName)” could not start recording.")
        }
        return (handle, capture)
    }

    private func stopOnCaptureQueue(drainSamples: Bool) {
        guard !stopped else { return }
        stopped = true
        if let observer = runtimeErrorObserver {
            NotificationCenter.default.removeObserver(observer)
            runtimeErrorObserver = nil
        }
        if session.isRunning { session.stopRunning() }
        output.setSampleBufferDelegate(nil, queue: nil)
        session.beginConfiguration()
        for input in session.inputs { session.removeInput(input) }
        for output in session.outputs { session.removeOutput(output) }
        session.commitConfiguration()
        if drainSamples { sampleQueue.sync {} }
    }

    func stop(drainSamples: Bool) async {
        await withCheckedContinuation { continuation in
            captureQueue.async {
                self.stopOnCaptureQueue(drainSamples: drainSamples)
                continuation.resume()
            }
        }
    }

    func stopAsync() { captureQueue.async { self.stopOnCaptureQueue(drainSamples: false) } }
}

// Writes 16 kHz mono 16-bit PCM directly from AVCaptureAudioDataOutput into a single overwritten WAV file (~32 KB/s)
// with an optional live streaming ring buffer. On an I/O or runtime failure after frames were already captured, the
// file is closed immediately and `finish()` still returns everything recorded so far.
private final class MediaRecording: @unchecked Sendable {
    static let cacheURL = FileManager.default.temporaryDirectory.appendingPathComponent("poly-last-dictation.wav")
    private static let targetSampleRate: Double = 16_000
    private static let maxChunkBufferBytes = 2 * 1024 * 1024
    static var pcmSettings: [String: Any] {
        [
            AVFormatIDKey: kAudioFormatLinearPCM,
            AVSampleRateKey: targetSampleRate,
            AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 16,
            AVLinearPCMIsFloatKey: false,
            AVLinearPCMIsBigEndianKey: false,
            AVLinearPCMIsNonInterleaved: false,
        ]
    }

    private let fileLock = NSLock()
    private let chunkLock = NSLock()
    private let url = MediaRecording.cacheURL
    private let targetFormat: AVAudioFormat
    let streamingActive: Bool
    private var file: AVAudioFile?
    private var writeError: Error?
    private var runtimeError: Error?
    private var notice: String?
    private var frames: AVAudioFramePosition = 0
    private var peak: Float = 0
    private var chunkBuffer = Data()
    private var kept = false
    private var discarded = false

    init(streamChunks: Bool = false) throws {
        guard
            let target = AVAudioFormat(
                commonFormat: .pcmFormatInt16, sampleRate: Self.targetSampleRate, channels: 1, interleaved: true)
        else {
            throw Media.failure("Could not initialize dictation audio format.")
        }
        try Self.prepareCacheFile(at: url)
        targetFormat = target
        streamingActive = streamChunks
        do {
            file = try AVAudioFile(
                forWriting: url, settings: Self.pcmSettings, commonFormat: target.commonFormat,
                interleaved: target.isInterleaved)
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

    func noteRuntimeError(_ error: Error) {
        fileLock.lock()
        if runtimeError == nil { runtimeError = error }
        fileLock.unlock()
    }

    /// A line for the page's next `level`/`drainChunks` read (which microphone took over).
    func note(_ message: String) {
        fileLock.lock()
        notice = message
        fileLock.unlock()
    }

    func takeNotice() -> String? {
        fileLock.lock()
        defer {
            notice = nil
            fileLock.unlock()
        }
        return notice
    }

    private func failWrite(_ error: Error) {
        fileLock.lock()
        if !discarded && writeError == nil {
            writeError = error
            file = nil
        }
        fileLock.unlock()
    }

    func write(_ sampleBuffer: CMSampleBuffer) {
        let numSamples = CMSampleBufferGetNumSamples(sampleBuffer)
        guard numSamples > 0 else { return }

        fileLock.lock()
        let canWrite = !discarded && writeError == nil && file != nil
        fileLock.unlock()
        guard canWrite else { return }

        guard let formatDesc = CMSampleBufferGetFormatDescription(sampleBuffer),
            let asbd = CMAudioFormatDescriptionGetStreamBasicDescription(formatDesc)?.pointee
        else {
            failWrite(Media.failure("Microphone audio format description was unavailable."))
            return
        }
        let isLinearPCM = asbd.mFormatID == kAudioFormatLinearPCM
        let isFloat = (asbd.mFormatFlags & kAudioFormatFlagIsFloat) != 0
        let isSignedInt = (asbd.mFormatFlags & kAudioFormatFlagIsSignedInteger) != 0
        let isBigEndian = (asbd.mFormatFlags & kAudioFormatFlagIsBigEndian) != 0
        guard isLinearPCM, !isFloat, isSignedInt, !isBigEndian,
            asbd.mSampleRate == Self.targetSampleRate,
            asbd.mChannelsPerFrame == 1,
            asbd.mBitsPerChannel == 16,
            asbd.mBytesPerFrame == 2
        else {
            failWrite(
                Media.failure(
                    "Unexpected microphone audio format (\(Int(asbd.mSampleRate)) Hz, \(asbd.mChannelsPerFrame) ch, \(asbd.mBitsPerChannel)-bit)."
                ))
            return
        }

        guard let frameCount32 = Int32(exactly: numSamples),
            let pcm = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: AVAudioFrameCount(numSamples))
        else {
            failWrite(Media.failure("Could not allocate dictation audio buffer."))
            return
        }
        pcm.frameLength = AVAudioFrameCount(numSamples)
        let copyStatus = CMSampleBufferCopyPCMDataIntoAudioBufferList(
            sampleBuffer, at: 0, frameCount: frameCount32, into: pcm.mutableAudioBufferList)
        guard copyStatus == noErr, let samples = pcm.int16ChannelData?[0] else {
            failWrite(Media.failure("Could not read microphone audio samples (OSStatus \(copyStatus))."))
            return
        }

        var sum: Double = 0
        for index in 0..<numSamples {
            let sample = Double(samples[index]) / 32_768.0
            sum += sample * sample
        }
        let rms = Float(sqrt(sum / Double(numSamples)))
        chunkLock.lock()
        peak = max(peak, rms)
        chunkLock.unlock()

        fileLock.lock()
        defer { fileLock.unlock() }
        guard !discarded, writeError == nil, let file else { return }
        do {
            try file.write(from: pcm)
            frames += AVAudioFramePosition(numSamples)
            appendStreamChunk(samples, frameCount: numSamples)
        } catch {
            writeError = error
            self.file = nil
        }
    }

    private func appendStreamChunk(_ samples: UnsafePointer<Int16>, frameCount: Int) {
        guard streamingActive, frameCount > 0 else { return }
        let sampleSize = MemoryLayout<Int16>.size
        let byteCount = frameCount * sampleSize
        chunkLock.lock()
        defer { chunkLock.unlock() }
        if byteCount >= Self.maxChunkBufferBytes {
            let keepSamples = Self.maxChunkBufferBytes / sampleSize
            chunkBuffer = Data(bytes: samples.advanced(by: frameCount - keepSamples), count: keepSamples * sampleSize)
            return
        }
        let bytes = UnsafeRawPointer(samples).assumingMemoryBound(to: UInt8.self)
        chunkBuffer.append(bytes, count: byteCount)
        if chunkBuffer.count > Self.maxChunkBufferBytes {
            let rawOverflow = chunkBuffer.count - Self.maxChunkBufferBytes
            let alignedOverflow = (rawOverflow + sampleSize - 1) / sampleSize * sampleSize
            chunkBuffer.removeFirst(min(alignedOverflow, chunkBuffer.count))
        }
    }

    /// The input's loudest RMS since the last read (OpenWhispr's held peak between its meter's frames).
    func level() -> Float {
        chunkLock.lock()
        defer { chunkLock.unlock() }
        let value = peak
        peak = 0
        return value
    }

    /// Atomically drains buffered 16 kHz mono Int16 PCM bytes and the held RMS peak since the last read.
    func drainChunks() -> (level: Float, data: Data) {
        chunkLock.lock()
        defer { chunkLock.unlock() }
        let value = peak
        peak = 0
        let data = chunkBuffer
        chunkBuffer = Data()
        return (value, data)
    }

    func finish() throws -> (url: URL, durationMs: Int, warning: String?, trailingPcm16Base64: String) {
        fileLock.lock()
        file = nil
        let recordedFrames = frames
        let recordedError = writeError ?? runtimeError
        if recordedFrames > 0 { kept = true }
        fileLock.unlock()

        chunkLock.lock()
        let trailingData = chunkBuffer
        chunkBuffer = Data()
        peak = 0
        chunkLock.unlock()

        if recordedFrames > 0 {
            let durationMs = Int((Double(recordedFrames) * 1000.0 / Self.targetSampleRate).rounded())
            let warning = recordedError.map {
                "Recording stopped early (\($0.localizedDescription)). Transcribing what was captured so far."
            }
            return (url, durationMs, warning, trailingData.isEmpty ? "" : trailingData.base64EncodedString())
        }
        discard()
        if let recordedError { throw recordedError }
        throw NSError(
            domain: "Poly.Media", code: 2, userInfo: [NSLocalizedDescriptionKey: "The recording contains no audio."])
    }

    func discard() {
        fileLock.lock()
        let shouldRemove = !kept && !discarded
        discarded = true
        file = nil
        fileLock.unlock()
        chunkLock.lock()
        chunkBuffer = Data()
        peak = 0
        chunkLock.unlock()
        if shouldRemove { try? FileManager.default.removeItem(at: url) }
    }

    deinit {
        if !kept && !discarded { try? FileManager.default.removeItem(at: url) }
    }
}
