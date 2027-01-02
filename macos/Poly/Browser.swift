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
//   something is drawn over its own stage, and shows a still picture of it there meanwhile, kept ready ahead of time
//   (`picture`), so a menu, a tooltip or ⌘K over the page shows over the page at once and nothing flashes blank;
// - a reload of Poly's page left the old views on screen over the new page; `reset` now takes them all out;
// - the views took ⌘R, ⌘[ and ⌘] whether they had the focus or not (`performKeyEquivalent` reaches every view); the
//   keys are now taken only while a browser view holds the focus (`keys`).
import AppKit
import ImageIO
import UniformTypeIdentifiers
import WebKit

/// A browser tab's own web view: the class the app's key handling knows a browser by (`Bridge.command`).
@MainActor
final class BrowserPageView: WKWebView {
    var tab = ""
    /// Poly's page gives it the keys (`focus`), if just before it shows.
    var given = false
    /// Its chat is the one in focus, of two side by side (`layout`).
    var inFocus = false
    var onFocus: (() -> Void)?
    var onPress: (() -> Void)?
    /// The person scrolled, clicked or typed in the page: the picture kept of it is an old one.
    var onInput: (() -> Void)?

    override func becomeFirstResponder() -> Bool {
        let accepted = super.becomeFirstResponder()
        if accepted { onFocus?() }
        return accepted
    }

    override func mouseDown(with event: NSEvent) {
        onPress?()
        super.mouseDown(with: event)
    }
    override func scrollWheel(with event: NSEvent) {
        super.scrollWheel(with: event)
        onInput?()
    }
    override func mouseUp(with event: NSEvent) {
        super.mouseUp(with: event)
        onInput?()
    }
    override func keyUp(with event: NSEvent) {
        super.keyUp(with: event)
        onInput?()
    }
    override func magnify(with event: NSEvent) {
        super.magnify(with: event)
        onInput?()
    }

    /// Resolves the enclosing `BrowserPageView` whether `responder` is the web view itself or an internal WebKit subview.
    static func from(_ responder: NSResponder?) -> BrowserPageView? {
        if let page = responder as? BrowserPageView { return page }
        var node = (responder as? NSView)?.superview
        while let current = node {
            if let page = current as? BrowserPageView { return page }
            node = current.superview
        }
        return nil
    }
}

/// Poly's window: a browser view out of sight, or beside the chat in focus, takes no keys but by a press. WebKit gives a
/// view the keys as its page's script focuses a field (`element.focus()`), hidden or not, so a page of another chat's
/// could take the typing in the message box.
final class PolyWindow: NSWindow {
    override func makeFirstResponder(_ responder: NSResponder?) -> Bool {
        if let page = BrowserPageView.from(responder), !page.given,
            page.isHiddenOrHasHiddenAncestor || !page.inFocus && NSApp.currentEvent?.type != .leftMouseDown
        {
            return false
        }
        return super.makeFirstResponder(responder)
    }
}

