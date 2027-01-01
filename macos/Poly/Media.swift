// Dictation recording, started by user action, using AVCaptureSession + AVCaptureAudioDataOutput on dedicated serial
// capture/sample queues (off the main thread, avoiding both AVAudioEngine/AUHAL CoreAudio listener leaks and Bluetooth
// HFP/SCO main-thread stalls). AVCaptureAudioDataOutput delivers 16 kHz mono 16-bit PCM directly into a single
// overwritten temp WAV file (with optional live PCM16 chunk streaming); the last clip stays cached for retry.
import AVFoundation
import CoreAudio
import CoreMedia
import Darwin
import IOKit

@MainActor
final class Media {
    private let captureQueue = DispatchQueue(label: "dev.poly.Poly.media.capture")
    private let sampleQueue = DispatchQueue(label: "dev.poly.Poly.media.samples", qos: .userInitiated)
    private let sessionPool = CapturePool()
    private var captureHandle: CaptureHandle?
    private var recording: MediaRecording?
    private var startingRecording = false
    private var stoppingRecording = false
    private var idleWaiters: [CheckedContinuation<Void, Never>] = []
    private var sessionGeneration: UInt64 = 0
    private let transcription = MediaTranscription()

    func request(_ body: Any) async throws -> Any {
        guard let fields = body as? [String: Any], let action = fields["action"] as? String else {
            throw Self.failure("Name the media action.")
        }
        switch action {
        case "capabilities":
            return ["audio": true, "dictation": true, "appleSpeech": await MediaTranscription.available]
        case "prewarm":
            prewarm(device: fields["microphone"] as? String)
            return [:] as [String: String]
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
        case "stopAudio":
            return try await stopAudio(drainTrailing: fields["drainTrailing"] as? Bool ?? true)
        case "retryAudio": return ["wavPath": try lastRecording().path]
        case "appleTranscribe":
            return try await appleTranscribe(
                language: fields["language"] as? String,
                noiseReduction: fields["noiseReduction"] as? Bool ?? false,
                contextualStrings: fields["contextualStrings"] as? [String] ?? [])
        case "cancel":
            await cancelAndWait()
            return [:] as [String: String]
        case "microphones": return await Self.microphones()
        default: throw Self.failure("Unknown media action.")
        }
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

    /// Pre-configures a stopped AVCaptureSession on `captureQueue` only when microphone access is already granted.
    /// Never prompts for permission and never calls `startRunning()`, so macOS's mic indicator stays off while idle.
    func prewarm(device: String?) {
        guard AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else { return }
        guard !startingRecording, !stoppingRecording, captureHandle == nil, recording == nil else { return }
        let pool = sessionPool
        let chosen = device?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        captureQueue.async {
            pool.prewarm(deviceUID: chosen.isEmpty ? nil : chosen)
        }
    }

    func startRecording(device: String?, streamChunks: Bool = false) async throws -> (
        streaming: Bool, notice: String?
    ) {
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

        if AVCaptureDevice.authorizationStatus(for: .audio) != .authorized {
            guard await AVCaptureDevice.requestAccess(for: .audio) else {
                throw Self.failure("Allow microphone access for Poly in System Settings.")
            }
            guard gen == sessionGeneration else { throw Self.failure("Dictation was cancelled.") }
            // Recheck after the system permission prompt: a second window, request, or retry may have started meanwhile.
            guard !stoppingRecording, captureHandle == nil, recording == nil else {
                throw Self.failure("A recording is already active.")
            }
            guard !transcription.isActive else { throw Self.failure("A transcription is already running.") }
        }

        let queue = captureQueue
        let samples = sampleQueue
        let pool = sessionPool
        let started: (handle: CaptureHandle, capture: MediaRecording, notice: String?) =
            try await withCheckedThrowingContinuation { continuation in
                queue.async {
                    do {
                        continuation.resume(
                            returning: try CaptureHandle.start(
                                deviceUID: device, streamChunks: streamChunks, captureQueue: queue,
                                sampleQueue: samples, pool: pool
                            ))
                    } catch {
                        continuation.resume(throwing: error)
                    }
                }
            }

        if gen != sessionGeneration {
            await started.handle.stop(drainSamples: true, keepWarm: false)
            started.capture.discard()
            throw Self.failure("Dictation was cancelled.")
        }

        captureHandle = started.handle
        recording = started.capture
        return (started.capture.streamingActive, started.notice)
    }

    func stopAudio(drainTrailing: Bool = true) async throws -> [String: Any] {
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
        if let handle { await handle.stop(drainSamples: true, keepWarm: true) }
        guard let capture else { throw Self.failure("No recording is active.") }
        let captured = try capture.finish(drainTrailing: drainTrailing)
        var payload: [String: Any] = [
            "wavPath": captured.url.path,
            "durationMs": captured.durationMs,
            "pcm16Base64": captured.trailingPcm16Base64,
        ]
        if let warning = captured.warning { payload["warning"] = warning }
        return payload
    }

    /// The last recording, which each new one overwrites, once nothing is recording or being transcribed.
    private func lastRecording() throws -> URL {
        guard !startingRecording, !stoppingRecording, captureHandle == nil, recording == nil else {
            throw Self.failure("Finish or cancel the active recording first.")
        }
        guard !transcription.isActive else { throw Self.failure("A transcription is already running.") }
        guard FileManager.default.fileExists(atPath: MediaRecording.cacheURL.path) else {
            throw Self.failure("No cached dictation recording is available to retry.")
        }
        return MediaRecording.cacheURL
    }

    func appleTranscribe(
        language: String?, noiseReduction: Bool, contextualStrings: [String]
    ) async throws -> [String: Any] {
        let text = try await transcription.recognize(
            url: try lastRecording(), language: language, noiseReduction: noiseReduction,
            contextualStrings: contextualStrings)
        return ["text": text]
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
    /// Never deletes a finished recording, so post-error cleanup (`finally`) preserves the cached clip.
    func cancel() {
        let handle = detachActive()
        let pool = sessionPool
        captureQueue.async {
            handle?.stopOnCaptureQueue(drainSamples: false, keepWarm: false)
            pool.clear()
        }
    }

    /// Cancels any active transcription or in-progress recording and waits for teardown (including any in-flight start
    /// or stop) to finish so an immediate follow-up `record` never collides.
    func cancelAndWait() async {
        if let handle = detachActive() { await handle.stop(drainSamples: true, keepWarm: false) }
        let pool = sessionPool
        await withCheckedContinuation { continuation in
            captureQueue.async {
                pool.clear()
                continuation.resume()
            }
        }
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

/// Holds a stopped, pre-configured `AVCaptureSession` for non-Bluetooth microphones on `captureQueue` so subsequent
/// recordings skip `DiscoverySession` and graph setup (~25 ms to first PCM sample vs ~400 ms cold). Never calls
/// `startRunning()` while idle, keeping macOS's microphone indicator off.
private final class WarmSession {
    let session: AVCaptureSession
    let input: AVCaptureDeviceInput
    let output: AVCaptureAudioDataOutput
    let deviceUID: String

    init(
        session: AVCaptureSession,
        input: AVCaptureDeviceInput,
        output: AVCaptureAudioDataOutput,
        deviceUID: String
    ) {
        self.session = session
        self.input = input
        self.output = output
        self.deviceUID = deviceUID
    }

    func teardown() {
        if session.isRunning { session.stopRunning() }
        output.setSampleBufferDelegate(nil, queue: nil)
        session.beginConfiguration()
        for existing in session.inputs { session.removeInput(existing) }
        for existing in session.outputs { session.removeOutput(existing) }
        session.commitConfiguration()
    }
}

/// Owned exclusively by `captureQueue`.
private final class CapturePool: @unchecked Sendable {
    private var warm: WarmSession?
    private var active = false

    func markActive(_ isActive: Bool) { active = isActive }

    func take(matching deviceUID: String) -> WarmSession? {
        guard let current = warm else { return nil }
        warm = nil
        if current.deviceUID == deviceUID, current.input.device.isConnected {
            return current
        }
        current.teardown()
        return nil
    }

    func store(_ candidate: WarmSession) {
        if let previous = warm, previous !== candidate { previous.teardown() }
        warm = candidate
    }

    func clear() {
        warm?.teardown()
        warm = nil
    }

    func prewarm(deviceUID: String?) {
        guard !active else { return }
        guard let device = CaptureHandle.fastInputs(first: deviceUID).first,
            !CaptureHandle.shouldSkipWarmCache(device)
        else {
            clear()
            return
        }
        if let current = warm, current.deviceUID == device.uniqueID, current.input.device.isConnected {
            return
        }
        clear()
        guard let built = try? CaptureHandle.buildWarmSession(device: device) else { return }
        warm = built
    }

    deinit { warm?.teardown() }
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
    private let pool: CapturePool
    private var runtimeErrorObserver: NSObjectProtocol?
    private var stopped = false
    private var reusable = true

    private init(
        session: AVCaptureSession,
        input: AVCaptureDeviceInput,
        output: AVCaptureAudioDataOutput,
        capture: MediaRecording,
        captureQueue: DispatchQueue,
        sampleQueue: DispatchQueue,
        pool: CapturePool
    ) {
        self.session = session
        self.input = input
        self.output = output
        self.capture = capture
        self.captureQueue = captureQueue
        self.sampleQueue = sampleQueue
        self.pool = pool
        super.init()
    }

    func captureOutput(
        _ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection
    ) {
        capture.write(sampleBuffer)
    }

    /// A MacBook's own microphone is cut off in hardware while the lid is closed: it opens as ever and gives only silence.
    private static var lidClosed: Bool {
        let root = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPMrootDomain"))
        defer { IOObjectRelease(root) }
        let state = IORegistryEntryCreateCFProperty(root, "AppleClamshellState" as CFString, kCFAllocatorDefault, 0)
        return state?.takeRetainedValue() as? Bool ?? false
    }

    /// Bluetooth and remote wireless transports (AirPlay, Continuity Camera/Mic) can switch audio profiles or wake a
    /// nearby device when held open, so never keep a stopped session cached on them.
    static func shouldSkipWarmCache(_ device: AVCaptureDevice) -> Bool {
        let skipped: Set<Int32> = [
            Int32(bitPattern: kAudioDeviceTransportTypeBluetooth),
            Int32(bitPattern: kAudioDeviceTransportTypeBluetoothLE),
            Int32(bitPattern: kAudioDeviceTransportTypeAirPlay),
            Int32(bitPattern: kAudioDeviceTransportTypeContinuityCaptureWired),
            Int32(bitPattern: kAudioDeviceTransportTypeContinuityCaptureWireless),
        ]
        return skipped.contains(device.transportType)
    }

    private static func filterUsable(_ devices: [AVCaptureDevice?], excluding gone: Set<String> = [])
        -> [AVCaptureDevice]
    {
        let builtIn = Int32(bitPattern: kAudioDeviceTransportTypeBuiltIn)
        let closed = lidClosed
        var seen = gone
        return devices.compactMap { $0 }.filter {
            $0.isConnected && $0.hasMediaType(.audio) && !(closed && $0.transportType == builtIn)
                && seen.insert($0.uniqueID).inserted
        }
    }

    /// Fast path avoiding the ~220 ms `DiscoverySession` enumeration when the chosen or system-default mic is available.
    static func fastInputs(
        first: String?, defaultDevice: AVCaptureDevice? = AVCaptureDevice.default(for: .audio),
        excluding gone: Set<String> = []
    ) -> [AVCaptureDevice] {
        filterUsable([first.flatMap { AVCaptureDevice(uniqueID: $0) }, defaultDevice], excluding: gone)
    }

    /// Full connected audio input fallback order: `first` (chosen), system default, built-in (none with lid closed),
    /// external inputs, then virtual inputs last.
    private static func discoveredInputs(first: String?, excluding gone: Set<String> = []) -> [AVCaptureDevice] {
        let listed = AVCaptureDevice.DiscoverySession(
            deviceTypes: [.microphone, .external], mediaType: .audio, position: .unspecified
        ).devices
        let builtIn = Int32(bitPattern: kAudioDeviceTransportTypeBuiltIn)
        let virtual = Int32(bitPattern: kAudioDeviceTransportTypeVirtual)
        let ordered =
            [first.flatMap { AVCaptureDevice(uniqueID: $0) }, AVCaptureDevice.default(for: .audio)]
            + listed.filter { $0.transportType == builtIn }
            + listed.filter { $0.transportType != builtIn && $0.transportType != virtual }
            + listed.filter { $0.transportType == virtual }
        return filterUsable(ordered, excluding: gone)
    }

    static func buildWarmSession(device: AVCaptureDevice) throws -> WarmSession {
        let session = AVCaptureSession()
        session.beginConfiguration()
        let input: AVCaptureDeviceInput
        do {
            input = try AVCaptureDeviceInput(device: device)
        } catch {
            session.commitConfiguration()
            throw Media.failure("Could not open microphone “\(device.localizedName)” (\(error.localizedDescription)).")
        }
        let output = AVCaptureAudioDataOutput()
        output.audioSettings = MediaRecording.pcmSettings
        guard session.canAddInput(input), session.canAddOutput(output) else {
            session.commitConfiguration()
            throw Media.failure("Could not configure microphone “\(device.localizedName)”.")
        }
        session.addInput(input)
        session.addOutput(output)
        session.commitConfiguration()
        return WarmSession(session: session, input: input, output: output, deviceUID: device.uniqueID)
    }

    static func start(
        deviceUID: String?,
        streamChunks: Bool,
        captureQueue: DispatchQueue,
        sampleQueue: DispatchQueue,
        pool: CapturePool
    ) throws -> (handle: CaptureHandle, capture: MediaRecording, notice: String?) {
        let chosen = deviceUID?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let first = chosen.isEmpty ? nil : chosen
        let defaultDevice = AVCaptureDevice.default(for: .audio)
        let meant = first ?? defaultDevice?.uniqueID
        var firstError: Error?
        var tried: Set<String> = []

        func tryCandidate(_ device: AVCaptureDevice) -> (
            handle: CaptureHandle, capture: MediaRecording, notice: String?
        )? {
            tried.insert(device.uniqueID)
            if let warm = pool.take(matching: device.uniqueID) {
                if let opened = try? openSession(
                    device: device, warm: warm, streamChunks: streamChunks, captureQueue: captureQueue,
                    sampleQueue: sampleQueue, pool: pool)
                {
                    let notice =
                        device.uniqueID == meant ? nil : "Microphone unavailable — using \(device.localizedName)."
                    return (opened.handle, opened.capture, notice)
                }
                // A cached session can go stale across macOS sleep/wake; retry once with a fresh session below.
            }
            do {
                let opened = try openSession(
                    device: device, warm: nil, streamChunks: streamChunks, captureQueue: captureQueue,
                    sampleQueue: sampleQueue, pool: pool)
                let notice = device.uniqueID == meant ? nil : "Microphone unavailable — using \(device.localizedName)."
                return (opened.handle, opened.capture, notice)
            } catch {
                firstError = firstError ?? error
                return nil
            }
        }

        // Try the chosen/default microphone directly first; only pay for DiscoverySession if that misses or fails.
        for device in fastInputs(first: first, defaultDevice: defaultDevice) {
            if let started = tryCandidate(device) { return started }
        }
        for device in discoveredInputs(first: first, excluding: tried) {
            if let started = tryCandidate(device) { return started }
        }
        throw firstError
            ?? Media.failure(
                lidClosed
                    ? "This Mac’s microphone is off while its lid is closed. Open the lid or connect a microphone."
                    : "No microphone is available. Connect a microphone or check System Settings.")
    }

    /// The microphone in use was disconnected: the same session and recording carry on with the system default (else
    /// the built-in microphone, else another connected input). The output's fixed 16 kHz mono format keeps the WAV and
    /// stream whole. Any other runtime error, or no input left, ends capture as before (`finish` keeps what was said).
    private func recover(from error: Error) {
        captureQueue.async { [self] in
            guard !stopped else { return }
            reusable = false
            let gone = input.device
            guard (error as? AVError)?.code == .deviceWasDisconnected || !gone.isConnected else {
                capture.noteRuntimeError(error)
                return
            }
            session.beginConfiguration()
            session.removeInput(input)
            var replacement: AVCaptureDevice?
            for device in Self.discoveredInputs(first: nil, excluding: [gone.uniqueID]) {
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
        warm: WarmSession?,
        streamChunks: Bool,
        captureQueue: DispatchQueue,
        sampleQueue: DispatchQueue,
        pool: CapturePool
    ) throws -> (handle: CaptureHandle, capture: MediaRecording) {
        let capture = try MediaRecording(streamChunks: streamChunks)
        let prepared: WarmSession
        do {
            prepared = try warm ?? buildWarmSession(device: device)
        } catch {
            capture.discard()
            throw error
        }
        let session = prepared.session
        let input = prepared.input
        let output = prepared.output
        let handle = CaptureHandle(
            session: session, input: input, output: output, capture: capture, captureQueue: captureQueue,
            sampleQueue: sampleQueue, pool: pool)
        output.setSampleBufferDelegate(handle, queue: sampleQueue)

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
        pool.markActive(true)

        session.startRunning()

        let running = session.isRunning
        if let initialError = startupState.finishStartup(running: running) {
            handle.stopOnCaptureQueue(drainSamples: true, keepWarm: false)
            capture.discard()
            throw Media.failure(
                "Could not start microphone “\(device.localizedName)” (\(initialError.localizedDescription)).")
        }
        guard running else {
            handle.stopOnCaptureQueue(drainSamples: true, keepWarm: false)
            capture.discard()
            throw Media.failure("Microphone “\(device.localizedName)” could not start recording.")
        }
        return (handle, capture)
    }

    func stopOnCaptureQueue(drainSamples: Bool, keepWarm: Bool) {
        guard !stopped else { return }
        stopped = true
        if let observer = runtimeErrorObserver {
            NotificationCenter.default.removeObserver(observer)
            runtimeErrorObserver = nil
        }
        if session.isRunning { session.stopRunning() }
        output.setSampleBufferDelegate(nil, queue: nil)
        if drainSamples { sampleQueue.sync {} }
        pool.markActive(false)
        let builtIn = Int32(bitPattern: kAudioDeviceTransportTypeBuiltIn)
        let canKeep =
            keepWarm && reusable && input.device.isConnected && !Self.shouldSkipWarmCache(input.device)
            && !(Self.lidClosed && input.device.transportType == builtIn)
        if canKeep {
            pool.store(WarmSession(session: session, input: input, output: output, deviceUID: input.device.uniqueID))
            return
        }
        session.beginConfiguration()
        for existing in session.inputs { session.removeInput(existing) }
        for existing in session.outputs { session.removeOutput(existing) }
        session.commitConfiguration()
    }

    func stop(drainSamples: Bool, keepWarm: Bool) async {
        await withCheckedContinuation { continuation in
            captureQueue.async {
                self.stopOnCaptureQueue(drainSamples: drainSamples, keepWarm: keepWarm)
                continuation.resume()
            }
        }
    }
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

    func finish(drainTrailing: Bool = true) throws -> (
        url: URL, durationMs: Int, warning: String?, trailingPcm16Base64: String
    ) {
        fileLock.lock()
        file = nil
        let recordedFrames = frames
        let recordedError = writeError ?? runtimeError
        if recordedFrames > 0 { kept = true }
        fileLock.unlock()

        chunkLock.lock()
        let trailingData = drainTrailing ? chunkBuffer : Data()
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
