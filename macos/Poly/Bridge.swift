import AppKit
// The page's way to the engine. The window's page is Poly's own GUI (`public/`), unchanged: it asks for its files and
// its data at its own address and listens on `/api/events`, as it does in a browser. Here that address is
// `poly://app/`, a scheme that only this app's web view has, and this handler answers each request from the engine
// over its pipe (`Engine.swift`). Nothing listens on a port, so nothing outside the app can reach the engine.
// A page served at `poly://app/` is a secure context: POST requests arrive with their body and headers, HTTP errors
// reach the page with status and message, and `EventSource` receives server-sent events as they are sent.
// The app reaches the page through `window.polyCommand(id, arg)`, which runs the command the page's own shortcut runs
// and answers whether one took it. The menu bar sends its items this way; a notification click sends `chat.open`, and a
// folder dropped on the Dock icon sends `project.add` with its path.
import Foundation
import WebKit
import os

@MainActor
final class Bridge: NSObject, WKURLSchemeHandler {
    static let scheme = "poly"
    static let home = URL(string: "poly://app/")!
    /// The page's origin, as its requests would name it.
    static let origin = "poly://app"

    /// Whether a message comes from Poly's own page: the main frame, at Poly's origin. A sandboxed frame inside the page
    /// (such as an HTML preview whose scripts run) reaches the same message handlers, with its own non-main frame and an
    /// empty origin.
    static func isPage(_ frame: WKFrameInfo) -> Bool {
        frame.isMainFrame && frame.securityOrigin.protocol == scheme && frame.securityOrigin.host == home.host()
    }
    /// A command the page did not run goes to the system's log, as the app's own diagnostics.
    private static let log = Logger(subsystem: "dev.poly.Poly", category: "page")
    /// The zoom is kept between launches under this name.
    private static let zoomKey = "zoom"
    /// Minimum and maximum page zoom, in percent.
    private static let zooms = 25...500

    private let engine: Engine
    /// What the page waits on: its requests, and the event streams it holds open. A task is used only while it is
    /// here, since WebKit raises an exception for a call on a task it has stopped or that has finished.
    private var open: [Int: (task: any WKURLSchemeTask, stream: Bool)] = [:]
    /// The engine's id of each request whose answer is still coming, by its key in `open` (`Engine.stream`).
    private var asked: [Int: Int] = [:]
    private var lastKey = 0
    /// The window's web view while the window is open, and whether its page has loaded: a command goes only to a page
    /// that has.
    private(set) weak var view: WKWebView?
    private var loaded = false
    /// Commands that wait for a page to load, since the window may have been closed or Poly may be starting: a
    /// notification's chat, a folder given to the Dock icon.
    private var pending: [(id: String, arg: String?, answered: ((Bool?) -> Void)?)] = []
    /// The paths of files this launch handed the page, from the system's panel or a drop: the only ones the page may
    /// have a thumbnail of.
    var handed: Set<String> = []
    /// The keys the page gives the menu bar's items of its commands, which the menu bar shows and answers.
    let menuKeys = MenuKeys()
    /// The page's zoom, in percent: the whole window's, which a reopened window also keeps.
    private var zoomPercent = Bridge.zooms.clamped(UserDefaults.standard.object(forKey: Bridge.zoomKey) as? Int ?? 100)

