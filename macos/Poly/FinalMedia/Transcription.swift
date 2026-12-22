import AVFoundation
import AudioToolbox
import Darwin
import Foundation
import Speech

/// On-device dictation transcription using Apple's macOS 26 `SpeechAnalyzer` (`SpeechTranscriber` with
/// `DictationTranscriber` fallback for additional locales) and optional offline neural `AUSoundIsolation` noise
/// reduction. No artificial duration limit, no custom chunking, and no service account or network fallback.
@MainActor
final class MediaTranscription {
    private enum TranscriberModule {
        case speech(SpeechTranscriber, Locale)
        case dictation(DictationTranscriber, Locale)

        var locale: Locale {
            switch self {
            case .speech(_, let locale), .dictation(_, let locale): return locale
            }
        }

        var speechModule: any SpeechModule {
            switch self {
            case .speech(let module, _): return module
            case .dictation(let module, _): return module
            }
        }

        func collectFinalTexts() async throws -> [String] {
            var texts: [String] = []
            switch self {
            case .speech(let module, _):
                for try await result in module.results where result.isFinal {
                    let text = String(result.text.characters).trimmingCharacters(in: .whitespacesAndNewlines)
                    if !text.isEmpty { texts.append(text) }
                }
            case .dictation(let module, _):
                for try await result in module.results where result.isFinal {
                    let text = String(result.text.characters).trimmingCharacters(in: .whitespacesAndNewlines)
                    if !text.isEmpty { texts.append(text) }
                }
            }
            return texts
        }
    }

    private var activeTask: Task<String, Error>?
    private var requestID: UUID?

    var isActive: Bool { requestID != nil }

    static var available: Bool {
        get async {
            if SpeechTranscriber.isAvailable { return true }
            return !(await DictationTranscriber.supportedLocales).isEmpty
        }
    }

    /// Transcribes a recorded WAV file on-device in the chosen language (none: the system's), optionally running
    /// Apple's offline neural `AUSoundIsolation` first and passing custom dictionary/project terms via
    /// `AnalysisContext`. Cancelling via `cancel()` stops both stages cleanly.
    func recognize(
        url: URL, language: String?, noiseReduction: Bool, contextualStrings: [String] = []
    ) async throws -> (text: String, warning: String?) {
        guard requestID == nil else { throw Media.failure("A transcription is already running.") }
        let id = UUID()
        requestID = id
        defer {
            if requestID == id {
                activeTask = nil
                requestID = nil
            }
        }
        guard await Self.available else {
            throw Media.failure("On-device dictation is not available in this build or language.")
        }
        guard requestID == id else { throw Media.failure("Dictation was cancelled.") }

        let cleanedContext = Self.cleanContextualStrings(contextualStrings)
        let job = Task { () throws -> String in
            var isolatedURL: URL?
            defer {
                if let isolatedURL { try? FileManager.default.removeItem(at: isolatedURL) }
            }
            var targetURL = url
            if noiseReduction {
                if let cleaned = try await Self.isolateVoiceIfPossible(from: url) {
                    isolatedURL = cleaned
                    targetURL = cleaned
                }
            }
            try Task.checkCancellation()
            return try await Self.transcribe(url: targetURL, language: language, contextualStrings: cleanedContext)
        }
        activeTask = job
        do {
            let text = try await job.value
            guard requestID == id else { throw Media.failure("Dictation was cancelled.") }
            return (text, nil)
        } catch is CancellationError {
            throw Media.failure("Dictation was cancelled.")
        } catch {
            if requestID != id { throw Media.failure("Dictation was cancelled.") }
            throw error
        }
    }

    func cancel() {
        requestID = nil
        activeTask?.cancel()
        activeTask = nil
    }

    private nonisolated static func cleanContextualStrings(_ terms: [String]) -> [String] {
        var seen = Set<String>()
        var cleaned: [String] = []
        cleaned.reserveCapacity(min(terms.count, 100))
        for raw in terms {
            let term = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !term.isEmpty, seen.insert(term).inserted else { continue }
            cleaned.append(term)
            if cleaned.count >= 100 { break }
        }
        return cleaned
    }

