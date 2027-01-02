// The window's content: Poly's own page (`public/`), drawn by WebKit and answered by the engine through `Bridge.swift`.
// Everything the page links to outside Poly opens in the user's browser, never in this window. What the page asks of
// the app itself comes through WebKit's reply handlers: the system's panel for a folder, or for
// files and folders, a notification with its sound, the window's drag and its title bar's double-click, the paths of a
// drop or of a paste, the thumbnail of an image the app handed it, the keys of the menu bar's items, the Mac app's own
// settings and the apps macOS offers for a file (`mac`), a plan saved to a file, a notification sound chosen, and
// whether notifications are allowed (`taskServices`), Poly's browser tabs (`browser`, `Browser.swift`), and dictation's
// recording and transcription (`media`). A download the page starts goes to the system's save panel.
import AppKit
import CryptoKit
import ImageIO
import UniformTypeIdentifiers
import UserNotifications
import WebKit

/// The page's web view, made by the window each time the engine is ready and taken down when it is not
/// (`MainWindow.swift`), held in AppKit's own views, never SwiftUI's: there the window counts it as refusing to move the
/// window, so a press on the page's top row is the page's.
@MainActor
enum WebView {
    /// The page's web view, loading Poly's page, and the coordinator that answers it, which the window keeps while the
    /// page shows; `titled` takes the page's title as it changes.
    static func make(bridge: Bridge, dataFolder: URL?, titled: @escaping @MainActor (String) -> Void) -> (
        view: PageView, coordinator: Coordinator
    ) {
        let coordinator = Coordinator(bridge: bridge, titled: titled)
        let configuration = WKWebViewConfiguration()
        // The page's own storage (its `poly:` keys) belongs to the data folder, as the chats it speaks of do: a copy of
        // the app on another folder (`POLY_DATA`) never reads or writes the user's default data.
        if let dataFolder { configuration.websiteDataStore = WKWebsiteDataStore(forIdentifier: Self.store(dataFolder)) }
        // The browser tabs keep their own store, of the same data folder, apart from the page's (`Browser.swift`).
        if let dataFolder {
            coordinator.browser.store = WKWebsiteDataStore(
                forIdentifier: Self.store(dataFolder.appendingPathComponent("browser")))
        }
        configuration.setURLSchemeHandler(bridge, forURLScheme: Bridge.scheme)
        // `window.webkit.messageHandlers.<name>`, each the call of `poly.app` of that name.
        let names = [
            "pickFolder", "pickFiles", "pickSaveFile", "notify", "startWindowDrag", "titleBarDoubleClick",
            "droppedPaths", "pastedPaths", "thumbnail", "menuKeys", "mac", "taskServices", "browser", "media",
        ]
        for name in names {
            configuration.userContentController.addScriptMessageHandler(coordinator, contentWorld: .page, name: name)
        }
        let view = PageView(frame: .zero, configuration: configuration)
        coordinator.appearance.install(on: view)
        #if DEBUG
            // Safari's Web Inspector can open the page in a debug build only.
            view.isInspectable = true
        #endif
        view.navigationDelegate = coordinator
        view.uiDelegate = coordinator
        coordinator.follow(view)
        bridge.attach(view)
        view.load(URLRequest(url: bridge.address))
        return (view, coordinator)
    }

    /// The page goes: the engine stopped, and the window shows why.
    static func dismantle(_ view: PageView, coordinator: Coordinator) {
        coordinator.appearance.reset()
        coordinator.downloads.reset()
        coordinator.media.cancel()
        coordinator.browser.reset()
        coordinator.bridge.detach(view)
    }