@MainActor
final class BrowserHost: NSObject, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    /// Scheme for isolated remote HTML file tabs (`poly-remote://<token>/<relative-path>`), served over the engine's
    /// SSH pipe with zero network ports or temp files.
    static let remoteScheme = "poly-remote"
    private static let largeFileMIME = "text/x-poly-large-file"

    /// The browser's one store: the window's host gives it the data folder's own (`WebView.make`,
    /// `WKWebsiteDataStore(forIdentifier:)`), so that sign-ins and storage stay across a quit, and a copy of the app on
    /// another data folder (`POLY_DATA`) never shares the user's default data. This one, with no data folder, the app
    /// never uses.
    var store = WKWebsiteDataStore.nonPersistent()
    var emit: (([String: Any]) -> Void)?
    weak var downloads: WebView.DownloadTracker?
    /// Read-only GET stream hooks wired to `Bridge` (`WebView.Coordinator`) for `poly-remote:` assets.
    var readStream: ((_ path: String, _ range: String?, _ receive: @escaping (Engine.Part) -> Void) -> Int?)?
    var cancelStream: ((Int) -> Void)?

    private struct RemoteScope: Equatable {
        let root: String
        let singleFile: Bool
        let scopeParam: String
        let scopeValue: String
        let folder: String?
        let connection: String?
        let hostName: String?
    }

    private final class RemoteTask {
        let tabID: String
        let task: any WKURLSchemeTask
        var streamID: Int?
        var stopped = false
        var bufferedStatus: Int?
        var bufferedHeaders: [String: String] = [:]
        var bufferedData = Data()
        init(tabID: String, task: any WKURLSchemeTask) {
            self.tabID = tabID
            self.task = task
        }
    }

    private final class Tab {
        let view: BrowserPageView
        let surface: NSView
        /// The folders this tab's file pages were opened with: a file page may go only inside one, also by Back and
        /// Forward after a web page between.
        var roots: [URL] = []
        /// Remote file scopes belonging exclusively to this tab, keyed by opaque lowercase UUID host tokens.
        var remoteScopes: [String: RemoteScope] = [:]
        /// Last loaded `poly-remote:` URL so reload recovers after a failed first load or terminated content process.
        var lastRemoteURL: URL?
        /// WebKit's navigation delegate preserves a scheme response's MIME type but drops its HTTP status and headers.
        var largeFileReply: (url: URL, text: String)?
        /// A fresh response replaces the item's warning on commit. Back/Forward may restore an item without a
        /// response. Only the text follows a history item, never a confirmation or permission to fetch its file.
        var pendingDocument: (url: URL, warning: String?)?
        let largeFiles = NSMapTable<WKBackForwardListItem, NSString>(
            keyOptions: [.weakMemory, .objectPointerPersonality], valueOptions: .strongMemory)
        @MainActor var largeFile: (url: URL, text: String)? {
            guard let item = view.backForwardList.currentItem, let text = largeFiles.object(forKey: item) else {
                return nil
            }
            return (item.url, text as String)
        }
        /// Only a request constructed here for a confirmed main-frame load can spend this one-use ticket.
        var openAnyway: (ticket: String, query: String)?
        var error: [String: Any]?
        var watches: [NSKeyValueObservation] = []
        var queued = false
        /// The person's last scroll, click or key in the page, and whether they are still at it (`input`).
        var lastInput = ContinuousClock.now
        var atInput = false
        /// The view held the keys when Poly's page covered it: they go back to it with the view.
        var heldKeys = false
        /// The site whose dialogs and downloads are counted below, and their counts and stops (`site`).
        var site: String?
        var dialogs = 0
        var downloads = 0
        var quietDialogs = false
        var quietDownloads = false
        var allowMultipleDownloads = false
        /// Per-tab document zoom multiplier (`0.5...3.0`, default `1.0`), composed with `parent.pageZoom`.
        var tabZoom: CGFloat = 1.0
        /// A save panel of this tab's is showing: a second download waits for none, but for those that waited together
        /// for the page to show (`onScreen`).
        var saving = false
        /// Its page is in front in the chat on screen, if under something of Poly's; and what waits for that (`onScreen`).
        var shown = false
        var waiting: [CheckedContinuation<Bool, Never>] = []
        /// Each looks again whether its turn is come, or, with `false`, is told it never will.
        func resume(_ goOn: Bool = true) {
            let told = waiting
            waiting = []
            for each in told { each.resume(returning: goOn) }
        }
        init(view: BrowserPageView, surface: NSView) {
            self.view = view
            self.surface = surface
        }
    }
    private var tabs: [String: Tab] = [:]
    private var remoteTasks: [ObjectIdentifier: RemoteTask] = [:]
    private weak var parent: WKWebView?
    private var keyMonitor: Any?

    @MainActor
    private final class RemoteSchemeHandler: NSObject, WKURLSchemeHandler {
        private weak var host: BrowserHost?
        private let tabID: String

        init(host: BrowserHost, tabID: String) {
            self.host = host
            self.tabID = tabID
        }

        func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
            guard let host, let tab = host.tabForRemote(id: tabID, view: webView) else {
                task.didFailWithError(URLError(.cancelled))
                return
            }
            host.startRemoteTask(task, in: tab)
        }

        func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {
            host?.stopRemoteTask(task)
        }
    }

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
        while path.count > 1, path.hasSuffix("/") { path.removeLast() }
        let candidate = URL(filePath: path, directoryHint: .notDirectory).standardizedFileURL.resolvingSymlinksInPath()
        var isFolder: ObjCBool = false
        guard FileManager.default.fileExists(atPath: candidate.path, isDirectory: &isFolder) else {
            throw failure("There is no file at \(path).")
        }
        guard !isFolder.boolValue else { throw failure("\(path) is a folder, not a file.") }
        // Guarantee a non-directory file URL so WebKit never resolves relative assets under `index.html/...`.
        let file = URL(filePath: candidate.path, directoryHint: .notDirectory)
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

    // MARK: Remote POSIX paths and `poly-remote:` URLs.

    private static let queryValueAllowed = CharacterSet(
        charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~")

    private static func encodeQueryValue(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: queryValueAllowed) ?? value
    }

    /// Normalizes an absolute POSIX path by collapsing `.` and `..` without touching the local filesystem.
    private static func normalizePosix(_ raw: String) -> String? {
        guard raw.hasPrefix("/"), !raw.contains("\0") else { return nil }
        var parts: [Substring] = []
        for segment in raw.split(separator: "/", omittingEmptySubsequences: true) {
            if segment == "." { continue }
            if segment == ".." {
                if !parts.isEmpty { parts.removeLast() }
                continue
            }
            parts.append(segment)
        }
        return "/" + parts.joined(separator: "/")
    }

    /// Parent directory of a normalized absolute POSIX path.
    private static func parentPosix(_ path: String) -> String {
        guard path != "/" else { return "/" }
        let cut = path.lastIndex(of: "/")
        guard let cut, cut != path.startIndex else { return "/" }
        return String(path[..<cut])
    }

    /// Whether normalized POSIX `item` lies strictly inside normalized POSIX `folder`.
    private static func posixHolds(folder: String, item: String) -> Bool {
        let prefix = folder.hasSuffix("/") ? folder : folder + "/"
        return item.hasPrefix(prefix) && item.count > prefix.count
    }

    private func parseRemote(_ remote: [String: Any]) throws -> (scope: RemoteScope, file: String) {
        guard let rawFile = remote["file"] as? String,
            let file = Self.normalizePosix(rawFile), file != "/"
        else { throw failure("Give the remote file's whole path.") }
        guard let scopeParam = remote["scopeParam"] as? String,
            scopeParam == "chatId" || scopeParam == "projectId",
            let scopeValue = remote["scopeValue"] as? String, !scopeValue.isEmpty
        else { throw failure("Remote file requires a chat or project scope.") }
        var root = Self.parentPosix(file)
        if let rawRoot = remote["root"] as? String, !rawRoot.isEmpty,
            let normalizedRoot = Self.normalizePosix(rawRoot)
        {
            if normalizedRoot == file {
                root = file
            } else if normalizedRoot != "/", Self.posixHolds(folder: normalizedRoot, item: file) {
                root = normalizedRoot
            }
        }
        if root == "/" { root = file }
        let singleFile = root == file
        let folder = (remote["folder"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let connection = (remote["connection"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let hostName = (remote["hostName"] as? String).flatMap { $0.isEmpty ? nil : $0 }
        let scope = RemoteScope(
            root: root, singleFile: singleFile, scopeParam: scopeParam, scopeValue: scopeValue, folder: folder,
            connection: connection, hostName: hostName)
        return (scope, file)
    }

    private func remoteURL(token: String, scope: RemoteScope, file: String) throws -> URL {
        let relative: String
        if scope.singleFile {
            guard file == scope.root else {
                throw failure("The remote file is outside its root folder.")
            }
            relative = String(file.split(separator: "/").last ?? "")
            guard !relative.isEmpty else { throw failure("The remote file is outside its root folder.") }
        } else {
            guard Self.posixHolds(folder: scope.root, item: file) else {
                throw failure("The remote file is outside its root folder.")
            }
            let prefix = scope.root.hasSuffix("/") ? scope.root : scope.root + "/"
            relative = String(file.dropFirst(prefix.count))
        }
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/?#")
        let encodedPath =
            "/"
            + relative.split(separator: "/", omittingEmptySubsequences: false)
            .map { String($0).addingPercentEncoding(withAllowedCharacters: allowed) ?? String($0) }
            .joined(separator: "/")
        var components = URLComponents()
        components.scheme = Self.remoteScheme
        components.host = token
        components.percentEncodedPath = encodedPath
        guard let url = components.url else { throw failure("Could not build remote page URL.") }
        return url
    }

    /// Resolves a `poly-remote://<token>/<relative>` URL strictly inside that tab's `RemoteScope.root`, refusing
    /// unknown/cross-tab tokens, NUL bytes, empty paths, and `..` traversal escaping `root`.
    private static func resolveRemote(_ url: URL, in tab: Tab) -> (scope: RemoteScope, file: String)? {
        guard url.scheme?.lowercased() == remoteScheme,
            let token = url.host()?.lowercased(), !token.isEmpty,
            let scope = tab.remoteScopes[token]
        else { return nil }
        let rawPath = URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedPath ?? ""
        guard let decoded = rawPath.removingPercentEncoding, !decoded.contains("\0") else { return nil }
        var segments: [Substring] = []
        for segment in decoded.split(separator: "/", omittingEmptySubsequences: true) {
            if segment == "." { continue }
            if segment == ".." {
                if segments.isEmpty { return nil }
                segments.removeLast()
                continue
            }
            segments.append(segment)
        }
        guard !segments.isEmpty else { return nil }
        if scope.singleFile {
            guard segments.count == 1, let expected = scope.root.split(separator: "/").last, segments[0] == expected
            else { return nil }
            return (scope, scope.root)
        }
        let prefix = scope.root.hasSuffix("/") ? scope.root : scope.root + "/"
        let full = prefix + segments.joined(separator: "/")
        guard posixHolds(folder: scope.root, item: full) else { return nil }
        return (scope, full)
    }

    private static func remoteQuery(scope: RemoteScope, file: String) -> String {
        var items = ["\(scope.scopeParam)=\(encodeQueryValue(scope.scopeValue))"]
        if let folder = scope.folder { items.append("folder=\(encodeQueryValue(folder))") }
        if let connection = scope.connection { items.append("connection=\(encodeQueryValue(connection))") }
        items.append("path=\(encodeQueryValue(file))")
        items.append("root=\(encodeQueryValue(scope.root))")
        return items.joined(separator: "&")
    }

    /// The host token identifies the tab's scope. Query and fragment never name a different remote file.
    private static func sameRemoteFile(_ url: URL, _ other: URL) -> Bool {
        url.scheme == remoteScheme && other.scheme == remoteScheme && url.host() == other.host()
            && url.path(percentEncoded: true) == other.path(percentEncoded: true)
    }

    private static func remotePayload(for scope: RemoteScope, file: String) -> [String: Any] {
        var payload: [String: Any] = [
            "remoteFile": file,
            "remoteRoot": scope.root,
            "scopeParam": scope.scopeParam,
            "scopeValue": scope.scopeValue,
        ]
        if let folder = scope.folder { payload["folder"] = folder }
        if let connection = scope.connection { payload["connection"] = connection }
        if let hostName = scope.hostName { payload["hostName"] = hostName }
        return payload
    }

    private static func isHTMLPath(_ path: String) -> Bool {
        let lower = path.lowercased()
        return lower.hasSuffix(".html") || lower.hasSuffix(".htm")
    }

    private func canonicalRemoteURL(for url: URL, resolved: (scope: RemoteScope, file: String)) -> URL? {
        let rawPath = URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedPath ?? ""
        guard rawPath.hasSuffix("/"), Self.isHTMLPath(resolved.file),
            let token = url.host()?.lowercased(),
            let canonical = try? remoteURL(token: token, scope: resolved.scope, file: resolved.file)
        else { return nil }
        var comps = URLComponents(url: canonical, resolvingAgainstBaseURL: false)
        let orig = URLComponents(url: url, resolvingAgainstBaseURL: false)
        comps?.percentEncodedQuery = orig?.percentEncodedQuery
        comps?.percentEncodedFragment = orig?.percentEncodedFragment
        return comps?.url ?? canonical
    }

    /// Strips Poly's own app CSP and internal `X-Poly-*` metadata headers before handing bytes to an isolated
    /// `BrowserPageView`, so remote HTML pages behave identically to local `loadFileURL` pages.
    private static func responseHeaders(from raw: [String: String], contentTypeOverride: String? = nil)
        -> [String: String]
    {
        var out: [String: String] = [:]
        for (key, value) in raw {
            if key.caseInsensitiveCompare("Content-Security-Policy") == .orderedSame { continue }
            if key.lowercased().hasPrefix("x-poly-") { continue }
            if contentTypeOverride != nil, key.caseInsensitiveCompare("Content-Type") == .orderedSame { continue }
            out[key] = value
        }
        if let contentTypeOverride { out["Content-Type"] = contentTypeOverride }
        return out
    }

    private func tabForRemote(id: String, view: WKWebView) -> Tab? {
        guard let tab = tabs[id], tab.view === view else { return nil }
        return tab
    }

    private func refuseRemote(_ task: any WKURLSchemeTask, url: URL, status: Int, words: String) {
        let body = (try? JSONSerialization.data(withJSONObject: ["error": words])) ?? Data()
        guard
            let head = HTTPURLResponse(
                url: url, statusCode: status, httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store"])
        else {
            task.didFailWithError(URLError(.badServerResponse))
            return
        }
        task.didReceive(head)
        task.didReceive(body)
        task.didFinish()
    }

    private func startRemoteTask(_ task: any WKURLSchemeTask, in tab: Tab) {
        guard let url = task.request.url else {
            task.didFailWithError(URLError(.badURL))
            return
        }
        let method = task.request.httpMethod ?? "GET"
        guard method == "GET" else {
            refuseRemote(task, url: url, status: 403, words: "Only GET requests are allowed.")
            return
        }
        guard let resolved = Self.resolveRemote(url, in: tab) else {
            refuseRemote(
                task, url: url, status: 403,
                words: "This page may open files only inside the folder it was opened from.")
            return
        }
        guard let readStream else {
            task.didFailWithError(URLError(.networkConnectionLost))
            return
        }
        let key = ObjectIdentifier(task as AnyObject)
        let active = RemoteTask(tabID: tab.view.tab, task: task)
        remoteTasks[key] = active
        var query = Self.remoteQuery(scope: resolved.scope, file: resolved.file)
        if let approved = tab.openAnyway, approved.query == query,
            task.request.value(forHTTPHeaderField: "X-Poly-Open-Anyway") == approved.ticket
        {
            tab.openAnyway = nil
            query += "&anyway=1"
        }
        let range = task.request.value(forHTTPHeaderField: "Range")
        let streamID = readStream("/api/files/asset?\(query)", range) { [weak self] part in
            guard let self, let active = self.remoteTasks[key], !active.stopped else { return }
            switch part {
            case .head(let status, let headers):
                if status == 413 {
                    active.bufferedStatus = status
                    active.bufferedHeaders = headers
                    active.bufferedData = Data()
                    return
                }
                guard
                    let head = HTTPURLResponse(
                        url: url, statusCode: status, httpVersion: "HTTP/1.1",
                        headerFields: Self.responseHeaders(from: headers))
                else {
                    self.dropRemoteTask(key)
                    active.task.didFailWithError(URLError(.badServerResponse))
                    return
                }
                guard !active.stopped else { return }
                active.task.didReceive(head)
            case .piece(let data):
                if active.bufferedStatus != nil {
                    if active.bufferedData.count < 65_536 {
                        active.bufferedData.append(data.prefix(65_536 - active.bufferedData.count))
                    }
                    return
                }
                guard !active.stopped else { return }
                active.task.didReceive(data)
            case .end(let failure):
                if let status = active.bufferedStatus {
                    active.bufferedStatus = nil
                    active.streamID = nil
                    if failure != nil {
                        self.remoteTasks.removeValue(forKey: key)
                        guard !active.stopped else { return }
                        active.task.didFailWithError(URLError(.networkConnectionLost))
                        return
                    }
                    var cleanHeaders = Self.responseHeaders(from: active.bufferedHeaders)
                    if let tab = self.tabs[active.tabID],
                        let main = active.task.request.mainDocumentURL, Self.sameRemoteFile(url, main)
                    {
                        // Keep the message in this tab. Only a matching main-frame response can present it.
                        let body = try? JSONSerialization.jsonObject(with: active.bufferedData) as? [String: Any]
                        tab.largeFileReply = (url, body?["error"] as? String ?? "The file is very large.")
                        cleanHeaders = Self.responseHeaders(
                            from: active.bufferedHeaders, contentTypeOverride: Self.largeFileMIME)
                        cleanHeaders["Cache-Control"] = "no-store"
                    }
                    guard
                        let head = HTTPURLResponse(
                            url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: cleanHeaders)
                    else {
                        self.remoteTasks.removeValue(forKey: key)
                        guard !active.stopped else { return }
                        active.task.didFailWithError(URLError(.badServerResponse))
                        return
                    }
                    guard !active.stopped else {
                        self.remoteTasks.removeValue(forKey: key)
                        return
                    }
                    active.task.didReceive(head)
                    guard !active.stopped else {
                        self.remoteTasks.removeValue(forKey: key)
                        return
                    }
                    if !active.bufferedData.isEmpty {
                        active.task.didReceive(active.bufferedData)
                        guard !active.stopped else {
                            self.remoteTasks.removeValue(forKey: key)
                            return
                        }
                    }
                    self.remoteTasks.removeValue(forKey: key)
                    active.task.didFinish()
                    return
                }
                self.remoteTasks.removeValue(forKey: key)
                guard !active.stopped else { return }
                if failure == nil {
                    active.task.didFinish()
                } else {
                    active.task.didFailWithError(URLError(.networkConnectionLost))
                }
            }
        }
        guard let streamID else {
            if let active = remoteTasks.removeValue(forKey: key), !active.stopped {
                active.task.didFailWithError(URLError(.networkConnectionLost))
            }
            return
        }
        remoteTasks[key]?.streamID = streamID
    }

    private func dropRemoteTask(_ key: ObjectIdentifier) {
        guard let active = remoteTasks.removeValue(forKey: key) else { return }
        active.stopped = true
        if let streamID = active.streamID { cancelStream?(streamID) }
    }

    private func stopRemoteTask(_ task: any WKURLSchemeTask) {
        dropRemoteTask(ObjectIdentifier(task as AnyObject))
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
            if input["url"] != nil || input["file"] != nil || input["remote"] != nil { try load(tab, input) }
            return [:]
        }
        guard let tab = tabs[id] else { throw failure("The browser tab is closed.") }
        let view = tab.view
        switch action {
        case "navigate": try load(tab, input)
        case "back": view.goBack()
        case "forward": view.goForward()
        case "openAnyway":
            // This message comes only from Poly's own page. Keep the exact URL (including query and anchor)
            // in WebKit. The engine receives only the scoped file, never flags supplied through a page URL.
            guard let ticket = input["ticket"] as? String, ticket == tab.error?["ticket"] as? String,
                let url = tab.lastRemoteURL, url == tab.largeFile?.url, let resolved = Self.resolveRemote(url, in: tab)
            else { throw failure("The browser tab has changed. Reload the file and try again.") }
            tab.openAnyway = (ticket, Self.remoteQuery(scope: resolved.scope, file: resolved.file))
            var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
            request.setValue(ticket, forHTTPHeaderField: "X-Poly-Open-Anyway")
            tab.error = nil
            view.load(request)
        case "reload":
            // After its web content process ended, a file page is loaded again with its folder, which that process held.
            if tab.error?["crashed"] as? Bool == true, let url = view.url, let root = root(of: url, in: tab) {
                tab.error = nil
                view.loadFileURL(url, allowingReadAccessTo: root)
            } else if tab.error?["crashed"] as? Bool == true,
                let url = (view.url?.scheme?.lowercased() == Self.remoteScheme ? view.url : nil) ?? tab.lastRemoteURL,
                Self.resolveRemote(url, in: tab) != nil
            {
                tab.error = nil
                view.load(URLRequest(url: url))
            } else if view.url == nil, let url = tab.lastRemoteURL, Self.resolveRemote(url, in: tab) != nil {
                tab.error = nil
                view.load(URLRequest(url: url))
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
        case "stop": stop(tab)
        case "focus":
            view.given = true
            view.window?.makeFirstResponder(view)
            view.given = false
        case "focusParent":
            if let window = view.window, BrowserPageView.from(window.firstResponder) === view {
                window.makeFirstResponder(parent)
            }
        case "zoom":
            let percent = min(300, max(50, (input["percent"] as? NSNumber)?.doubleValue ?? 100))
            tab.tabZoom = CGFloat(percent) / 100
            view.pageZoom = parent.pageZoom * tab.tabZoom
            if percent == 100 { view.magnification = 1.0 }
        case "layout": try layout(tab, input, parent: parent)
        case "picture":
            // A still picture of the page, which Poly's page keeps ready under the view and shows in its place while
            // something is drawn over it.
            let image = try await view.takeSnapshot(configuration: nil)
            guard let picture = image.cgImage(forProposedRect: nil, context: nil, hints: nil),
                let text = await Self.jpeg(picture)
            else { throw failure("No picture of the page.") }
            return ["image": text]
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

    /// A picture as a JPEG's `data:` address, made off the main thread, which the page's scrolling and Poly's own need.
    @concurrent private static func jpeg(_ image: CGImage) async -> String? {
        let data = NSMutableData()
        guard let file = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else {
            return nil
        }
        CGImageDestinationAddImage(file, image, [kCGImageDestinationLossyCompressionQuality: 0.82] as CFDictionary)
        guard CGImageDestinationFinalize(file) else { return nil }
        return "data:image/jpeg;base64,\(data.base64EncodedString())"
    }

    private func make(_ id: String, in parent: WKWebView) -> Tab {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = store
        // Isolated read-only handler for remote HTML files in this tab alone; never exposes `poly:` or message handlers.
        config.setURLSchemeHandler(RemoteSchemeHandler(host: self, tabID: id), forURLScheme: Self.remoteScheme)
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
        view.allowsMagnification = true
        view.navigationDelegate = self
        view.uiDelegate = self
        view.onFocus = { [weak self] in
            self?.emit?(["kind": "focus", "id": id])
        }
        view.onPress = { [weak self] in
            self?.emit?(["kind": "press", "id": id])
        }
        view.onInput = { [weak self] in self?.input(id) }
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

    /// The page is told as input in a tab begins and once it has paused for 250 ms, not at each event: the picture is
    /// old from the first, and a new one, which costs the site's page a frame, waits for the second.
    private func input(_ id: String) {
        guard let tab = tabs[id] else { return }
        tab.lastInput = .now
        guard !tab.atInput else { return }
        tab.atInput = true
        emit?(["kind": "input", "id": id, "on": true])
        Task { @MainActor [weak self, weak tab] in
            while let tab, tab.lastInput.duration(to: .now) < .milliseconds(250) {
                try? await Task.sleep(for: .milliseconds(50))
            }
            tab?.atInput = false
            self?.emit?(["kind": "input", "id": id, "on": false])
        }
    }

    private func load(_ tab: Tab, _ input: [String: Any]) throws {
        tab.error = nil
        if input["remote"] != nil {
            guard let remote = input["remote"] as? [String: Any] else {
                throw failure("Invalid remote file request.")
            }
            let (scope, file) = try parseRemote(remote)
            let token = tab.remoteScopes.first(where: { $0.value == scope })?.key ?? UUID().uuidString.lowercased()
            tab.remoteScopes[token] = scope
            let url = try remoteURL(token: token, scope: scope, file: file)
            tab.lastRemoteURL = url
            tab.view.load(URLRequest(url: url))
        } else if input["file"] != nil {
            tab.lastRemoteURL = nil
            let (file, root) = try local(input["file"], root: input["root"])
            if !tab.roots.contains(root) { tab.roots.append(root) }
            tab.view.loadFileURL(file, allowingReadAccessTo: root)
        } else {
            tab.lastRemoteURL = nil
            tab.view.load(URLRequest(url: try web(input["url"])))
        }
        changed(tab)
    }

    /// The view over the tab's stage: the page gives the stage's place in its own units, which the window's zoom
    /// scales (`Bridge.zoom`), and the page inside is drawn at `parent.pageZoom * tab.tabZoom`. Hidden under something of
    /// Poly's (`covered`), it gives the keys to Poly's page, and has them again as it shows, unless the person
    /// went on in that page meanwhile (`keep`).
    private func layout(_ tab: Tab, _ input: [String: Any], parent: WKWebView) throws {
        let window = tab.view.window
        let held = BrowserPageView.from(window?.firstResponder) === tab.view
        let covered = input["covered"] as? Bool == true
        tab.view.inFocus = input["inFocus"] as? Bool == true
        tab.surface.isHidden = input["visible"] as? Bool != true
        tab.shown = covered || !tab.surface.isHidden
        if tab.shown { tab.resume() }
        guard !tab.surface.isHidden else {
            tab.heldKeys = covered && (held || tab.heldKeys)
            if held { window?.makeFirstResponder(parent) }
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
        let parentHasFocus =
            BrowserPageView.from(window?.firstResponder) == nil
            && (window?.firstResponder as? NSView)?.isDescendant(of: parent) == true
        if tab.heldKeys, input["keep"] as? Bool != true, parentHasFocus {
            tab.view.given = true
            window?.makeFirstResponder(tab.view)
            tab.view.given = false
        }
        tab.heldKeys = false
    }

    private func close(_ id: String) {
        guard let tab = tabs.removeValue(forKey: id) else { return }
        let keys = remoteTasks.filter { $0.value.tabID == id }.map(\.key)
        for key in keys { dropRemoteTask(key) }
        tab.remoteScopes.removeAll()
        tab.lastRemoteURL = nil
        if let window = tab.view.window, BrowserPageView.from(window.firstResponder) === tab.view, let parent {
            window.makeFirstResponder(parent)
        }
        tab.watches = []
        tab.resume()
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
    /// beside it, its close), with the focus given back to Poly's page; ⌘+ (⌘=), ⌘- and ⌘0, as on any tab in focus
    /// (`tab.zoom-*`), and ⌃=, ⌃+, ⌃- and ⌃0 zoom the focused browser tab alone without moving focus, each known by the
    /// character typed (`charactersIgnoringModifiers`, which keeps ⇧'s), not the key's place. A local monitor sees the key
    /// before any view or menu does, and only while a browser view is the window's first responder.
    private func watchKeys() {
        guard keyMonitor == nil else { return }
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            let flags = event.modifierFlags.intersection(.deviceIndependentFlagsMask)
                .subtracting([.numericPad, .function])
            guard let chars = event.charactersIgnoringModifiers?.lowercased() else { return event }
            // The key of 0 on every layout (the US 0 or the keypad's), unshifted: ⌘0 where 0 is typed with ⇧ (French),
            // as the page's own zoom keys take it (`core.js` `zoomStep`).
            let zero = (event.keyCode == 29 || event.keyCode == 82) && !flags.contains(.shift)
            let key = zero && !["=", "+", "-"].contains(chars) ? "0" : chars
            let number = event.windowNumber
            let took = MainActor.assumeIsolated { self?.key(key, modifiers: flags, window: number) ?? false }
            return took ? nil : event
        }
    }

    /// Whether the key went to the browser view that holds the window's focus.
    private func key(_ key: String, modifiers: NSEvent.ModifierFlags, window number: Int) -> Bool {
        guard let window = NSApp.window(withWindowNumber: number),
            let view = BrowserPageView.from(window.firstResponder), let tab = tabs[view.tab], tab.view === view
        else { return false }
        if modifiers == [.command, .shift], key == "v" {
            let isFilePage = view.url?.isFileURL == true || view.url?.scheme?.lowercased() == Self.remoteScheme
            guard isFilePage else { return false }
            if let parent { window.makeFirstResponder(parent) }
            emit?(["kind": "key", "id": view.tab, "key": "toggle-preview"])
            return true
        }
        if modifiers == [.command, .shift], key == "t" {
            if let parent { window.makeFirstResponder(parent) }
            emit?(["kind": "key", "id": view.tab, "key": "reopen"])
            return true
        }
        if modifiers == [.command, .shift], key == "g" {
            emit?(["kind": "key", "id": view.tab, "key": "find-prev"])
            return true
        }
        if modifiers == [.command, .shift], key == "=" || key == "+" {
            emit?(["kind": "key", "id": view.tab, "key": "zoom-in"])
            return true
        }
        if modifiers == .command {
            switch key {
            case "r": view.reload()
            case ".": stop(tab)
            case "[": view.goBack()
            case "]": view.goForward()
            case "g": emit?(["kind": "key", "id": view.tab, "key": "find-next"])
            case "=", "+": emit?(["kind": "key", "id": view.tab, "key": "zoom-in"])
            case "-": emit?(["kind": "key", "id": view.tab, "key": "zoom-out"])
            case "0": emit?(["kind": "key", "id": view.tab, "key": "zoom-reset"])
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

    private func stop(_ tab: Tab) {
        tab.view.stopLoading()
        // A Stop before WebKit starts the transfer can leave isLoading set without another callback.
        tab.openAnyway = nil
        changed(tab, stopped: true)
    }

    private func changed(_ tab: Tab, stopped: Bool = false) {
        guard tabs[tab.view.tab] === tab else { return }
        let view = tab.view
        // A Stop before commit leaves the previous document in place. Never restore a warning from a
        // cancellation callback, which may belong to a superseded navigation.
        if stopped || !view.isLoading, tab.error == nil, let warning = tab.largeFile,
            let resolved = Self.resolveRemote(warning.url, in: tab)
        {
            tab.openAnyway = nil
            tab.lastRemoteURL = warning.url
            tab.error = [
                "domain": "PolyBrowser", "code": 413, "url": resolved.file, "ticket": UUID().uuidString,
                "text": warning.text,
            ]
        }
        let confirming = tab.error?["ticket"] != nil
        let address = confirming ? tab.lastRemoteURL : view.url
        var event: [String: Any] = [
            "kind": "state", "id": view.tab, "title": view.title ?? "",
            "loading": !confirming && view.isLoading, "progress": view.estimatedProgress, "back": view.canGoBack,
            "forward": view.canGoForward,
        ]
        if let url = address, url.scheme?.lowercased() == Self.remoteScheme {
            event["url"] = ""
            if let resolved = Self.resolveRemote(url, in: tab) {
                event.merge(Self.remotePayload(for: resolved.scope, file: resolved.file)) { _, new in new }
            }
        } else {
            event["url"] = address?.absoluteString ?? ""
            if let url = address, let root = root(of: url, in: tab) { event["root"] = root.path }
        }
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
        let displayURL: String
        if let failing, failing.scheme?.lowercased() == Self.remoteScheme {
            tab.lastRemoteURL = failing
            displayURL = Self.resolveRemote(failing, in: tab)?.file ?? ""
        } else {
            displayURL = failing?.absoluteString ?? ""
        }
        tab.error = [
            "domain": error.domain, "code": error.code, "text": error.localizedDescription,
            "url": displayURL,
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
            if let folder = root(of: url, in: tab) {
                if url.hasDirectoryPath, Self.isHTMLPath(url.path), action.targetFrame?.isMainFrame != false {
                    var isDir: ObjCBool = false
                    if FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir), !isDir.boolValue {
                        let canonical = URL(filePath: url.path, directoryHint: .notDirectory)
                        var comps = URLComponents(url: canonical, resolvingAgainstBaseURL: false)
                        let orig = URLComponents(url: url, resolvingAgainstBaseURL: false)
                        comps?.percentEncodedQuery = orig?.percentEncodedQuery
                        comps?.percentEncodedFragment = orig?.percentEncodedFragment
                        tab.view.loadFileURL(comps?.url ?? canonical, allowingReadAccessTo: folder)
                        return .cancel
                    }
                }
                return .allow
            }
            if action.targetFrame?.isMainFrame != false {
                tab.error = [
                    "domain": "PolyBrowser", "code": 2, "url": url.absoluteString,
                    "text": "This page may open files only inside the folder it was opened from.",
                ]
                changed(tab)
            }
            return .cancel
        case Self.remoteScheme:
            if let resolved = Self.resolveRemote(url, in: tab) {
                if action.targetFrame?.isMainFrame != false, !action.shouldPerformDownload,
                    let canonical = canonicalRemoteURL(for: url, resolved: resolved)
                {
                    tab.lastRemoteURL = canonical
                    tab.view.load(URLRequest(url: canonical))
                    return .cancel
                }
                return action.shouldPerformDownload ? .download : .allow
            }
            if action.targetFrame?.isMainFrame != false {
                let scope = url.host().flatMap { tab.remoteScopes[$0.lowercased()] }
                tab.error = [
                    "domain": "PolyBrowser", "code": 2, "url": scope?.root ?? "",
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
        if response.isForMainFrame, let tab = tab(of: webView), let url = response.response.url,
            Self.resolveRemote(url, in: tab) != nil
        {
            if response.response.mimeType == Self.largeFileMIME {
                let message = tab.largeFileReply.flatMap { Self.sameRemoteFile(url, $0.url) ? $0.text : nil }
                tab.pendingDocument = (url, message ?? "The file is very large.")
                return .allow
            }
            tab.pendingDocument = (url, nil)
        }
        return response.canShowMIMEType ? .allow : .download
    }
    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }
    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        guard let tab = tab(of: webView) else { return }
        tab.largeFileReply = nil
        tab.pendingDocument = nil
        tab.error = nil
        changed(tab)
    }
    private func committedDocument(_ tab: Tab) {
        if let document = tab.pendingDocument, let item = tab.view.backForwardList.currentItem,
            Self.sameRemoteFile(item.url, document.url)
        {
            if let text = document.warning {
                tab.largeFiles.setObject(text as NSString, forKey: item)
            } else {
                tab.largeFiles.removeObject(forKey: item)
            }
            tab.pendingDocument = nil
        }
        tab.view.isHidden = tab.largeFile != nil || tab.pendingDocument?.warning != nil
    }
    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        guard let tab = tab(of: webView) else { return }
        tab.openAnyway = nil
        if tab.error?["ticket"] != nil { tab.error = nil }
        committedDocument(tab)
        changed(tab)
    }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let tab = tab(of: webView) else { return }
        committedDocument(tab)
        var event: [String: Any] = ["kind": "visited", "id": tab.view.tab]
        if let url = webView.url, url.scheme?.lowercased() == Self.remoteScheme {
            event["url"] = ""
            if let resolved = Self.resolveRemote(url, in: tab) {
                event.merge(Self.remotePayload(for: resolved.scope, file: resolved.file)) { _, new in new }
            }
        } else {
            event["url"] = webView.url?.absoluteString ?? ""
            if let url = webView.url, let root = root(of: url, in: tab) { event["root"] = root.path }
        }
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
        let displayURL: String
        if let url = webView.url, url.scheme?.lowercased() == Self.remoteScheme {
            tab.lastRemoteURL = url
            displayURL = Self.resolveRemote(url, in: tab)?.file ?? ""
        } else {
            displayURL = webView.url?.absoluteString ?? ""
        }
        tab.error = [
            "domain": "PolyBrowser", "code": 3, "crashed": true, "url": displayURL,
            "text": "Its web content process ended.",
        ]
        // What the page asked while out of sight ended with it, and is not asked over the page loaded again.
        tab.resume(false)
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
        } else if let resolved = Self.resolveRemote(url, in: tab) {
            var event: [String: Any] = ["kind": "open", "from": tab.view.tab]
            event.merge(Self.remotePayload(for: resolved.scope, file: resolved.file)) { _, new in new }
            emit?(event)
        } else if (try? web(url.absoluteString)) != nil {
            emit?(["kind": "open", "from": tab.view.tab, "url": url.absoluteString])
        }
        return nil
    }

    // MARK: A website's own dialogs, its file input, its downloads, its camera and microphone.

    /// Waits until the page is on screen: one whose chat was left, or behind another tab, puts nothing over what the
    /// person is at; it asks when they are back, as Orca's pages do (`browser-page-prompts.tsx`,
    /// `canShowBrowserPagePrompt`). False once its tab is closed or the page's process has ended. `inTurn`: and until no
    /// save panel of the tab's is showing.
    private func onScreen(_ view: WKWebView, inTurn: Bool = false) async -> Bool {
        while let tab = tab(of: view) {
            if tab.shown, !inTurn || !tab.saving { return true }
            guard await withCheckedContinuation({ tab.waiting.append($0) }) else { return false }
        }
        return false
    }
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
        tab.allowMultipleDownloads = false
    }
    /// A site's dialog, a sheet on Poly's one window. From the second a site raises in this tab, it offers to stop them,
    /// as Chrome does ("Prevent this page from creating additional dialogs"); once stopped, the site's later dialogs end
    /// at once (an alert as read, a confirm or another app's link as Cancel) until the tab goes to another site, so a
    /// page raising them in a loop cannot hold the window, nor after a relaunch brings the tab back.
    private func ask(_ view: WKWebView, title: String?, text: String, buttons: [String]) async -> Bool {
        guard await onScreen(view), let window = view.window, let tab = tab(of: view) else { return false }
        site(tab, view)
        if tab.quietDialogs { return false }
        tab.dialogs += 1
        let alert = NSAlert()
        let fallbackTitle: String
        if let url = view.url, let resolved = Self.resolveRemote(url, in: tab) {
            fallbackTitle = (resolved.file as NSString).lastPathComponent
        } else {
            fallbackTitle = view.url?.host ?? view.url?.lastPathComponent ?? "This page"
        }
        alert.messageText = title ?? fallbackTitle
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
        guard await onScreen(webView), let window = webView.window else { return nil }
        let panel = NSOpenPanel()
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = true
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        return await panel.beginSheetModal(for: window) == .OK ? panel.urls : nil
    }
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String) async
        -> URL?
    {
        // Downloads that waited out of sight all come at once as the page shows: they take turns.
        if let view = download.webView, let tab = self.tab(of: view), !tab.shown,
            await !onScreen(view, inTurn: true)
        {
            return nil
        }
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
            tab?.resume()
        }
        if DownloadPreferences.saveToDefault, let folder = DownloadPreferences.preparedFolderURL() {
            if let tab, tab.downloads > 1, !tab.allowMultipleDownloads, let view = download.webView {
                let host = view.url?.host ?? view.url?.lastPathComponent ?? "This page"
                let alert = NSAlert()
                alert.messageText = "Allow multiple downloads from “\(host)”?"
                alert.informativeText = "This page is trying to download another file."
                alert.addButton(withTitle: "Allow")
                alert.addButton(withTitle: "Block")
                if await alert.beginSheetModal(for: window) != .alertFirstButtonReturn {
                    tab.quietDownloads = true
                    return nil
                }
                tab.allowMultipleDownloads = true
            }
            let url = DownloadPreferences.uniqueDestination(in: folder, filename: suggestedFilename)
            downloads?.track(download, filename: url.lastPathComponent, destination: url)
            return url
        }
        let panel = NSSavePanel()
        panel.canCreateDirectories = true
        if let dir = DownloadPreferences.panelDirectoryURL() { panel.directoryURL = dir }
        panel.accessoryView = stop
        panel.nameFieldStringValue = DownloadPreferences.sanitizedFilename(suggestedFilename)
        guard let url = await WebView.Coordinator.destination(panel, for: window) else { return nil }
        downloads?.track(download, filename: url.lastPathComponent, destination: url)
        return url
    }
    func downloadDidFinish(_ download: WKDownload) {
        downloads?.finish(download)
    }
    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        downloads?.fail(download, error: error)
        // One refused or cancelled above is no failure to tell.
        let error = error as NSError
        if error.domain == NSURLErrorDomain, error.code == NSURLErrorCancelled { return }
        guard let window = download.webView?.window ?? parent?.window else { return }
        WebView.Coordinator.tell(window, "The download failed: \(error.localizedDescription)")
    }
    /// The microphone: WebKit asks the person. The camera is refused.
    func webView(
        _ webView: WKWebView, decideMediaCapturePermissionsFor origin: WKSecurityOrigin,
        initiatedBy frame: WKFrameInfo, type: WKMediaCaptureType
    ) async -> WKPermissionDecision {
        guard type == .microphone, await onScreen(webView) else { return .deny }
        return .prompt
    }
}