    private nonisolated static func resolveModule(for language: String?) async throws -> TranscriberModule {
        let desired = language.flatMap { $0.isEmpty ? nil : Locale(identifier: $0) } ?? Locale.current
        if SpeechTranscriber.isAvailable, let locale = await SpeechTranscriber.supportedLocale(equivalentTo: desired) {
            let preset = SpeechTranscriber.Preset.timeIndexedTranscriptionWithAlternatives
            let transcriber = SpeechTranscriber(
                locale: locale,
                transcriptionOptions: preset.transcriptionOptions,
                reportingOptions: preset.reportingOptions.subtracting([.alternativeTranscriptions]),
                attributeOptions: preset.attributeOptions)
            return .speech(transcriber, locale)
        }
        if let locale = await DictationTranscriber.supportedLocale(equivalentTo: desired) {
            return .dictation(DictationTranscriber(locale: locale, preset: .longDictation), locale)
        }
        throw Media.failure(
            "On-device recognition is unavailable for the chosen language. Choose another in Settings.")
    }

    private nonisolated static func ensureAssets(for module: TranscriberModule) async throws {
        let modules: [any SpeechModule] = [module.speechModule]
        let status = await AssetInventory.status(forModules: modules)
        switch status {
        case .installed:
            return
        case .supported, .downloading:
            let targetID = module.locale.identifier(.bcp47)
            let reserved = await AssetInventory.reservedLocales
            let maxReserved = AssetInventory.maximumReservedLocales
            if maxReserved > 0,
                !reserved.contains(where: { $0.identifier(.bcp47) == targetID }),
                reserved.count >= maxReserved
            {
                let overflow = reserved.count - maxReserved + 1
                for old in reserved.prefix(max(1, overflow)) {
                    _ = await AssetInventory.release(reservedLocale: old)
                }
            }
            if let request = try await AssetInventory.assetInstallationRequest(supporting: modules) {
                try await withTaskCancellationHandler {
                    try await request.downloadAndInstall()
                } onCancel: {
                    request.progress.cancel()
                }
            } else if status == .downloading {
                if await AssetInventory.status(forModules: modules) != .installed {
                    throw Media.failure(
                        "The speech recognition model for this language is still downloading. Try again in a moment.")
                }
            }
        case .unsupported:
            throw Media.failure(
                "On-device recognition is unavailable for the chosen language. Choose another in Settings.")
        @unknown default:
            throw Media.failure("On-device speech model status is unavailable.")
        }
    }

    private nonisolated static func transcribe(
        url: URL, language: String?, contextualStrings: [String]
    ) async throws -> String {
        let audioFile = try AVAudioFile(forReading: url)
        guard audioFile.length > 0, audioFile.processingFormat.sampleRate > 0 else {
            throw Media.failure("The dictation recording is empty.")
        }
        let module = try await resolveModule(for: language)
        try Task.checkCancellation()
        try await ensureAssets(for: module)
        try Task.checkCancellation()

        let analyzer = SpeechAnalyzer(modules: [module.speechModule])
        let collector = Task { () throws -> [String] in
            try await module.collectFinalTexts()
        }
        return try await withTaskCancellationHandler {
            do {
                if !contextualStrings.isEmpty {
                    let context = AnalysisContext()
                    context.contextualStrings[.general] = Array(contextualStrings.prefix(100))
                    try? await analyzer.setContext(context)
                    try Task.checkCancellation()
                }
                if let lastSampleTime = try await analyzer.analyzeSequence(from: audioFile) {
                    try await analyzer.finalizeAndFinish(through: lastSampleTime)
                } else {
                    collector.cancel()
                    await analyzer.cancelAndFinishNow()
                    _ = try? await collector.value
                    return ""
                }
                try Task.checkCancellation()
                return try await collector.value.joined(separator: " ")
            } catch {
                collector.cancel()
                await analyzer.cancelAndFinishNow()
                _ = try? await collector.value
                throw error
            }
        } onCancel: {
            collector.cancel()
            Task { await analyzer.cancelAndFinishNow() }
        }
    }