    /// The identifier of a data folder's store: the same for the same folder at every start, another for another
    /// folder. The folder is resolved as the engine resolves it (`realpathSync`, `src/engine.ts`), so one folder never
    /// has two stores, and named by a name-based UUID, version 5 (SHA-1, RFC 9562 §5.5), of its file URL in the RFC's
    /// URL namespace. A store whose folder is deleted is left where WebKit keeps it.
    private static func store(_ folder: URL) -> UUID {
        var path = folder.path(percentEncoded: false)
        if let real = realpath(path, nil) {
            path = String(cString: real)
            free(real)
        }
        let name = URL(filePath: path, directoryHint: .isDirectory).absoluteString
        // NameSpace_URL (RFC 9562 §6.6).
        let namespace = UUID(uuidString: "6BA7B811-9DAD-11D1-80B4-00C04FD430C8")!
        var bytes = Array(Insecure.SHA1.hash(data: withUnsafeBytes(of: namespace.uuid) { Data($0) } + Data(name.utf8)))
        bytes[6] = (bytes[6] & 0x0F) | 0x50
        bytes[8] = (bytes[8] & 0x3F) | 0x80
        return UUID(uuid: bytes.withUnsafeBytes { $0.load(as: uuid_t.self) })
    }

    /// The page's web view. It keeps the last mouse-down it was given, from which the window's drag starts when the
    /// page asks, and accepts the first click in an inactive window (`acceptsFirstMouse`).
    final class PageView: WKWebView {
        private(set) var lastMouseDown: NSEvent?

        override func mouseDown(with event: NSEvent) {
            lastMouseDown = event
            super.mouseDown(with: event)
        }

        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    }

    /// Tracks native `WKDownload` transfers across both the main page and browser tabs, pushing throttled progress and
    /// completion updates to the status bar (`mac.download`) while allowing cancel and Finder reveal for tracked files.
    @MainActor
    final class DownloadTracker {
        private final class Entry {
            let id: String
            weak var download: WKDownload?
            let name: String
            let destination: URL
            var observation: NSKeyValueObservation?
            var lastEmit: CFAbsoluteTime = 0

            init(id: String, download: WKDownload, name: String, destination: URL) {
                self.id = id
                self.download = download
                self.name = name
                self.destination = destination
            }
        }

        private weak var bridge: Bridge?
        private var byDownload: [ObjectIdentifier: Entry] = [:]
        private var byID: [String: Entry] = [:]
        private var completedPaths: Set<String> = []

        init(bridge: Bridge) { self.bridge = bridge }

        func track(_ download: WKDownload, filename: String, destination: URL) {
            let key = ObjectIdentifier(download)
            if let existing = byDownload.removeValue(forKey: key) {
                existing.observation?.invalidate()
                byID.removeValue(forKey: existing.id)
            }
            let id = UUID().uuidString.lowercased()
            let entry = Entry(id: id, download: download, name: filename, destination: destination)
            byDownload[key] = entry
            byID[id] = entry
            emit(entry, state: "downloading", force: true)
            let trackedID = id
            entry.observation = download.progress.observe(\.completedUnitCount, options: [.new]) { [weak self] _, _ in
                Task { @MainActor [weak self] in
                    guard let self, let current = self.byID[trackedID] else { return }
                    self.emit(current, state: "downloading", force: false)
                }
            }
        }

        func finish(_ download: WKDownload) {
            let key = ObjectIdentifier(download)
            guard let entry = byDownload.removeValue(forKey: key) else { return }
            entry.observation?.invalidate()
            entry.observation = nil
            byID.removeValue(forKey: entry.id)
            completedPaths.insert(entry.destination.path)
            emit(entry, state: "done", force: true)
        }

        func fail(_ download: WKDownload, error: Error) {
            let key = ObjectIdentifier(download)
            guard let entry = byDownload.removeValue(forKey: key) else { return }
            entry.observation?.invalidate()
            entry.observation = nil
            byID.removeValue(forKey: entry.id)
            let ns = error as NSError
            if ns.domain == NSURLErrorDomain, ns.code == NSURLErrorCancelled {
                emit(entry, state: "cancelled", force: true)
                return
            }
            emit(entry, state: "failed", error: error.localizedDescription, force: true)
        }

        func cancel(id: String) {
            guard let entry = byID.removeValue(forKey: id) else { return }
            entry.observation?.invalidate()
            entry.observation = nil
            if let download = entry.download {
                byDownload.removeValue(forKey: ObjectIdentifier(download))
                download.cancel { _ in }
            }
            emit(entry, state: "cancelled", force: true)
        }

        func reveal(path: String) -> Bool {
            guard completedPaths.contains(path), FileManager.default.fileExists(atPath: path) else { return false }
            NSWorkspace.shared.activateFileViewerSelecting([URL(filePath: path)])
            return true
        }

