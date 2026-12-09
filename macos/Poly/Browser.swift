// Poly's browser tab (`public/browser.js`): a `WKWebView` of its own for each browser tab, laid over the page where the
// page places it, as the Codex app and Orca lay a guest web view over their tab (Electron's `<webview>`; WebKit has no
// web view inside a page, so the native one is placed over the tab's stage). A web address, a dev server on localhost,
// or a file of this Mac, loaded by WebKit itself (`loadFileURL(_:allowingReadAccessTo:)`), so that a page's relative
// styles, scripts, modules, pictures and `fetch` load as they do in a browser, with nothing rewritten.
//
// Cut off from Poly: each view has its own configuration and its own data store, no script message handler and no
// `poly:` scheme, so no script of a website reaches the bridge, the engine or Poly's page; a file page reads only inside
// the folder it was opened with (WebKit's own sandbox extension), never the home folder whole.
//
// How the native browser overlay stays reliable:
// - the page hid every browser view while any menu or dialog was open anywhere; now the page hides a view only while
//   something is drawn over its own stage, and shows a still picture of it there meanwhile (`freeze`), so a menu,
//   a tooltip or ⌘K over the page shows over the page and nothing flashes blank;
// - a reload of Poly's page left the old views on screen over the new page; `reset` now takes them all out;
// - the views took ⌘R, ⌘[ and ⌘] whether they had the focus or not (`performKeyEquivalent` reaches every view); the
//   keys are now taken only while a browser view holds the focus (`keys`).
import AppKit
import WebKit

/// A browser tab's own web view: the class the app's key handling knows a browser by (`Bridge.command`).
@MainActor
final class BrowserPageView: WKWebView {
    var tab = ""
    var onFocus: (() -> Void)?

    override func becomeFirstResponder() -> Bool {
        let accepted = super.becomeFirstResponder()
        if accepted { onFocus?() }
        return accepted
    }
}