    private nonisolated static func isolateVoiceIfPossible(from sourceURL: URL) async throws -> URL? {
        try Task.checkCancellation()
        let worker = Task.detached(priority: .userInitiated) { () throws -> URL? in
            do {
                return try Self.isolateVoice(from: sourceURL)
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                return nil
            }
        }
        return try await withTaskCancellationHandler {
            try await worker.value
        } onCancel: {
            worker.cancel()
        }
    }

    /// Streams `sourceURL` through Apple's built-in neural `AUSoundIsolation` (`'vois'`) in offline manual-rendering
    /// mode into a bounded-memory mode-0600 temporary WAV. Returns `nil` if the audio is empty or produces no frames.
    private nonisolated static func isolateVoice(from sourceURL: URL) throws -> URL? {
        try Task.checkCancellation()
        let sourceFile = try AVAudioFile(forReading: sourceURL)
        let format = sourceFile.processingFormat
        let totalFrames = sourceFile.length
        guard totalFrames > 0, format.sampleRate > 0 else { return nil }

        let destURL = FileManager.default.temporaryDirectory.appendingPathComponent(
            "poly-dictation-isolated-\(UUID().uuidString).wav")
        try? FileManager.default.removeItem(at: destURL)
        let fd = open(destURL.path, O_CREAT | O_TRUNC | O_WRONLY | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { return nil }
        close(fd)

        var keepFile = false
        defer {
            if !keepFile { try? FileManager.default.removeItem(at: destURL) }
        }

        let description = AudioComponentDescription(
            componentType: kAudioUnitType_Effect,
            componentSubType: 0x766f_6973,  // 'vois' AUSoundIsolation
            componentManufacturer: kAudioUnitManufacturer_Apple,
            componentFlags: 0,
            componentFlagsMask: 0)
        let engine = AVAudioEngine()
        let player = AVAudioPlayerNode()
        let effect = AVAudioUnitEffect(audioComponentDescription: description)
        engine.attach(player)
        engine.attach(effect)
        engine.connect(player, to: effect, format: format)
        engine.connect(effect, to: engine.mainMixerNode, format: format)

        let maxFrames: AVAudioFrameCount = 4096
        try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: maxFrames)
        try engine.start()
        defer {
            player.stop()
            engine.stop()
        }

        player.scheduleFile(sourceFile, at: nil)
        player.play()

        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatLinearPCM,
            AVSampleRateKey: format.sampleRate,
            AVNumberOfChannelsKey: format.channelCount,
            AVLinearPCMBitDepthKey: 16,
            AVLinearPCMIsFloatKey: false,
            AVLinearPCMIsBigEndianKey: false,
            AVLinearPCMIsNonInterleaved: false,
        ]
        var written: AVAudioFramePosition = 0
        do {
            let outFile = try AVAudioFile(
                forWriting: destURL, settings: settings, commonFormat: format.commonFormat,
                interleaved: format.isInterleaved)
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: destURL.path)
            guard let buffer = AVAudioPCMBuffer(pcmFormat: engine.manualRenderingFormat, frameCapacity: maxFrames)
            else { return nil }
            let latencyFrames = AVAudioFramePosition((effect.auAudioUnit.latency * format.sampleRate).rounded(.up))
            let targetFrames = totalFrames + max(0, latencyFrames)
            var skippedCycles = 0
            renderLoop: while engine.manualRenderingSampleTime < targetFrames {
                try Task.checkCancellation()
                let remaining = targetFrames - engine.manualRenderingSampleTime
                let toRender = AVAudioFrameCount(min(remaining, AVAudioFramePosition(maxFrames)))
                let status = try engine.renderOffline(toRender, to: buffer)
                switch status {
                case .success:
                    skippedCycles = 0
                    if buffer.frameLength > 0 {
                        try outFile.write(from: buffer)
                        written += AVAudioFramePosition(buffer.frameLength)
                    }
                case .insufficientDataFromInputNode:
                    break renderLoop
                case .cannotDoInCurrentContext:
                    skippedCycles += 1
                    if skippedCycles >= 64 { return nil }
                case .error:
                    return nil
                @unknown default:
                    break renderLoop
                }
            }
        }
        guard written > 0 else { return nil }
        keepFile = true
        return destURL
    }
}