        func reset() {
            for entry in byDownload.values { entry.observation?.invalidate() }
            byDownload.removeAll()
            byID.removeAll()
        }

        private func emit(_ entry: Entry, state: String, error: String? = nil, force: Bool) {
            let now = CFAbsoluteTimeGetCurrent()
            if !force, now - entry.lastEmit < 0.12 { return }
            entry.lastEmit = now
            let progress = entry.download?.progress
            let received = max(0, progress?.completedUnitCount ?? 0)
            let total = max(0, progress?.totalUnitCount ?? 0)
            var payload: [String: Any] = [
                "id": entry.id,
                "name": entry.name,
                "path": entry.destination.path,
                "state": state,
                "receivedBytes": received,
                "totalBytes": total,
                "canCancel": state == "downloading",
            ]
            if let error { payload["error"] = error }
            guard let data = try? JSONSerialization.data(withJSONObject: payload),
                let json = String(data: data, encoding: .utf8)
            else { return }
            bridge?.command("mac.download", json)
        }
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandlerWithReply,
        WKDownloadDelegate
    {
        let bridge: Bridge
        let appearance = FinalSettingsAppearance()
        let downloads: DownloadTracker
        private let titled: @MainActor (String) -> Void
        private var titleObservation: NSKeyValueObservation?

        init(bridge: Bridge, titled: @escaping @MainActor (String) -> Void) {
            self.bridge = bridge
            self.downloads = DownloadTracker(bridge: bridge)
            self.titled = titled
            super.init()
            browser.downloads = downloads
            browser.readStream = { [weak bridge] path, range, receive in
                bridge?.readStream(path: path, range: range, receive)
            }
            browser.cancelStream = { [weak bridge] id in
                bridge?.cancelStream(id)
            }
            browser.emit = { [weak bridge] event in bridge?.browserEvent(event) }
        }

        /// The window takes the page's title as it changes.
        func follow(_ view: WKWebView) {
            titleObservation = view.observe(\.title, options: [.initial, .new]) { [weak self] view, _ in
                MainActor.assumeIsolated { self?.titled(view.title ?? "") }
            }
        }

        private func isPoly(_ url: URL) -> Bool { url.scheme?.lowercased() == Bridge.scheme }

        private func mac(_ body: Any) async -> (Any?, String?) {
            guard let fields = body as? [String: Any], let action = fields["action"] as? String else {
                return (nil, "A Mac action is required.")
            }
            if action == "cancelDownload" {
                if let id = fields["id"] as? String, !id.isEmpty { downloads.cancel(id: id) }
                return (nil, nil)
            }
            if action == "revealDownload" {
                guard let path = fields["path"] as? String, !path.isEmpty else {
                    return (nil, "A download path is required.")
                }
                return downloads.reveal(path: path) ? (nil, nil) : (nil, "That downloaded file could not be found.")
            }
            guard let delegate = AppDelegate.current else { return (nil, "Poly is not ready.") }
            return await delegate.macAction(action, fields: fields, bridge: bridge)
        }

        /// Opens links outside Poly with a strict scheme allowlist: `http`, `https` and `mailto` open directly;
        /// unsafe/inline schemes are silently rejected; any other external scheme with a registered macOS handler
        /// prompts first with Cancel as the default button.
        private func openOutside(_ url: URL, window: NSWindow?) {
            switch url.scheme?.lowercased() ?? "" {
            case "http", "https", "mailto":
                NSWorkspace.shared.open(url)
            case "", "file", "javascript", "data", "blob", "about", Bridge.scheme:
                return
            default:
                guard let window, let app = NSWorkspace.shared.urlForApplication(toOpen: url) else { return }
                let rawName = FileManager.default.displayName(atPath: app.path(percentEncoded: false))
                let appName = (rawName as NSString).deletingPathExtension
                Task { @MainActor in
                    let alert = NSAlert()
                    alert.messageText = "Open in “\(appName)”?"
                    alert.informativeText = String(url.absoluteString.prefix(500))
                    alert.addButton(withTitle: "Cancel")
                    alert.addButton(withTitle: "Open")
                    if await alert.beginSheetModal(for: window) == .alertSecondButtonReturn {
                        NSWorkspace.shared.open(url)
                    }
                }
            }
        }

        func webView(
            _ webView: WKWebView, decidePolicyFor action: WKNavigationAction
        ) async -> WKNavigationActionPolicy {
            // A `poly:` address may only be opened by Poly's own page. Any subframe attempting to navigate or download
            // from it (for example, a previewed page's script) is cancelled before reaching the bridge; the main
            // frame's own loads and subframes are allowed.
            if let url = action.request.url, isPoly(url), !action.sourceFrame.isMainFrame { return .cancel }
            // A download of the page's own (an `<a download>` of a `blob:` or `data:` address, or of Poly's): the save
            // panel.
            if action.shouldPerformDownload,
                ["blob", "data", Bridge.scheme].contains(action.request.url?.scheme?.lowercased() ?? "")
            {
                return .download
            }
            guard let url = action.request.url, !isPoly(url), url.scheme?.lowercased() != "about" else { return .allow }
            // A frame other than the page (a previewed page, whose scripts run) opens an external URL only from a link
            // the person clicks; a navigation its script starts on its own opens nothing.
            if !action.sourceFrame.isMainFrame, action.navigationType != .linkActivated { return .cancel }
            openOutside(url, window: webView.window)
            return .cancel
        }

        /// Poly's browser tabs (`Browser.swift`): only Poly's own page asks (`userContentController`'s guard), and what
        /// the tabs say goes back to it as the page's `browser.event` command.
        let browser = BrowserHost()
        private func browserRequest(_ message: WKScriptMessage) async -> (Any?, String?) {
            guard let view = message.webView else { return (nil, "Poly has no page to place a browser on.") }
            do { return (try await browser.request(message.body, parent: view), nil) } catch {
                return (nil, error.localizedDescription)
            }
        }

        /// The page opens its links in a new window (`window.open`): that is the user's default browser.
        func webView(
            _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
            for action: WKNavigationAction, windowFeatures: WKWindowFeatures
        ) -> WKWebView? {
            if !action.sourceFrame.isMainFrame, action.navigationType != .linkActivated { return nil }
            if let url = action.request.url, !isPoly(url) {
                openOutside(url, window: webView.window)
            }
            return nil
        }

        func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
            download.delegate = self
        }

