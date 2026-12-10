import Foundation
import Speech

/// One local recognition request, cancelled with its owning media session. No service account or network fallback.
@MainActor
final class MediaTranscription {
    private var task: SFSpeechRecognitionTask?
    private var pending: CheckedContinuation<String, Error>?
    private var deadline: Task<Void, Never>?
    private var requestID: UUID?

    static var configured: Bool {
        !(Bundle.main.object(forInfoDictionaryKey: "NSSpeechRecognitionUsageDescription") as? String ?? "").isEmpty
    }
    static var available: Bool { configured && SFSpeechRecognizer()?.supportsOnDeviceRecognition == true }

    /// The languages this Mac recognizes on-device, named in the person's own language, for Settings' Language.
    static func languages() -> [[String: String]] {
        SFSpeechRecognizer.supportedLocales().compactMap { locale -> [String: String]? in
            guard SFSpeechRecognizer(locale: locale)?.supportsOnDeviceRecognition == true else { return nil }
            let name = Locale.current.localizedString(forIdentifier: locale.identifier) ?? locale.identifier
            return ["id": locale.identifier, "name": name]
        }.sorted { ($0["name"] ?? "") < ($1["name"] ?? "") }
    }

    /// A dictation's own recording, a WAV (`Media.finishRecording`), read by its extension, in the chosen language
    /// (none: the system's).
    func recognize(data: String, language: String?) async throws -> String {
        guard Self.available else {
            throw Media.failure("On-device dictation is not available in this build or language.")
        }
        guard requestID == nil else { throw Media.failure("A transcription is already running.") }
        let id = UUID()
        requestID = id
        defer { if requestID == id { requestID = nil } }
        let authorized = await withCheckedContinuation { continuation in
            // `@Sendable`: Speech calls back on its own queue; main-actor isolation would trap there (Swift 6).
            SFSpeechRecognizer.requestAuthorization { @Sendable status in
                continuation.resume(returning: status == .authorized)
            }
        }
        guard requestID == id else { throw Media.failure("Dictation was cancelled.") }
        guard authorized else { throw Media.failure("Allow Speech Recognition for Poly in System Settings.") }
        guard let bytes = Data(base64Encoded: data), !bytes.isEmpty, bytes.count <= 20 * 1024 * 1024 else {
            throw Media.failure("The dictation recording is empty or too large.")
        }
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(
            "poly-dictation-\(UUID().uuidString).wav")
        try bytes.write(to: url, options: .atomic)
        defer { try? FileManager.default.removeItem(at: url) }
        let chosen = language.flatMap { $0.isEmpty ? nil : SFSpeechRecognizer(locale: Locale(identifier: $0)) }
        guard let recognizer = chosen ?? SFSpeechRecognizer(), recognizer.isAvailable,
            recognizer.supportsOnDeviceRecognition
        else {
            throw Media.failure(
                "On-device recognition is unavailable for the chosen language. Choose another in Settings.")
        }
        let request = SFSpeechURLRecognitionRequest(url: url)
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = false
        request.taskHint = .dictation
        // Punctuation as macOS's own dictation adds it (its Auto-punctuation, on by default).
        request.addsPunctuation = true
        return try await withCheckedThrowingContinuation { continuation in
            pending = continuation
            task = recognizer.recognitionTask(with: request) { @Sendable [weak self] result, error in
                let text = result?.bestTranscription.formattedString
                let final = result?.isFinal == true
                let failure = error?.localizedDescription
                Task { @MainActor in
                    guard self?.requestID == id else { return }
                    if let failure {
                        self?.finish(.failure(Media.failure(failure)))
                    } else if final, let text {
                        self?.finish(.success(text))
                    }
                }
            }
            deadline = Task { [weak self] in
                try? await Task.sleep(for: .seconds(60))
                if !Task.isCancelled {
                    self?.finish(.failure(Media.failure("On-device transcription timed out. Try a shorter recording.")))
                }
            }
        }
    }

    private func finish(_ result: Result<String, Error>) {
        guard let continuation = pending else { return }
        pending = nil
        deadline?.cancel()
        deadline = nil
        task?.cancel()
        task = nil
        continuation.resume(with: result)
    }

    func cancel() {
        requestID = nil
        finish(.failure(Media.failure("Dictation was cancelled.")))
    }
}