@MainActor
final class BrowserHost: NSObject, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    /// The browser's one store: the window's host gives it the data folder's own (`WebView.make`,
    /// `WKWebsiteDataStore(forIdentifier:)`), so that sign-ins and storage stay across a quit, and a copy of the app on
    /// another data folder (`POLY_DATA`) never shares the user's default data. This one, with no data folder, the app
    /// never uses.
    var store = WKWebsiteDataStore.nonPersistent()
    var emit: (([String: Any]) -> Void)?

    private final class Tab {
        let view: BrowserPageView
        let surface: NSView
        /// The folders this tab's file pages were opened with: a file page may go only inside one, also by Back and
        /// Forward after a web page between.
        var roots: [URL] = []
        var error: [String: Any]?
        var watches: [NSKeyValueObservation] = []
        var queued = false
        /// The site whose dialogs and downloads are counted below, and their counts and stops (`site`).
        var site: String?
        var dialogs = 0
        var downloads = 0
        var quietDialogs = false
        var quietDownloads = false
        /// Per-tab document zoom multiplier (`0.5...3.0`, default `1.0`), composed with `parent.pageZoom`.
        var tabZoom: CGFloat = 1.0
        /// A save panel of this tab's is showing: a second download waits for none.
        var saving = false
        init(view: BrowserPageView, surface: NSView) {
            self.view = view
            self.surface = surface
        }
    }
    private var tabs: [String: Tab] = [:]
    private weak var parent: WKWebView?
    private var keyMonitor: Any?
    private let microphoneAvailable =
        Bundle.main.object(forInfoDictionaryKey: "NSMicrophoneUsageDescription") as? String != nil

    private func failure(_ text: String) -> NSError {
        NSError(domain: "PolyBrowser", code: 1, userInfo: [NSLocalizedDescriptionKey: text])
    }

    /// A web address the page gives: http or https only.
    private func web(_ value: Any?) throws -> URL {
        guard let text = value as? String, let url = URL(string: text),
            ["https", "http"].contains(url.scheme?.lowercased() ?? ""), url.host != nil
        else { throw failure("Use an http or https address.") }
        return url
    }

    /// A file of this Mac and the folder its page may read in: `root` where it holds the file, else the file's own
    /// folder, as the Codex app's file preview takes the workspace's folder, else the file's. Never the home folder or a
    /// folder above it: a file there may read only itself.
    private func local(_ value: Any?, root given: Any?) throws -> (file: URL, root: URL) {
        guard var path = value as? String, !path.isEmpty else { throw failure("Name a file.") }
        if path == "~" || path.hasPrefix("~/") { path = NSHomeDirectory() + path.dropFirst() }
        guard path.hasPrefix("/") else { throw failure("Give the file's whole path.") }
        let file = URL(filePath: path).standardizedFileURL.resolvingSymlinksInPath()
        var isFolder: ObjCBool = false
        guard FileManager.default.fileExists(atPath: file.path, isDirectory: &isFolder) else {
            throw failure("There is no file at \(path).")
        }
        guard !isFolder.boolValue else { throw failure("\(path) is a folder, not a file.") }
        var root = file.deletingLastPathComponent()
        if let text = given as? String, text.hasPrefix("/") {
            let folder = URL(filePath: text, directoryHint: .isDirectory).standardizedFileURL.resolvingSymlinksInPath()
            if Self.holds(folder, file) { root = folder }
        }
        let home = URL(filePath: NSHomeDirectory(), directoryHint: .isDirectory).standardizedFileURL
            .resolvingSymlinksInPath()
        let wide = { (folder: URL) in folder.path == home.path || Self.holds(folder, home) }
        if wide(root) { root = wide(file.deletingLastPathComponent()) ? file : file.deletingLastPathComponent() }
        return (file, root)
    }

    /// Whether `item` is inside `folder` (not the folder itself).
    private static func holds(_ folder: URL, _ item: URL) -> Bool {
        let base = folder.path.hasSuffix("/") ? folder.path : folder.path + "/"
        return item.path.hasPrefix(base)
    }

    /// The folder of this tab's that holds `url` (the deepest), or the file it was opened with; nil where none does.
    private func root(of url: URL, in tab: Tab) -> URL? {
        guard url.isFileURL else { return nil }
        let target = url.standardizedFileURL.resolvingSymlinksInPath()
        let holding = tab.roots.filter { target.path == $0.path || Self.holds($0, target) }
        return holding.max { $0.path.count < $1.path.count }
    }

    func request(_ body: Any, parent: WKWebView) async throws -> Any {
        self.parent = parent
        guard let input = body as? [String: Any], let action = input["action"] as? String else {
            throw failure("Invalid browser request.")
        }
        if action == "external" { return try await external(input) }
        guard let id = input["id"] as? String, !id.isEmpty else { throw failure("Name a browser tab.") }
        if action == "open" {
            let tab = tabs[id] ?? make(id, in: parent)
            if input["url"] != nil || input["file"] != nil { try load(tab, input) }
            return [:]
        }
        guard let tab = tabs[id] else { throw failure("The browser tab is closed.") }
        let view = tab.view
        switch action {
        case "navigate": try load(tab, input)
        case "back": view.goBack()
        case "forward": view.goForward()
        case "reload":
            // After its web content process ended, a file page is loaded again with its folder, which that process held.
            if tab.error?["crashed"] as? Bool == true, let url = view.url, let root = root(of: url, in: tab) {
                tab.error = nil
                view.loadFileURL(url, allowingReadAccessTo: root)
            } else if view.url == nil, let failed = tab.error?["url"] as? String, let url = URL(string: failed) {
                // A first load that failed has no page to reload: it is tried again.
                tab.error = nil
                if let root = root(of: url, in: tab) {
                    view.loadFileURL(url, allowingReadAccessTo: root)
                } else {
                    view.load(URLRequest(url: url))
                }
            } else {
                tab.error = nil
                view.reload()
            }
            changed(tab)
        case "stop": view.stopLoading()
        case "focus": view.window?.makeFirstResponder(view)
        case "zoom":
            let percent = min(300, max(50, (input["percent"] as? NSNumber)?.doubleValue ?? 100))
            tab.tabZoom = CGFloat(percent) / 100
            view.pageZoom = parent.pageZoom * tab.tabZoom
        case "layout": try layout(tab, input, parent: parent)
        case "freeze":
            // A still picture of the page, which the page shows in the view's place while something is drawn over it.
            let image = try await view.takeSnapshot(configuration: nil)
            guard let tiff = image.tiffRepresentation, let bitmap = NSBitmapImageRep(data: tiff),
                let jpeg = bitmap.representation(using: .jpeg, properties: [.compressionFactor: 0.82])
            else { throw failure("No picture of the page.") }
            return ["image": "data:image/jpeg;base64,\(jpeg.base64EncodedString())"]
        case "find":
            let config = WKFindConfiguration()
            config.backwards = input["backwards"] as? Bool == true
            config.wraps = true
            let result = try await view.find(input["text"] as? String ?? "", configuration: config)
            return ["found": result.matchFound]
        case "close": close(id)
        default: throw failure("Unknown browser action.")
        }
        return [:]
    }

    private func make(_ id: String, in parent: WKWebView) -> Tab {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = store
        // A new window only from the person's click, as in every browser: a script's `window.open` without one is
        // refused, so a page cannot flood Poly with tabs (`createWebViewWith` still opens a clicked link's).
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        // A file page's script reads no other file (WebKit's `allowFileAccessFromFileURLs` left off, as Safari has it
        // unless its Develop menu's "Disable Local File Restrictions" is chosen), so a local page cannot read the
        // project's `.env` and send it out; the page itself still opens and shows.
        let view = BrowserPageView(frame: .zero, configuration: config)
        view.tab = id
        view.pageZoom = parent.pageZoom
        view.isInspectable = true
        view.allowsBackForwardNavigationGestures = true
        view.navigationDelegate = self
        view.uiDelegate = self
        view.onFocus = { [weak self] in
            self?.emit?(["kind": "focus", "id": id])
        }
        let surface = NSView(frame: .zero)
        surface.wantsLayer = true
        surface.layer?.masksToBounds = true
        surface.isHidden = true
        surface.addSubview(view)
        parent.addSubview(surface)
        let tab = Tab(view: view, surface: surface)
        // WebKit tells these on the main thread; each names the tab by its id, which the change looks up there.
        let changes: [NSKeyValueObservation] = [
            view.observe(\.isLoading) { [weak self] _, _ in MainActor.assumeIsolated { self?.queue(id) } },
            view.observe(\.estimatedProgress) { [weak self] _, _ in MainActor.assumeIsolated { self?.queue(id) } },
            view.observe(\.title) { [weak self] _, _ in MainActor.assumeIsolated { self?.queue(id) } },
            view.observe(\.url) { [weak self] _, _ in MainActor.assumeIsolated { self?.queue(id) } },
            view.observe(\.canGoBack) { [weak self] _, _ in MainActor.assumeIsolated { self?.queue(id) } },
            view.observe(\.canGoForward) { [weak self] _, _ in MainActor.assumeIsolated { self?.queue(id) } },
        ]
        tab.watches = changes
        tabs[id] = tab
        watchKeys()
        return tab
    }

    private func load(_ tab: Tab, _ input: [String: Any]) throws {
        tab.error = nil
        if input["file"] != nil {
            let (file, root) = try local(input["file"], root: input["root"])
            if !tab.roots.contains(root) { tab.roots.append(root) }
            tab.view.loadFileURL(file, allowingReadAccessTo: root)
        } else {
            tab.view.load(URLRequest(url: try web(input["url"])))
        }
        changed(tab)
    }

    /// The view over the tab's stage: the page gives the stage's place in its own units, which the window's zoom
    /// scales (`Bridge.zoom`), and the page inside is drawn at `parent.pageZoom * tab.tabZoom`.
    private func layout(_ tab: Tab, _ input: [String: Any], parent: WKWebView) throws {
        tab.surface.isHidden = input["visible"] as? Bool != true
        guard !tab.surface.isHidden else {
            if tab.view.window?.firstResponder === tab.view { tab.view.window?.makeFirstResponder(parent) }
            return
        }
        func number(_ key: String) -> CGFloat { CGFloat((input[key] as? NSNumber)?.doubleValue ?? 0) }
        let zoom = parent.pageZoom
        let width = number("width")
        let height = number("height")
        guard width > 0, height > 0 else { throw failure("Invalid browser viewport.") }
        let x = number("x") * zoom
        let y = number("y") * zoom
        let frame = NSSize(width: width * zoom, height: height * zoom)
        tab.surface.frame = NSRect(
            x: x, y: parent.isFlipped ? y : parent.bounds.height - y - frame.height, width: frame.width,
            height: frame.height)
        tab.surface.setBoundsSize(frame)
        tab.view.frame = tab.surface.bounds
        tab.view.pageZoom = zoom * tab.tabZoom
    }

    private func close(_ id: String) {
        guard let tab = tabs.removeValue(forKey: id) else { return }
        if let window = tab.view.window, window.firstResponder === tab.view, let parent {
            window.makeFirstResponder(parent)
        }
        tab.watches = []
        tab.view.stopLoading()
        tab.surface.removeFromSuperview()
        if tabs.isEmpty, let keyMonitor {
            NSEvent.removeMonitor(keyMonitor)
            self.keyMonitor = nil
        }
    }

    /// Poly's page loads again (a reload, or its web content process ended): every browser view goes with it, and the
    /// page opens its tabs again (`public/browser.js`, `restore`).
    func reset() {
        for id in Array(tabs.keys) { close(id) }
    }

    /// Opens a web address, or a file of this Mac, in the person's default browser: the app macOS gives `https`, which
    /// is not always the app it gives an `.html` file (that may be an editor).
    private func external(_ input: [String: Any]) async throws -> Any {
        if input["file"] != nil {
            let (file, _) = try local(input["file"], root: nil)
            guard let browser = NSWorkspace.shared.urlForApplication(toOpen: URL(string: "https://example.com")!) else {
                throw failure("macOS names no default browser.")
            }
            _ = try await NSWorkspace.shared.open([file], withApplicationAt: browser, configuration: .init())
        } else {
            NSWorkspace.shared.open(try web(input["url"]))
        }
        return [:]
    }

    // MARK: The keys of a browser, while a browser view holds the focus.

    /// ⌘R, ⌘. , ⌘[ and ⌘] act on the page in the view that holds the focus, before the menu bar's own items (Back and
    /// Forward there go through the chats); ⌘L, ⌘F, ⌘T and ⌘W go to the page's tab (its address, its find, a new tab
    /// beside it, its close), with the focus given back to Poly's page; ⌃=, ⌃+, ⌃- and ⌃0 zoom the focused browser tab
    /// alone without moving focus. A local monitor sees the key before any view or menu does, and only while a browser
    /// view is the window's first responder.
    private func watchKeys() {
        guard keyMonitor == nil else { return }
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
                .subtracting([.numericPad, .function])
            guard let key = event.charactersIgnoringModifiers?.lowercased() else { return event }
            let number = event.windowNumber
            let took = MainActor.assumeIsolated { self?.key(key, modifiers: flags, window: number) ?? false }
            return took ? nil : event
        }
    }

    /// Whether the key went to the browser view that holds the window's focus.
    private func key(_ key: String, modifiers: NSEvent.ModifierFlags, window number: Int) -> Bool {
        guard let window = NSApp.window(withWindowNumber: number),
            let view = window.firstResponder as? BrowserPageView, let tab = tabs[view.tab], tab.view === view
        else { return false }
        if modifiers == .command {
            switch key {
            case "r": view.reload()
            case ".": view.stopLoading()
            case "[": view.goBack()
            case "]": view.goForward()
            case "l", "f", "t", "w":
                if let parent { window.makeFirstResponder(parent) }
                emit?(["kind": "key", "id": view.tab, "key": key])
            default: return false
            }
            return true
        }
        if modifiers == .control || modifiers == [.control, .shift] {
            switch key {
            case "=", "+":
                emit?(["kind": "key", "id": view.tab, "key": "zoom-in"])
                return true
            case "-" where modifiers == .control:
                emit?(["kind": "key", "id": view.tab, "key": "zoom-out"])
                return true
            case "0" where modifiers == .control:
                emit?(["kind": "key", "id": view.tab, "key": "zoom-reset"])
                return true
            default: return false
            }
        }
        return false
    }

    // MARK: What the page is told.

    /// Many changes at once (a load's start: its address, its title, its progress) go to the page as one.
    private func queue(_ id: String) {
        guard let tab = tabs[id], !tab.queued else { return }
        tab.queued = true
        Task { @MainActor [weak self, weak tab] in
            guard let self, let tab else { return }
            tab.queued = false
            self.changed(tab)
        }
    }

    private func changed(_ tab: Tab) {
        guard tabs[tab.view.tab] === tab else { return }
        let view = tab.view
        var event: [String: Any] = [
            "kind": "state", "id": view.tab, "url": view.url?.absoluteString ?? "", "title": view.title ?? "",
            "loading": view.isLoading, "progress": view.estimatedProgress, "back": view.canGoBack,
            "forward": view.canGoForward,
        ]
        if let url = view.url, let root = root(of: url, in: tab) { event["root"] = root.path }
        if let error = tab.error { event["error"] = error }
        emit?(event)
    }

    private func tab(of view: WKWebView) -> Tab? {
        guard let view = view as? BrowserPageView, let tab = tabs[view.tab], tab.view === view else { return nil }
        return tab
    }

    /// A load that failed: its code and words, for the page to say in the tab. A load stopped or replaced (cancelled),
    /// or turned into a download, is no failure.
    private func failed(_ view: WKWebView, _ error: Error, url: URL? = nil) {
        guard let tab = tab(of: view) else { return }
        let error = error as NSError
        if error.domain == NSURLErrorDomain, error.code == NSURLErrorCancelled { return }
        if error.domain == "WebKitErrorDomain", [102, 204].contains(error.code) { return }
        let failing = url ?? (error.userInfo[NSURLErrorFailingURLErrorKey] as? URL) ?? view.url
        tab.error = [
            "domain": error.domain, "code": error.code, "text": error.localizedDescription,
            "url": failing?.absoluteString ?? "",
        ]
        changed(tab)
    }

    // MARK: Navigation.

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let tab = tab(of: webView), let url = action.request.url else { return .cancel }
        switch url.scheme?.lowercased() ?? "" {
        case "http", "https":
            return action.shouldPerformDownload ? .download : .allow
        case "about", "blob", "data":
            return .allow
        case "file":
            if root(of: url, in: tab) != nil { return .allow }
            if action.targetFrame?.isMainFrame != false {
                tab.error = [
                    "domain": "PolyBrowser", "code": 2, "url": url.absoluteString,
                    "text": "This page may open files only inside the folder it was opened from.",
                ]
                changed(tab)
            }
            return .cancel
        case Bridge.scheme:
            return .cancel
        default:
            // Another app's link (`mailto:`, an editor's): only from a click of the person's, and only once they allow
            // it, in Safari's words ("Do you want to allow this page to open “App”?"); one of the page's dialogs (`ask`).
            guard action.navigationType == .linkActivated, let app = NSWorkspace.shared.urlForApplication(toOpen: url)
            else { return .cancel }
            let name = FileManager.default.displayName(atPath: app.path(percentEncoded: false))
            let title = "Do you want to allow this page to open “\((name as NSString).deletingPathExtension)”?"
            if await ask(webView, title: title, text: "", buttons: ["Allow", "Cancel"]) {
                NSWorkspace.shared.open(url)
            }
            return .cancel
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async
        -> WKNavigationResponsePolicy
    {
        response.canShowMIMEType ? .allow : .download
    }
    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }
    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        guard let tab = tab(of: webView) else { return }
        tab.error = nil
        changed(tab)
    }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let tab = tab(of: webView) else { return }
        var event: [String: Any] = ["kind": "visited", "id": tab.view.tab, "url": webView.url?.absoluteString ?? ""]
        if let url = webView.url, let root = root(of: url, in: tab) { event["root"] = root.path }
        emit?(event)
        changed(tab)
    }
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        failed(webView, error)
    }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        failed(webView, error)
    }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guard let tab = tab(of: webView) else { return }
        tab.error = [
            "domain": "PolyBrowser", "code": 3, "crashed": true, "url": webView.url?.absoluteString ?? "",
            "text": "Its web content process ended.",
        ]
        changed(tab)
    }

    /// A link or a script that asks for a new window: a new browser tab beside this one, as a browser opens one.
    func webView(
        _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
        for action: WKNavigationAction, windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        guard let tab = tab(of: webView), let url = action.request.url else { return nil }
        if url.isFileURL {
            if let root = root(of: url, in: tab) {
                emit?(["kind": "open", "from": tab.view.tab, "file": url.path, "root": root.path])
            }
        } else if (try? web(url.absoluteString)) != nil {
            emit?(["kind": "open", "from": tab.view.tab, "url": url.absoluteString])
        }
        return nil
    }

    // MARK: A website's own dialogs, its file input, its downloads, its camera and microphone.

    func webView(
        _ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo
    ) async {
        _ = await ask(webView, title: nil, text: message, buttons: ["OK"])
    }
    func webView(
        _ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo
    ) async -> Bool {
        await ask(webView, title: nil, text: message, buttons: ["OK", "Cancel"])
    }
    /// The tab's counts and stops of dialogs and downloads, begun again when it goes to another site.
    private func site(_ tab: Tab, _ view: WKWebView) {
        let site = view.url?.host ?? ""
        guard tab.site != site else { return }
        tab.site = site
        tab.dialogs = 0
        tab.downloads = 0
        tab.quietDialogs = false
        tab.quietDownloads = false
    }
    /// A site's dialog, a sheet on Poly's one window. From the second a site raises in this tab, it offers to stop them,
    /// as Chrome does ("Prevent this page from creating additional dialogs"); once stopped, the site's later dialogs end
    /// at once (an alert as read, a confirm or another app's link as Cancel) until the tab goes to another site, so a
    /// page raising them in a loop cannot hold the window, nor after a relaunch brings the tab back.
    private func ask(_ view: WKWebView, title: String?, text: String, buttons: [String]) async -> Bool {
        guard let window = view.window, let tab = tab(of: view) else { return false }
        site(tab, view)
        if tab.quietDialogs { return false }
        tab.dialogs += 1
        let alert = NSAlert()
        alert.messageText = title ?? view.url?.host ?? view.url?.lastPathComponent ?? "This page"
        alert.informativeText = text
        for name in buttons { alert.addButton(withTitle: name) }
        if tab.dialogs > 1 {
            alert.showsSuppressionButton = true
            alert.suppressionButton?.title = "Prevent this page from creating additional dialogs"
        }
        let answer = await alert.beginSheetModal(for: window)
        if alert.suppressionButton?.state == .on { tab.quietDialogs = true }
        return answer == .alertFirstButtonReturn
    }
    func webView(
        _ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo
    ) async -> [URL]? {
        guard let window = webView.window else { return nil }
        let panel = NSOpenPanel()
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = true
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        return await panel.beginSheetModal(for: window) == .OK ? panel.urls : nil
    }
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String) async
        -> URL?
    {
        guard let window = download.webView?.window ?? parent?.window else { return nil }
        // One save panel at a time for a tab, and from a site's second download in it an offer to stop its downloads,
        // as its dialogs are stopped (`ask`), so a page starting them in a loop cannot keep panels over the window.
        let tab = download.webView.flatMap { self.tab(of: $0) }
        var stop: NSButton?
        if let tab, let view = download.webView {
            site(tab, view)
            guard !tab.quietDownloads, !tab.saving else { return nil }
            tab.downloads += 1
            if tab.downloads > 1 {
                stop = NSButton(
                    checkboxWithTitle: "Prevent this page from starting more downloads", target: nil, action: nil)
            }
            tab.saving = true
        }
        defer {
            tab?.saving = false
            if stop?.state == .on { tab?.quietDownloads = true }
        }
        let panel = NSSavePanel()
        panel.accessoryView = stop
        panel.nameFieldStringValue = (suggestedFilename as NSString).lastPathComponent
        guard await panel.beginSheetModal(for: window) == .OK, let url = panel.url else { return nil }
        guard !FileManager.default.fileExists(atPath: url.path) else {
            tell(window, "Choose a new filename for the download; WebKit cannot overwrite an existing file.")
            return nil
        }
        return url
    }
    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        // One refused or cancelled above is no failure to tell.
        let error = error as NSError
        if error.domain == NSURLErrorDomain, error.code == NSURLErrorCancelled { return }
        guard let window = download.webView?.window ?? parent?.window else { return }
        tell(window, "The download failed: \(error.localizedDescription)")
    }
    private func tell(_ window: NSWindow, _ text: String) {
        let alert = NSAlert()
        alert.messageText = text
        alert.addButton(withTitle: "OK")
        alert.beginSheetModal(for: window)
    }
    /// The microphone, which this build may use (it has dictation's usage text): WebKit asks the person. The camera,
    /// which the app does not describe to macOS, is refused, as asking for it without that text would end the app.
    func webView(
        _ webView: WKWebView, decideMediaCapturePermissionsFor origin: WKSecurityOrigin,
        initiatedBy frame: WKFrameInfo, type: WKMediaCaptureType
    ) async -> WKPermissionDecision {
        type == .microphone && microphoneAvailable ? .prompt : .deny
    }
}