        /// Where a download goes: directly into the configured folder when `downloadToDefault` is on, else the save
        /// panel as a sheet on the window.
        func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String)
            async -> URL?
        {
            if DownloadPreferences.saveToDefault, let folder = DownloadPreferences.preparedFolderURL() {
                let url = DownloadPreferences.uniqueDestination(in: folder, filename: suggestedFilename)
                downloads.track(download, filename: url.lastPathComponent, destination: url)
                return url
            }
            guard let window = download.webView?.window else { return nil }
            let panel = NSSavePanel()
            panel.canCreateDirectories = true
            if let dir = DownloadPreferences.panelDirectoryURL() { panel.directoryURL = dir }
            panel.nameFieldStringValue = DownloadPreferences.sanitizedFilename(suggestedFilename)
            guard let url = await Self.destination(panel, for: window) else { return nil }
            downloads.track(download, filename: url.lastPathComponent, destination: url)
            return url
        }

        func downloadDidFinish(_ download: WKDownload) {
            downloads.finish(download)
        }

        /// The file chosen in a download's save panel. WebKit writes no file over another, so one the person chose to
        /// replace goes to the Trash first.
        static func destination(_ panel: NSSavePanel, for window: NSWindow) async -> URL? {
            guard await panel.beginSheetModal(for: window) == .OK, let url = panel.url else { return nil }
            guard FileManager.default.fileExists(atPath: url.path) else { return url }
            do { try FileManager.default.trashItem(at: url, resultingItemURL: nil) } catch {
                tell(window, "The download failed: \(error.localizedDescription)")
                return nil
            }
            return url
        }