    init(engine: Engine) {
        self.engine = engine
        super.init()
        engine.follow(followerID) { [weak self] event in self?.tell(event) }
    }

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        let request = task.request
        let method = request.httpMethod ?? "GET"
        // A body that WebKit hands over only as a stream is not read here: the page's own are JSON text, which
        // arrives whole (2 MB tried), and a body left out would reach the engine as a request without one.
        guard engine.state == .ready, let url = request.url, url.host() == "app",
            request.httpBody != nil || request.httpBodyStream == nil
        else {
            task.didFailWithError(URLError(.networkConnectionLost))
            return
        }
        // Only Poly's own page may reach the engine. A request with an origin other than the page's is refused (a
        // sandboxed iframe's origin is "null"; same-origin requests from the page carry none), and any non-GET request
        // without the page's header (`X-Poly: 1`, `public/core.js` `call`) is refused as well, matching `server/main.ts`.
        // Subframe navigation to a `poly:` URL is cancelled earlier in `WebView.swift`.
        if let origin = request.value(forHTTPHeaderField: "Origin"), origin != Self.origin {
            refuse(task, url, "Only Poly's own page may reach the engine.")
            return
        }
        if method != "GET", request.value(forHTTPHeaderField: "X-Poly") != "1" {
            refuse(task, url, "Missing local application header.")
            return
        }
        lastKey += 1
        let key = lastKey
        if method == "GET", url.path() == "/api/events" {
            // What `server/main.ts` sends when a stream opens; the events follow in `tell`.
            let headers = ["Content-Type": "text/event-stream", "Cache-Control": "no-store"]
            guard let head = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers)
            else {
                task.didFailWithError(URLError(.badServerResponse))
                return
            }
            task.didReceive(head)
            task.didReceive(Data("event: ready\ndata: {}\n\n".utf8))
            open[key] = (task, true)
            return
        }
        open[key] = (task, false)
        // The path and the query as the page wrote them, still encoded: the engine's host decodes them, as for HTTP.
        let path = String(url.absoluteString.dropFirst(Self.home.absoluteString.count - 1))
        let body = request.httpBody.map { String(decoding: $0, as: UTF8.self) }
        // Stream the answer to WebKit part by part (head, body chunks, end) so a large file is never held as one string
        // here or in the engine (`server/stdio.ts`). Forward the page's `Range` header for media players.
        let asked = engine.stream(
            method: method, path: path, body: body, range: request.value(forHTTPHeaderField: "Range")
        ) { [weak self] part in
            // Gone from `open`: the page stopped waiting.
            guard let self, let task = self.open[key]?.task else { return }
            switch part {
            case .head(let status, let headers):
                guard
                    let head = HTTPURLResponse(
                        url: url, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)
                else {
                    self.drop(key)
                    task.didFailWithError(URLError(.badServerResponse))
                    return
                }
                task.didReceive(head)
            case .piece(let data):
                task.didReceive(data)
            case .end(let failure):
                self.open[key] = nil
                self.asked[key] = nil
                if failure == nil { task.didFinish() } else { task.didFailWithError(URLError(.networkConnectionLost)) }
            }
        }
        guard let asked else {
            open[key] = nil
            task.didFailWithError(URLError(.networkConnectionLost))
            return
        }
        self.asked[key] = asked
    }

    /// A request the page no longer waits for: out of `open`, and the rest of its answer dropped as it comes.
    private func drop(_ key: Int) {
        open[key] = nil
        if let id = asked.removeValue(forKey: key) { engine.cancel(id) }
    }

    /// Read-only GET stream hook for `BrowserHost`'s isolated `poly-remote:` scheme handler, keeping `engine` private
    /// to `Bridge` and guaranteeing no non-GET or body-carrying request passes through.
    func readStream(path: String, range: String? = nil, _ receive: @escaping (Engine.Part) -> Void) -> Int? {
        engine.stream(method: "GET", path: path, body: nil, range: range, receive)
    }

    /// Cancels an active `readStream` request when its browser tab or scheme task stops waiting.
    func cancelStream(_ id: Int) {
        engine.cancel(id)
    }

    /// A refusal as the backup answers one: 403, with its words.
    private func refuse(_ task: any WKURLSchemeTask, _ url: URL, _ words: String) {
        let body = (try? JSONSerialization.data(withJSONObject: ["error": words])) ?? Data()
        guard
            let head = HTTPURLResponse(
                url: url, statusCode: 403, httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store"])
        else {
            task.didFailWithError(URLError(.badServerResponse))
            return
        }
        task.didReceive(head)
        task.didReceive(body)
        task.didFinish()
    }

    /// The page no longer waits: it closed the stream, gave up the request, or went away with its window.
    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {
        for key in open.filter({ $0.value.task === task }).map(\.key) { drop(key) }
    }

    /// An event goes to every open stream as `server/main.ts` writes it. With `nil` the engine has gone: nothing more
    /// will come, so every request and stream ends here.
    private func tell(_ event: (name: String, data: String)?) {
        guard let event else {
            for entry in open.values { entry.task.didFailWithError(URLError(.networkConnectionLost)) }
            open = [:]
            return
        }
        let text = Data("event: \(event.name)\ndata: \(event.data)\n\n".utf8)
        for entry in open.values where entry.stream { entry.task.didReceive(text) }
    }

    // MARK: The app's way to the page

    /// The address the window's page loads: Poly's page.
    var address = Bridge.home
    private let followerID = UUID()

    /// The web view of a window that opened.
    func attach(_ view: WKWebView) {
        self.view = view
        loaded = false
        view.pageZoom = CGFloat(zoomPercent) / 100
    }

    /// The web view left the window: the engine stopped and the window shows why.
    func detach(_ view: WKWebView) {
        guard view === self.view else { return }
        self.view = nil
        loaded = false
    }

    /// What a browser tab says (`Browser.swift`): the page's `browser.event` command, its argument the event as JSON.
    func browserEvent(_ event: [String: Any], answered: ((Bool?) -> Void)? = nil) {
        guard let bytes = try? JSONSerialization.data(withJSONObject: event),
            let text = String(data: bytes, encoding: .utf8)
        else {
            answered?(nil)
            return
        }
        command("browser.event", text, answered: answered)
    }

    /// The page started loading, or has loaded and run its scripts.
    func page(_ view: WKWebView, loaded: Bool) {
        guard view === self.view else { return }
        self.loaded = loaded
        guard loaded else { return }
        let waiting = pending
        pending = []
        for item in waiting { command(item.id, item.arg, answered: item.answered) }
    }

    /// Runs one of the page's commands (`window.polyCommand`), as its key there would, and gives its answer: whether a
    /// command took it, or `nil` with no page loaded or when the page did not answer. With no page loaded it does
    /// nothing else, as a key pressed then would do nothing.
    func command(_ id: String, _ arg: String? = nil, answered: ((Bool?) -> Void)? = nil) {
        guard let view, loaded else {
            answered?(nil)
            return
        }
        // The tab's and the document's zoom commands while a browser tab's view holds focus zoom that exact browser tab
        // directly without stealing focus from the web page.
        if let window = view.window, let browserView = BrowserPageView.from(window.firstResponder) {
            let zoomKey: String? =
                switch id {
                case "tab.zoom-in", "doc.zoom-in": "zoom-in"
                case "tab.zoom-out", "doc.zoom-out": "zoom-out"
                case "tab.zoom-reset", "doc.zoom-reset": "zoom-reset"
                default: nil
                }
            if let zoomKey {
                browserEvent(["kind": "key", "id": browserView.tab, "key": zoomKey], answered: answered)
                return
            }
            // A command of the app's own (a menu item, the Dock's, or a foreground notification action) acts in Poly's
            // page, so the page takes the keys back from a browser tab's view that held them: what the command opens to
            // type in (⌘K, a dialog, an approval card) gets the typing. Background Deny stays non-focus-stealing.
            var isBackgroundDeny = false
            if id == "mac.notificationAction", let data = arg?.data(using: .utf8),
                let payload = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
            {
                isBackgroundDeny = payload["action"] as? String == "deny"
            }
            if !isBackgroundDeny
                && !["browser.event", "mac.download", "mac.update", "mac.whatsNew", "mac.zoom"].contains(id)
            {
                window.makeFirstResponder(view)
            }
        }
        var arguments: [String: Any] = ["id": id]
        if let arg { arguments["arg"] = arg }
        view.callAsyncJavaScript(
            arg == nil ? "return window.polyCommand(id)" : "return window.polyCommand(id, arg)", arguments: arguments,
            in: nil, in: .page
        ) { result in
            switch result {
            case .success(let took):
                answered?(took as? Bool)
            case .failure(let error):
                let why = error.localizedDescription
                Self.log.error("The page did not run \(id, privacy: .public): \(why, privacy: .public)")
                answered?(nil)
            }
        }
    }

    /// Restores keyboard focus to Poly's page web view (for example, when a foreground notification click or Allow
    /// action reclaims focus from a split `BrowserPageView`).
    func focusPage() {
        guard let view else { return }
        view.window?.makeFirstResponder(view)
    }

    /// A command that must reach the page however long it takes to load: now, or once it has.
    func send(_ id: String, _ arg: String, answered: ((Bool?) -> Void)? = nil) {
        if view != nil, loaded { command(id, arg, answered: answered) } else { pending.append((id, arg, answered)) }
    }

    /// How long Quit and the window's close wait for the page to save its files. A save posts the whole file, so a
    /// large one takes seconds and an ordinary one a moment; the wait ends as soon as the page answers. Past this the
    /// user is told Poly has not answered, and may stay.
    static let saveWait = Duration.seconds(30)

    /// A file the page could not save (`files.save-all`): its name, its whole path, and why, the engine's words where it
    /// refused; a chat's Files that failed whole gives only why.
    struct Unsaved {
        let name: String
        let path: String
        let why: String
    }

    /// Has the page save every file whose edits are not on disk, in every chat's Files (`files.save-all`), as VS Code
    /// saves before it shuts down, and gives those it could not save: none with no page loaded, since then none holds
    /// an edit, and `nil` when the page gave no answer within `saveWait`. Quit asks before the engine stops, and the
    /// window before it closes, since the page goes with it. The command answers a promise of
    /// `{ unsaved: [{ name, path, why }] }`, not `command`'s true or false. `force`: saved whatever Auto save says, when
    /// the user chooses Save at Quit or window close; without it, with Auto save off, the page saves nothing and
    /// answers every file with edits as not saved (`public/files.js`, `saveEverywhere`).
    func saveAll(force: Bool = false) async -> [Unsaved]? {
        guard view != nil, loaded else { return [] }
        return await answer("files.save-all", ["force": force], within: Self.saveWait) { value in
            ((value as? [String: Any])?["unsaved"] as? [Any])?.map { entry in
                let fields = entry as? [String: Any]
                return Unsaved(
                    name: fields?["name"] as? String ?? "", path: fields?["path"] as? String ?? "",
                    why: fields?["why"] as? String ?? "")
            }
        }
    }

    /// The files the page has yet to save (`files.unsaved`, answering `{ count, files: [{ name, path }], autoSave }`),
    /// for the question at Quit and the window's close (`UnsavedQuestion`) and "Saving N files…": none with no page
    /// loaded, since then none holds an edit, and `nil` when the page does not say within 2 s or says it unreadably.
    func unsaved() async -> UnsavedFiles? {
        guard view != nil, loaded else { return UnsavedFiles(count: 0, files: [], autoSave: false) }
        return await answer("files.unsaved", within: .seconds(2)) { value in
            guard let fields = value as? [String: Any], let count = fields["count"] as? Int,
                let autoSave = fields["autoSave"] as? Bool
            else { return nil }
            let files = (fields["files"] as? [Any] ?? []).map { entry in
                let file = entry as? [String: Any]
                return UnsavedFiles.File(name: file?["name"] as? String ?? "", path: file?["path"] as? String ?? "")
            }
            return UnsavedFiles(count: count, files: files, autoSave: autoSave)
        }
    }

    /// Runs one of the page's commands that answers a value (`window.polyCommand`, a command registered with
    /// `answers`, whose promise `callAsyncJavaScript` waits for) and reads the value with `read`: `nil` with no page
    /// loaded, when the script fails, or when the page gives no answer within `limit`.
    private func answer<Value: Sendable>(
        _ id: String, _ arg: [String: Any]? = nil, within limit: Duration, _ read: @escaping (Any) -> Value?
    ) async -> Value? {
        guard let view, loaded else { return nil }
        let once = Once<Value>()
        return await withCheckedContinuation { call in
            once.call = call
            view.callAsyncJavaScript(
                "return await window.polyCommand(id, arg)", arguments: ["id": id, "arg": arg ?? NSNull()], in: nil,
                in: .page
            ) { result in
                switch result {
                case .success(let value):
                    once.finish(read(value))
                case .failure(let error):
                    let why = error.localizedDescription
                    Self.log.error("The page did not answer \(id, privacy: .public): \(why, privacy: .public)")
                    once.finish(nil)
                }
            }
            Task {
                try? await Task.sleep(for: limit)
                once.finish(nil)
            }
        }
    }

    /// The page's answer to `answer`, taken once: its value, or none once the time has passed.
    @MainActor private final class Once<Value: Sendable> {
        var call: CheckedContinuation<Value?, Never>?

        func finish(_ value: Value?) {
            call?.resume(returning: value)
            call = nil
        }
    }

    /// Waits just long enough for WebKit's async `localStorage` SQLite flush to finish when a composer draft was
    /// written less than 600 ms ago; returns immediately when no page is loaded, idle, or the page does not answer.
    func settleDraftStorage() async {
        guard let view, loaded else { return }
        let script =
            "typeof window.__polyDraftWrittenAt === 'number' ? Math.max(0, performance.now() - window.__polyDraftWrittenAt) : null"
        let once = Once<Double>()
        let age: Double? = await withCheckedContinuation { call in
            once.call = call
            let timeout = Task {
                try? await Task.sleep(for: .milliseconds(300))
                once.finish(nil)
            }
            view.evaluateJavaScript(script) { value, _ in
                timeout.cancel()
                once.finish(value as? Double)
            }
        }
        guard let age, age.isFinite, age < 600 else { return }
        let waitMs = min(600, max(0, Int(ceil(600 - age))))
        if waitMs > 0 {
            try? await Task.sleep(for: .milliseconds(waitMs))
        }
    }

    /// Loads Poly's page again (`AppDelegate.reloadWindow`, once its files are settled), as a crashed page is
    /// (`WebView.swift` `webViewWebContentProcessDidTerminate`).
    func reload() { view?.reload() }

    /// One step of zoom in (1) or out (-1), 10 % each, or back to actual size (0), for the web view's own page zoom,
    /// kept between launches: View › Zoom Window In, Zoom Window Out and Actual Size Window (⌥⌘=, ⌥⌘-, ⌥⌘0), and ⌘+ (⌘=),
    /// ⌘- and ⌘0 where no tab takes them (`tab.zoom-*`, `workbench.js` `zoomWindow`). The page is told the level, which
    /// its status bar shows while it is not 100 % (`mac.zoom`, `status-bar.js` `drawWindowZoom`).
    func zoom(_ step: Int) {
        zoomPercent = step == 0 ? 100 : Self.zooms.clamped(zoomPercent + 10 * step.signum())
        UserDefaults.standard.set(zoomPercent, forKey: Self.zoomKey)
        view?.pageZoom = CGFloat(zoomPercent) / 100
        command("mac.zoom", String(zoomPercent))
    }

    /// The window's zoom, in percent (`macAction` `zoom`).
    var zoomLevel: Int { zoomPercent }
}

extension ClosedRange<Int> {
    fileprivate func clamped(_ value: Int) -> Int { Swift.min(Swift.max(value, lowerBound), upperBound) }
}
