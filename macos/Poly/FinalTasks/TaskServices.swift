import AVFoundation
import AppKit
import UniformTypeIdentifiers
import UserNotifications

@MainActor
enum TaskServices {
    static func customSound(_ value: String) -> String? {
        guard value.hasPrefix("custom:"), let id = UUID(uuidString: String(value.dropFirst(7))) else { return nil }
        return "poly-\(id.uuidString).caf"
    }

    /// macOS's own sounds a notification can name, each with its file in `/System/Library/Sounds`. A notification plays
    /// a named sound only from `~/Library/Sounds` or the app's bundle (`UNNotificationSound.h`, `soundNamed:`), so the
    /// first time one is used, this Mac's own file is copied to `~/Library/Sounds` under Poly's name for it, and the
    /// app carries none.
    private static let systemSounds = [
        "Classic": "Sosumi", "Basso": "Basso", "Glass": "Glass", "Ping": "Ping", "Pop": "Pop", "Purr": "Purr",
        "Tink": "Tink",
    ]

    static func soundName(_ value: String) throws -> String {
        if let name = customSound(value) { return name }
        guard let system = systemSounds[value] else {
            throw SoundError(errorDescription: "Poly has no sound named \(value).")
        }
        let folder = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Sounds")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let target = folder.appendingPathComponent("poly-\(value.lowercased()).aiff")
        if !FileManager.default.fileExists(atPath: target.path) {
            try FileManager.default.copyItem(
                at: URL(filePath: "/System/Library/Sounds/\(system).aiff"), to: target)
        }
        return target.lastPathComponent
    }

    private static func importSound(window: NSWindow) async throws -> String? {
        let panel = NSOpenPanel()
        panel.title = "Choose a sound file"
        panel.allowedContentTypes = [.audio]
        panel.canChooseDirectories = false
        panel.allowsMultipleSelection = false
        guard await panel.beginSheetModal(for: window) == .OK, let url = panel.url else { return nil }
        let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
        guard size > 0, size <= 10_000_000 else { throw SoundError.invalid }
        let source = try AVAudioFile(forReading: url)
        let duration = Double(source.length) / source.processingFormat.sampleRate
        guard duration > 0, duration < 30,
            let buffer = AVAudioPCMBuffer(
                pcmFormat: source.processingFormat, frameCapacity: AVAudioFrameCount(source.length))
        else { throw SoundError.invalid }
        try source.read(into: buffer)
        let id = UUID().uuidString
        let folder = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Sounds")
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let target = folder.appendingPathComponent("poly-\(id).caf")
        let output = try AVAudioFile(forWriting: target, settings: source.processingFormat.settings)
        try output.write(from: buffer)
        return "custom:\(id)"
    }

    private struct SoundError: LocalizedError {
        static let invalid = SoundError(errorDescription: "Choose an audio file under 30 seconds and 10 MB.")
        let errorDescription: String?
    }

    static func call(_ fields: [String: Any], window: NSWindow) async -> (Any?, String?) {
        switch fields["action"] as? String {
        case "savePlan":
            guard let text = fields["text"] as? String else { return (nil, "A plan needs text.") }
            let rawName = (fields["name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let suggested = DownloadPreferences.sanitizedFilename(rawName, fallback: "plan.md")
            if DownloadPreferences.saveToDefault, let folder = DownloadPreferences.preparedFolderURL() {
                let url = DownloadPreferences.uniqueDestination(in: folder, filename: suggested, fallback: "plan.md")
                do {
                    try text.write(to: url, atomically: true, encoding: .utf8)
                    return (true, nil)
                } catch { return (nil, error.localizedDescription) }
            }
            let panel = NSSavePanel()
            panel.canCreateDirectories = true
            if let dir = DownloadPreferences.panelDirectoryURL() { panel.directoryURL = dir }
            if let title = fields["title"] as? String, !title.isEmpty { panel.title = title }
            panel.nameFieldStringValue = suggested
            panel.allowedContentTypes = [UTType(filenameExtension: "md") ?? .plainText]
            guard await panel.beginSheetModal(for: window) == .OK, let url = panel.url else { return (false, nil) }
            do {
                try text.write(to: url, atomically: true, encoding: .utf8)
                return (true, nil)
            } catch { return (nil, error.localizedDescription) }
        case "chooseSound":
            do { return (try await importSound(window: window), nil) } catch {
                return (nil, error.localizedDescription)
            }
        case "notificationStatus":
            let settings = await UNUserNotificationCenter.current().notificationSettings()
            let status: String
            switch settings.authorizationStatus {
            case .denied: status = "denied"
            case .notDetermined: status = "default"
            case .authorized, .provisional: status = "granted"
            @unknown default: status = "unknown"
            }
            return (status, nil)
        case "notificationSettings":
            // Poly's own page there.
            let app = Bundle.main.bundleIdentifier ?? ""
            let url = URL(
                string: "x-apple.systempreferences:com.apple.Notifications-Settings.extension?id=\(app)")!
            return NSWorkspace.shared.open(url) ? (true, nil) : (nil, "Couldn’t open System Settings.")
        default:
            return (nil, "Unknown task action.")
        }
    }
}