        func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
            downloads.fail(download, error: error)
            let error = error as NSError
            if error.domain == NSURLErrorDomain, error.code == NSURLErrorCancelled { return }
            guard let window = download.webView?.window else { return }
            Self.tell(window, "The download failed: \(error.localizedDescription)")
        }

        static func tell(_ window: NSWindow, _ text: String) {
            let alert = NSAlert()
            alert.messageText = text
            alert.addButton(withTitle: "OK")
            alert.beginSheetModal(for: window)
        }

        func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
            // The page loads again: its browser tabs' views and any active dictation go with it.
            media.cancel()
            browser.reset()
            bridge.page(webView, loaded: false)
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            // The page takes the keys at once (its own ⌘K, ⌘L, ⌘B, ⌘.).
            webView.window?.makeFirstResponder(webView)
            bridge.page(webView, loaded: true)
        }

        /// WebKit's own process for the page ended: the page is loaded again, and reads its state from the engine.
        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            media.cancel()
            browser.reset()
            bridge.page(webView, loaded: false)
            webView.reload()
        }

        let media = Media()
        /// One call of the page's. Each answers a value, or `nil` and why it could not.
        func userContentController(
            _ userContentController: WKUserContentController, didReceive message: WKScriptMessage
        ) async -> (Any?, String?) {
            // Every message handler here belongs to Poly's own page alone; requests from any other frame (such as a
            // previewed page's script) are refused before acting.
            guard Bridge.isPage(message.frameInfo) else { return (nil, "Only Poly's own page may ask this.") }
            // The keys of the menu items of the page's commands: they act on the menu bar, and need no window.
            if message.name == "menuKeys" { return (nil, bridge.menuKeys.take(message.body)) }
            if message.name == "mac" { return await mac(message.body) }
            if message.name == "browser" { return await browserRequest(message) }
            if message.name == "notify" { return await Self.handleNotify(message.body) }
            guard let window = message.webView?.window else { return (nil, "Poly has no window to ask in.") }
            switch message.name {
            case "taskServices":
                return await TaskServices.call(message.body as? [String: Any] ?? [:], window: window)
            case "media":
                do { return (try await media.request(message.body), nil) } catch {
                    return (nil, error.localizedDescription)
                }
            case "startWindowDrag":
                // The mouse-down the page answers: the drag starts from it, so the window moves with the pointer.
                guard let event = (message.webView as? PageView)?.lastMouseDown else { return (nil, "No mouse-down.") }
                window.performDrag(with: event)
                return (nil, nil)
            case "titleBarDoubleClick":
                // What the user's setting says for a title bar's double-click (System Settings › Desktop & Dock).
                switch UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick") {
                case "Minimize": window.performMiniaturize(nil)
                case "None": break
                default: window.performZoom(nil)
                }
                return (nil, nil)
            case "droppedPaths":
                // The drop's own pasteboard: the page's drop event carries no path.
                let urls = NSPasteboard(name: .drag).readObjects(
                    forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true])
                let paths = (urls as? [URL] ?? []).map(\.path)
                bridge.handed.formUnion(paths)
                return (paths, nil)
            case "pastedPaths":
                // Files copied in Finder and pasted into the message box: the general pasteboard's file URLs, as a
                // drop's are read from the drag pasteboard.
                let urls = NSPasteboard.general.readObjects(
                    forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true])
                let paths = (urls as? [URL] ?? []).map(\.path)
                bridge.handed.formUnion(paths)
                return (paths, nil)
            case "pickFiles":
                // The composer's +: the system's panel for files and folders, several at once. The answer is
                // their paths, none when the panel was cancelled.
                let panel = NSOpenPanel()
                panel.canChooseDirectories = true
                panel.canChooseFiles = true
                panel.allowsMultipleSelection = true
                let answer = await panel.beginSheetModal(for: window)
                let paths = answer == .OK ? panel.urls.map(\.path) : []
                bridge.handed.formUnion(paths)
                return (paths, nil)
            case "pickSaveFile":
                // Save As of an untitled document (New File): the system's save panel, as a sheet on the window, in the
                // chat's folder and offering the page's name for the file, as a Mac app's Save As and VS Code's
                // (`pickFileToSave`, the system's dialog by default). Its New Folder makes a folder that is not there
                // yet, and a file already there is asked about by the panel itself (Replace). The answer is the file's
                // whole path, or nothing when the panel was cancelled. New Project on this Mac uses the same panel for
                // its name and location, with its own `title`, `prompt` (the button) and `nameFieldLabel`; a field not
                // given keeps the panel's own.
                let fields = message.body as? [String: Any]
                let panel = NSSavePanel()
                panel.canCreateDirectories = true
                // `~` (New Project's start where this Mac has no project yet) is the home folder, as the page means it.
                if let folder = fields?["folder"] as? String, !folder.isEmpty {
                    let expanded = (folder as NSString).expandingTildeInPath
                    panel.directoryURL = URL(filePath: expanded, directoryHint: .isDirectory)
                }
                if let name = fields?["name"] as? String, !name.isEmpty { panel.nameFieldStringValue = name }
                if let title = fields?["title"] as? String, !title.isEmpty { panel.title = title }
                if let prompt = fields?["prompt"] as? String, !prompt.isEmpty { panel.prompt = prompt }
                if let label = fields?["nameFieldLabel"] as? String, !label.isEmpty { panel.nameFieldLabel = label }
                let answer = await panel.beginSheetModal(for: window)
                return (answer == .OK ? panel.url?.path : nil, nil)
            case "thumbnail":
                // An image attached by its path before its chat exists: only a path this launch handed the page.
                guard let path = (message.body as? [String: Any])?["path"] as? String, bridge.handed.contains(path)
                else { return (nil, nil) }
                return (await Self.thumbnail(path), nil)
            default:
                // `pickFolder`: the system's folder panel, as a sheet on the window. The answer is the folder's
                // path, or nothing when the panel was cancelled.
                let fields = message.body as? [String: Any]
                let panel = NSOpenPanel()
                panel.canChooseDirectories = true
                panel.canChooseFiles = false
                panel.allowsMultipleSelection = false
                // New Folder in the panel, as Codex's and VS Code's Open Folder have it.
                panel.canCreateDirectories = true
                if let folder = fields?["folder"] as? String, !folder.isEmpty {
                    let expanded = (folder as NSString).expandingTildeInPath
                    panel.directoryURL = URL(filePath: expanded, directoryHint: .isDirectory)
                }
                if let title = fields?["title"] as? String, !title.isEmpty { panel.title = title }
                if let prompt = fields?["prompt"] as? String, !prompt.isEmpty {
                    panel.prompt = prompt
                } else {
                    panel.prompt = "Open"
                }
                let answer = await panel.beginSheetModal(for: window)
                return (answer == .OK ? panel.url?.path : nil, nil)
            }
        }

        /// The image at `path` as a PNG `data:` address at most 96 px on its long side, or `nil` where the file does not
        /// decode as an image. ImageIO's own thumbnail decodes at the small size and turns a photo as it was taken. Off
        /// the main thread.
        @concurrent nonisolated private static func thumbnail(_ path: String) async -> String? {
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: 96,
            ]
            let png = NSMutableData()
            guard let source = CGImageSourceCreateWithURL(URL(filePath: path) as CFURL, nil),
                let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
                let destination = CGImageDestinationCreateWithData(png, UTType.png.identifier as CFString, 1, nil)
            else { return nil }
            CGImageDestinationAddImage(destination, image, nil)
            guard CGImageDestinationFinalize(destination) else { return nil }
            return "data:image/png;base64,\((png as Data).base64EncodedString())"
        }

        /// Handles `notify` script messages: posting a deterministic notification (optionally with an approval category
        /// and request ID), withdrawing delivered notifications for a chat/identifier when a wait clears or is viewed, or
        /// setting the Dock icon's badge.
        private static func handleNotify(_ raw: Any) async -> (Any?, String?) {
            guard let fields = raw as? [String: Any] else { return (nil, "A notification needs fields.") }
            if fields["action"] as? String == "withdraw" {
                await withdrawNotifications(
                    id: fields["id"] as? String, chat: fields["chat"] as? String, scope: fields["scope"] as? String)
                return (nil, nil)
            }
            if fields["action"] as? String == "badge" {
                let count = fields["count"] as? Int ?? 0
                NSApp.dockTile.badgeLabel = count > 0 ? String(count) : nil
                return (nil, nil)
            }
            guard let title = fields["title"] as? String else {
                return (nil, "A notification needs a title.")
            }
            // The sound the page names; macOS's alert sound where it names none.
            let error = await Self.notify(
                title, subtitle: fields["subtitle"] as? String ?? "", fields["body"] as? String ?? "",
                chat: fields["chat"] as? String,
                sound: fields["sound"] as? String ?? "default", id: fields["id"] as? String,
                requestId: fields["requestId"] as? String, category: fields["category"] as? String)
            return (nil, error)
        }

        /// Removes delivered and pending notifications matching an identifier or a chat ID (optionally limited to
        /// agent wait notifications when `scope == "wait"`, or terminal wait notifications when `scope == "terminal-wait"`).
        private static func withdrawNotifications(id: String?, chat: String?, scope: String?) async {
            AppDelegate.current?.clearNotificationClaims(id: id, chat: chat, scope: scope)
            let center = UNUserNotificationCenter.current()
            var ids = Set<String>()
            if let id, !id.isEmpty { ids.insert(id) }
            if let chat, !chat.isEmpty {
                let prefix = "chat:\(chat):"
                let turnId = "chat:\(chat):turn"
                let terminalWaitId = "chat:\(chat):terminal-wait"
                let notWaits = [turnId, terminalWaitId, "chat:\(chat):message"]
                let delivered = await center.deliveredNotifications()
                for note in delivered {
                    let req = note.request
                    let noteChat = req.content.userInfo["chat"] as? String
                    let matchesChat = noteChat == chat || req.identifier.hasPrefix(prefix)
                    guard matchesChat else { continue }
                    if scope == "terminal-wait", req.identifier != terminalWaitId { continue }
                    if scope == "wait", notWaits.contains(req.identifier) { continue }
                    ids.insert(req.identifier)
                }
                if scope == "terminal-wait" {
                    ids.insert(terminalWaitId)
                } else if scope == "wait" {
                    ids.insert("chat:\(chat):wait")
                } else {
                    ids.insert("chat:\(chat):wait")
                    ids.insert(terminalWaitId)
                    ids.insert(turnId)
                }
            }
            guard !ids.isEmpty else { return }
            let list = Array(ids)
            center.removeDeliveredNotifications(withIdentifiers: list)
            center.removePendingNotificationRequests(withIdentifiers: list)
        }

        /// Posts a notification the page asked for, with the sound it named and a deterministic identifier so repeats
        /// replace rather than stack. The page decides when, by the user's settings; macOS asks the user's permission
        /// the first time. The answer is nothing, or why macOS posted none.
        private static func notify(
            _ title: String, subtitle: String, _ body: String, chat: String?, sound: String, id: String?,
            requestId: String?, category: String?
        ) async -> String? {
            let center = UNUserNotificationCenter.current()
            do {
                guard try await center.requestAuthorization(options: [.alert, .sound, .badge]) else {
                    return "Notifications are off for Poly in System Settings."
                }
                let content = UNMutableNotificationContent()
                content.title = title
                content.subtitle = subtitle
                content.body = body
                content.sound =
                    switch sound {
                    case "default": .default
                    case "none": nil
                    default:
                        UNNotificationSound(named: UNNotificationSoundName(rawValue: try TaskServices.soundName(sound)))
                    }
                var userInfo: [AnyHashable: Any] = [:]
                if let chat, !chat.isEmpty {
                    userInfo["chat"] = chat
                    content.threadIdentifier = "chat:\(chat)"
                }
                if let requestId, !requestId.isEmpty {
                    userInfo["requestId"] = requestId
                }
                if !userInfo.isEmpty { content.userInfo = userInfo }
                if let category, category == AppDelegate.approvalCategory {
                    content.categoryIdentifier = category
                }
                let identifier: String
                if let id, !id.isEmpty {
                    identifier = id
                } else if let chat, !chat.isEmpty, let requestId, !requestId.isEmpty {
                    identifier = "chat:\(chat):\(requestId)"
                } else if let chat, !chat.isEmpty {
                    identifier = "chat:\(chat):wait"
                } else {
                    identifier = UUID().uuidString
                }
                try await center.add(
                    UNNotificationRequest(identifier: identifier, content: content, trigger: nil))
                return nil
            } catch {
                return error.localizedDescription
            }
        }
    }
}
