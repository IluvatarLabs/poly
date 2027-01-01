// Poly as a Mac app: one window that shows Poly's own GUI (`public/`, the page `npm start` serves to a browser), with
// the engine running as this app's child and reached over a pipe (`Engine.swift`, `Bridge.swift`): no server, no port.
// Closing the window leaves the engine and its turns running; the Dock icon opens the window again. Quit ends the
// engine, and asks first while a chat or a terminal runs; it and the window's close have the page save its files first.
// The menu bar sends the page its commands, with the keys the page gives them; the app posts the notifications the page
// asks for, and opens the chat of the one clicked; a folder given to the Dock icon is added as a project.
import AppKit
import SwiftUI
import UserNotifications

@main
struct PolyApp: App {
    // The delegate owns the one `Engine` and the window: Quit needs them there, and SwiftUI has no hook for Quit.
    @NSApplicationDelegateAdaptor private var delegate: AppDelegate

    var body: some Scene {
        // No window scene: the window is AppKit's own (`MainWindow.swift`), made by the delegate at launch, so that the
        // title bar's band is the page's (a tab there drags, and only the page's empty top row moves the window). This
        // scene opens no window and nothing opens it (Settings… is the page's, `PolyCommands`): SwiftUI builds the menu
        // bar from a scene's commands and keeps them following `MenuKeys`.
        Settings { EmptyView() }
            .commands { PolyCommands(delegate: delegate) }
    }
}

/// The menu bar. An item of the page's only sends the page its command (`window.polyCommand`), which does what the
/// same key does there; the page hears the key first, and the menu acts when the page lets the key pass. Those items
/// show and answer the keys the page gives them (`MenuKeys`). The app keeps the window's zoom, full screen, Close's
/// window, Reload Window, Show Logs, About Poly and Quit for itself, and Close and Find keep their keys, which never
/// change. Hide, Hide Others, Show All, Quit, the rest of Edit and the Window menu are the system's.
private struct PolyCommands: Commands {
    let delegate: AppDelegate
    private var bridge: Bridge { delegate.commandBridge }

    var body: some Commands {
        CommandGroup(replacing: .appInfo) {
            Button("About Poly") { delegate.showAbout() }
            if delegate.updates.controller != nil { CheckForUpdatesItem(updates: delegate.updates) }
        }
        CommandGroup(replacing: .appSettings) { item("Settings…", "settings.open") }
        // In place of New Window: one window shows Poly.
        CommandGroup(replacing: .newItem) {
            item("New Chat", "chat.new")
            item("New General Chat", "chat.standalone")
            // Two or three agents on one prompt, side by side: its dialog starts their new chats, as New Chat starts one.
            item("Compare Agents…", "chat.compare")
            item("Open Folder…", "project.add")
            item("New Project…", "project.new-folder")
            item("Import Projects…", "project.import")
            Divider()
            item("New Terminal", "terminal.new")
            item("Split Terminal", "terminal.split")
            Divider()
            item("New Tab", "tab.new")
            item("Reopen Closed Tab", "tab.reopen")
        }
        // Close closes the panel's tab in front, or the window when the page has no tab to close.
        CommandGroup(replacing: .saveItem) {
            Divider()
            Button("Close") {
                bridge.command("tab.close") { took in
                    if took != true { delegate.closeWindow() }
                }
            }
            .keyboardShortcut("w")
            item("Close Other Tabs", "tab.close-others")
        }
        // Omit Page Setup and Print from the File menu.
        CommandGroup(replacing: .printItem) {}
        // The system's Find, Spelling, Substitutions, Transformations and Speech. Its Find, Find Next and Find
        // Previous run the page's own find through the responder chain to `AppDelegate.performFindPanelAction`,
        // since the web view answers no find action: one Find menu in Edit, not two.
        TextEditingCommands()
        // Before the system's Enter Full Screen (⌃⌘F), which this placement holds and the app keeps.
        CommandGroup(before: .sidebar) {
            item("Toggle Sidebar", "view.sidebar")
            item("Toggle Right Panel", "view.right")
            // The chat's terminals, wherever they stand.
            item("Toggle Terminals", "view.bottom")
            // Status bar visibility toggle; the page persists its state (`status-bar.js`).
            item("Toggle Status Bar", "view.status-bar")
            item("Terminal", "terminal.toggle")
            item("Activity", "view.activity")
            item("History", "view.history")
            item("Changes", "view.review")
            item("Files", "view.files")
            item("Checks", "view.checks")
            // The chat's opt-in Trace View, as its bar button and ⌥⌘T toggle it.
            item("Toggle Trace View", "chat.trace")
            Divider()
            item("Previous Tab", "tab.prev")
            item("Next Tab", "tab.next")
            Divider()
            // History navigation among visited chats.
            item("Back", "nav.back")
            item("Forward", "nav.forward")
            item("Previous Sidebar Item", "chat.prev")
            item("Next Sidebar Item", "chat.next")
            Divider()
            item("Command Menu", "palette.open")
            // Poly's page loaded again, its files settled first as Quit settles them (`reloadWindow`), where Orca's and
            // Codex's View menus keep Reload; the app's own, so that it reloads a page that has stopped answering.
            ReloadItem(delegate: delegate)
            Divider()
            // The tab in focus: a chat's text, a terminal's font, a document's or a browser tab's zoom (`workbench.js`);
            // with no tab to take it (Settings or a dialog open, no page), the whole window, as before tabs had a zoom.
            // Zoom In's ⌘+ answers + typed on any layout, and ⌘= by the ⌘+ AppKit sends when no item takes ⌘= (WebKit
            // `WebViewImpl::performKeyEquivalent`), as `main`'s Zoom In did.
            item("Zoom In", "tab.zoom-in") { bridge.zoom(1) }
            item("Zoom Out", "tab.zoom-out") { bridge.zoom(-1) }
            item("Actual Size", "tab.zoom-reset") { bridge.zoom(0) }
            Divider()
            // The whole window, the app's own, kept across launches (`Bridge.zoom`).
            Button("Zoom Window In") { bridge.zoom(1) }.keyboardShortcut("=", modifiers: [.command, .option])
            Button("Zoom Window Out") { bridge.zoom(-1) }.keyboardShortcut("-", modifiers: [.command, .option])
            Button("Actual Size Window") { bridge.zoom(0) }.keyboardShortcut("0", modifiers: [.command, .option])
            Divider()
            item("Zoom Document In", "doc.zoom-in")
            item("Zoom Document Out", "doc.zoom-out")
            item("Reset Document Zoom", "doc.zoom-reset")
            Divider()
        }
        CommandGroup(replacing: .help) {
            item("Keyboard Shortcuts", "shortcuts.open")
            Button("Show Logs") { NSWorkspace.shared.activateFileViewerSelecting([Engine.logFile]) }
            Button("Copy Diagnostics") { delegate.copyDiagnostics() }
            Button("Report a Problem…") { delegate.reportProblem() }
        }
    }

    private func item(_ title: String, _ command: String, otherwise: (@MainActor () -> Void)? = nil) -> PageItem {
        PageItem(title: title, command: command, delegate: delegate, otherwise: otherwise)
    }
}

/// One item of the menu bar whose command the page runs: it sends the command, and shows and answers the key the page
/// gives it. A view, so that the item follows `MenuKeys` as it changes. `otherwise`: what the item does where the page
/// does not take the command (it answers false, or no page answers).
private struct PageItem: View {
    let title: String
    let command: String
    let delegate: AppDelegate
    var otherwise: (@MainActor () -> Void)?
    private var bridge: Bridge { delegate.commandBridge }

    var body: some View {
        Button(title) {
            guard let otherwise else {
                bridge.command(command)
                return
            }
            bridge.command(command) { took in
                if took != true { otherwise() }
            }
        }
        .keyboardShortcut(bridge.menuKeys[command])
        .disabled(bridge.menuKeys.off.contains(command))
    }
}

/// View › Reload Window: runs the app's own reload (so it still reloads a page that has stopped answering), while
/// reading `MenuKeys` inside `View.body` so shortcut changes in Settings › Shortcuts take effect live.
private struct ReloadItem: View {
    let delegate: AppDelegate
    private var bridge: Bridge { delegate.commandBridge }

    var body: some View {
        Button("Reload Window") { delegate.reloadWindow() }.keyboardShortcut(bridge.menuKeys["window.reload"])
    }
}

/// The keys of the menu items whose commands the page runs. The page sends the key of each command when it loads and
/// whenever the user changes a shortcut (`menuKeys`); until then each item uses its default key from the table. It
/// acts on the menu bar only.
@MainActor @Observable
final class MenuKeys {
    /// Each item's command, with its key to begin with, or none.
    private static let table: [String: KeyboardShortcut?] = [
        "settings.open": KeyboardShortcut(","),
        "chat.new": KeyboardShortcut("n"),
        "chat.standalone": KeyboardShortcut("o", modifiers: [.command, .option]),
        "chat.compare": KeyboardShortcut("c", modifiers: [.command, .option]),
        "project.add": KeyboardShortcut("o"),
        "project.new-folder": nil,
        "project.import": nil,
        "terminal.new": KeyboardShortcut("`", modifiers: [.control, .shift]),
        "terminal.split": nil,
        "tab.new": KeyboardShortcut("t"),
        "tab.reopen": KeyboardShortcut("t", modifiers: [.command, .shift]),
        "tab.close-others": KeyboardShortcut("w", modifiers: [.command, .option]),
        "view.sidebar": KeyboardShortcut("b"),
        "view.right": KeyboardShortcut("b", modifiers: [.command, .option]),
        "view.bottom": KeyboardShortcut("j"),
        "view.status-bar": nil,
        "terminal.toggle": KeyboardShortcut("`", modifiers: .control),
        "view.activity": KeyboardShortcut("u", modifiers: [.command, .option]),
        "view.history": nil,
        "view.review": KeyboardShortcut("g", modifiers: [.control, .shift]),
        "view.files": KeyboardShortcut("e", modifiers: [.command, .shift]),
        "view.checks": nil,
        "chat.trace": KeyboardShortcut("t", modifiers: [.command, .option]),
        "tab.prev": KeyboardShortcut("[", modifiers: [.command, .shift]),
        "tab.next": KeyboardShortcut("]", modifiers: [.command, .shift]),
        "nav.back": KeyboardShortcut("["),
        "nav.forward": KeyboardShortcut("]"),
        "chat.prev": KeyboardShortcut("[", modifiers: [.command, .option]),
        "chat.next": KeyboardShortcut("]", modifiers: [.command, .option]),
        "palette.open": KeyboardShortcut("k"),
        "shortcuts.open": KeyboardShortcut("/"),
        "tab.zoom-in": KeyboardShortcut("+"),
        "tab.zoom-out": KeyboardShortcut("-"),
        "tab.zoom-reset": KeyboardShortcut("0"),
        "doc.zoom-in": KeyboardShortcut("=", modifiers: .control),
        "doc.zoom-out": KeyboardShortcut("-", modifiers: .control),
        "doc.zoom-reset": KeyboardShortcut("0", modifiers: .control),
        "window.reload": nil,
    ]
    private var keys = MenuKeys.table
    /// Suspended while the Settings shortcut recorder is open so AppKit menu equivalents never steal keys being bound.
    private var capturing = false
    /// The commands whose items are disabled, as the page last said (`off`); none until it says.
    private(set) var off: Set<String> = []

    /// The key the item of `command` shows and answers, or none.
    subscript(command: String) -> KeyboardShortcut? { capturing ? nil : (keys[command] ?? nil) }

    /// Takes the page's `{ keys: { [command id]: { key, modifiers } | null }, off }` or `{ capturing: Bool }`: each
    /// command it names that has an item here gets that key, or none for null, and each it does not name its key of the
    /// table. A command with no item in this build's menu bar is passed over, and a key the menu bar cannot show leaves
    /// its item with none, so that one entry never keeps every other item at its old key, which the page lets pass and
    /// the item would run. Answers which keys it could not show, or nil.
    func take(_ message: Any) -> String? {
        guard let body = message as? [String: Any] else { return "No keys were given." }
        if let rec = body["capturing"] as? Bool {
            capturing = rec
            Self.redrawMenuBar()
            if body["keys"] == nil { return nil }
        } else if body["keys"] != nil {
            capturing = false
        }
        guard let given = body["keys"] as? [String: Any] else { return "No keys were given." }
        var taken = Self.table
        var unshown: [String] = []
        for (command, value) in given where Self.table.keys.contains(command) {
            guard let fields = value as? [String: Any], let key = (fields["key"] as? String).flatMap(Self.key),
                let modifiers = (fields["modifiers"] as? [String]).flatMap(Self.modifiers)
            else {
                taken.updateValue(nil, forKey: command)
                if !(value is NSNull) { unshown.append(command) }
                continue
            }
            taken[command] = KeyboardShortcut(key, modifiers: modifiers)
        }
        keys = taken
        off = Set((message as? [String: Any])?["off"] as? [String] ?? [])
        Self.redrawMenuBar()
        guard !unshown.isEmpty else { return nil }
        return "The menu bar cannot show the keys of \(unshown.sorted().joined(separator: ", "))."
    }

    /// SwiftUI draws an item of the menu bar again only when its menu is about to open (`menuNeedsUpdate`): until then
    /// the item keeps its old key, and that old key, which the page no longer takes and so lets pass, runs the item,
    /// while the new one does not. Each menu is refreshed, as AppKit refreshes it before it opens, once SwiftUI has
    /// applied the change (on the next turn of the main queue: asked in the same turn, an already-drawn item keeps its
    /// old key).
    private static func redrawMenuBar() {
        DispatchQueue.main.async {
            for item in NSApp.mainMenu?.items ?? [] {
                guard let menu = item.submenu else { continue }
                menu.delegate?.menuNeedsUpdate?(menu)
            }
        }
    }

    /// A key by the page's name for it: a lowercase letter, a digit, one of `` ` [ ] ; ' , . / \ - = + ``, or a named key
    /// (`+`: Zoom In's own, `keys.js` `menuKey`).
    private static func key(_ name: String) -> KeyEquivalent? {
        switch name {
        case "return": return .return
        case "tab": return .tab
        case "space": return .space
        case "escape": return .escape
        case "delete": return .delete
        case "up": return .upArrow
        case "down": return .downArrow
        case "left": return .leftArrow
        case "right": return .rightArrow
        default: break
        }
        if name.count == 1, let character = name.first,
            ("a"..."z").contains(character) || ("0"..."9").contains(character) || "`[];',./\\-=+".contains(character)
        {
            return KeyEquivalent(character)
        }
        // F1 to F12, by the characters AppKit gives them for a menu item's key (`NSF1FunctionKey` on).
        if let number = (1...12).first(where: { name == "f\($0)" }),
            let scalar = Unicode.Scalar(UInt32(NSF1FunctionKey + number - 1))
        {
            return KeyEquivalent(Character(scalar))
        }
        return nil
    }

    private static func modifiers(_ names: [String]) -> SwiftUI.EventModifiers? {
        var modifiers: SwiftUI.EventModifiers = []
        for name in names {
            switch name {
            case "command": modifiers.insert(.command)
            case "shift": modifiers.insert(.shift)
            case "option": modifiers.insert(.option)
            case "control": modifiers.insert(.control)
            default: return nil
            }
        }
        return modifiers
    }
}

/// Starts the engine once at launch, and ends it before the app goes.
@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate, NSMenuItemValidation {
    static weak var current: AppDelegate?
    private let closePolicy = ClosePolicy()
    var closingByShortcut = false
    var menuBar: MenuBar?
    var globalKeys: GlobalKeys?
    var searchKeyError: String?
    var notificationClaims: [String: String] = [:]

    var isWindowVisible: Bool { window?.isVisible == true }

    func closeWindow() {
        closingByShortcut = true
        defer { closingByShortcut = false }
        NSApp.keyWindow?.performClose(nil)
    }

    /// The page a menu command or a global key goes to: the one window's.
    var commandBridge: Bridge { bridge }

    /// Notification category and action identifiers for actionable approval banners.
    nonisolated static let approvalCategory = "poly.approval"
    nonisolated static let approvalAllowAction = "poly.approval.allow"
    nonisolated static let approvalDenyAction = "poly.approval.deny"
    /// Last app version seen by this user on this Mac, used to show a quiet "What's new" notice once after an update.
    private static let lastSeenVersionKey = "lastSeenAppVersion"
    /// Whether the window was in full screen when Poly quit.
    private static let fullScreenKey = "fullScreen"

    let engine = Engine()
    /// Sparkle's updater, in a release build only (`FinalMac/Updates.swift`).
    let updates = Updates()
    private(set) lazy var bridge = Bridge(engine: engine)
    /// The one window, made at launch, or sooner when a folder or link given to the app at launch asks for it
    /// (`windowMade`): when closed, it is kept with its page and restored when reopened.
    private var main: MainWindow?
    private var window: NSWindow? { main?.window }

    func applicationWillFinishLaunching(_ notification: Notification) {
        Self.current = self
        Self.raiseFileDescriptorLimit()
        updates.onChange = { [weak self] in self?.notifyPendingUpdate() }
        // One window: the system's window tabs would open a second from their "+" button.
        NSWindow.allowsAutomaticWindowTabbing = false
        // What is typed in the page is kept as typed: smart quotes, smart dashes and spelling correction are off, since
        // a curled quote, a dash for two hyphens or a corrected word breaks a command or code. The system's text
        // replacements, the entries the user wrote in System Settings, are left to the system, matching Chromium's
        // Cocoa view (`isAutomaticTextReplacementEnabled`). WebKit reads each from these keys of the app's defaults,
        // and the system's setting only where the key is absent, once, before its first page. Registered, so written
        // nowhere; before the web view is made. Spelling is still marked where the page asks (`spellcheck`).
        // Show in menu bar defaults on for fresh installs; an explicit off choice stays off.
        UserDefaults.standard.register(defaults: [
            "menuBar": true,
            "WebAutomaticQuoteSubstitutionEnabled": false,
            "WebAutomaticDashSubstitutionEnabled": false,
            "WebAutomaticSpellingCorrectionEnabled": false,
        ])
        updateMenuBar()
        updateDockIcon()
        // ⌥K from anywhere, held only when the user turned it on (Settings › General, `setSearchKey`); why it could not
        // be held now is shown beside its choice, which stays on for the next launch to try again.
        if UserDefaults.standard.bool(forKey: "searchKey") { setSearchKey(true) }
        // Before launch ends, so that a click on a notification that opened Poly reaches it as well.
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        let allowAction = UNNotificationAction(
            identifier: Self.approvalAllowAction, title: "Allow", options: [.foreground])
        let denyAction = UNNotificationAction(
            identifier: Self.approvalDenyAction, title: "Deny", options: [.destructive])
        let approvalCategory = UNNotificationCategory(
            identifier: Self.approvalCategory, actions: [allowAction, denyAction], intentIdentifiers: [], options: [])
        center.setNotificationCategories([approvalCategory])
    }

    /// Raises `RLIMIT_NOFILE` from macOS's 256-fd GUI default toward 4096 before starting the engine and its agents;
    /// halves down if `setrlimit` rejects a cap above `kern.maxfilesperproc`.
    private static func raiseFileDescriptorLimit() {
        var limit = rlimit()
        guard getrlimit(RLIMIT_NOFILE, &limit) == 0 else {
            let reason = String(cString: strerror(errno))
            try? FileHandle.standardError.write(
                contentsOf: Data("poly: getrlimit(RLIMIT_NOFILE) failed: \(reason)\n".utf8))
            return
        }
        var target = min(limit.rlim_max, rlim_t(4096))
        while target > limit.rlim_cur {
            var next = rlimit(rlim_cur: target, rlim_max: limit.rlim_max)
            if setrlimit(RLIMIT_NOFILE, &next) == 0 { return }
            target /= 2
        }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        // The window first, showing "Starting Poly…" while the engine starts; shown as the scene showed it, without
        // bringing Poly to the front (`open -g` keeps it behind).
        let window = windowMade().window
        window.makeKeyAndOrderFront(nil)
        // Restore full screen if Poly quit in it, on the next turn of the main loop once it is on screen.
        if UserDefaults.standard.bool(forKey: Self.fullScreenKey), !window.styleMask.contains(.fullScreen) {
            Task { window.toggleFullScreen(nil) }
        }
        queueWhatsNewIfUpdated()
        Task { await engine.start() }
    }

    /// Compares the running version with the last seen version in `UserDefaults`; never fires on first install.
    private func queueWhatsNewIfUpdated() {
        guard let current = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
            !current.isEmpty
        else { return }
        let defaults = UserDefaults.standard
        let previous = defaults.string(forKey: Self.lastSeenVersionKey)
        defaults.set(current, forKey: Self.lastSeenVersionKey)
        guard let previous, !previous.isEmpty, previous != current else { return }
        let payload: [String: Any] = [
            "version": current,
            "previousVersion": previous,
            "url": "https://github.com/IluvatarLabs/poly/releases/tag/v\(current)",
        ]
        guard let bytes = try? JSONSerialization.data(withJSONObject: payload),
            let text = String(data: bytes, encoding: .utf8)
        else { return }
        bridge.send("mac.whatsNew", text)
    }

    /// The window, made once: its close asked through `ClosePolicy` (`NativeSettings.swift`).
    private func windowMade() -> MainWindow {
        if let main { return main }
        let made = MainWindow(engine: engine, bridge: bridge)
        main = made
        made.window.delegate = closePolicy
        return made
    }

    /// Closing the window leaves Poly and its engine running.
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    /// The Dock icon clicked, or Poly opened again while it runs, with its window closed or in the Dock: the window
    /// comes back where it was, with its page. The Dock brings Poly to the front itself; `open -g` leaves it behind.
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        guard !flag else { return true }
        present()
        return false
    }

    /// Folders given to the Dock icon, or opened with Poly: each is added as a project by its path, and the first is
    /// opened. A folder already added is opened directly.
    func application(_ application: NSApplication, open urls: [URL]) {
        for url in urls where ["threads", "new", "settings"].contains(url.host ?? "") && url.scheme == "poly" {
            show()
            bridge.send("mac.deeplink", url.absoluteString)
        }
        let folders = urls.filter(\.hasDirectoryPath).map(\.path)
        guard let first = folders.first else { return }
        show()
        for folder in folders { bridge.send("project.add", folder) }
        if folders.count > 1 { bridge.send("project.add", first) }
    }

    /// Brings Poly reliably to the front without altering activation policy, so alerts or Sparkle dialogs shown
    /// from menu-bar-only (.accessory) mode appear above other apps without stranding the Dock icon visible.
    func activateApp() {
        NSApp.activate(ignoringOtherApps: true)
    }

    /// Poly comes to the front with its window, opening it again where it was closed.
    func show() {
        ensureRegularPolicy()
        activateApp()
        present()
    }

    func openChat(_ id: String) {
        show()
        bridge.send("chat.open", id)
    }

    func openSettings() {
        show()
        bridge.send("settings.open", "")
    }

    /// The window in front of Poly's, out of the Dock and opened again where it was closed.
    private func present() {
        ensureRegularPolicy()
        let window = windowMade().window
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
    }

    /// Shows the standard macOS About panel with Poly's icon, version, short description, and copyright.
    func showAbout() {
        NSApp.activate()
        let style = NSMutableParagraphStyle()
        style.alignment = .center
        style.lineSpacing = 3
        let credits = NSAttributedString(
            string: "Multi-agent coding IDE for Claude Code, Codex, Antigravity, and more.",
            attributes: [
                .font: NSFont.systemFont(ofSize: 12),
                .foregroundColor: NSColor.labelColor,
                .paragraphStyle: style,
            ]
        )
        var options: [NSApplication.AboutPanelOptionKey: Any] = [
            .applicationName: "Poly",
            .credits: credits,
        ]
        if let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String {
            options[.applicationVersion] = version
        }
        if let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String {
            options[.version] = build
        }
        NSApp.orderFrontStandardAboutPanel(options: options)
    }

    /// Pending downloaded update and check status payload (`mac.update` and `macAction("pendingUpdate")`).
    func pendingUpdatePayload() -> [String: Any] {
        var payload: [String: Any] = ["ready": updates.pendingUpdate != nil]
        if let pending = updates.pendingUpdate {
            payload["version"] = pending.version
            payload["build"] = pending.build
        }
        if let error = updates.lastError, !error.isEmpty {
            payload["lastError"] = error
        }
        if let checkedAt = updates.lastCheckedAt {
            payload["lastCheckedAt"] = ISO8601DateFormatter().string(from: checkedAt)
        }
        return payload
    }

    private func notifyPendingUpdate() {
        let payload = pendingUpdatePayload()
        guard let bytes = try? JSONSerialization.data(withJSONObject: payload),
            let text = String(data: bytes, encoding: .utf8)
        else { return }
        bridge.command("mac.update", text)
    }

    /// Copies a strictly redacted diagnostics bundle to the pasteboard (`Help › Copy Diagnostics`).
    func copyDiagnostics() {
        Task {
            _ = await copyDiagnosticsAsync()
            bridge.command("mac.diagnostics-copied")
        }
    }

    func copyDiagnosticsAsync() async -> Bool {
        let report = await Diagnostics.build(engine: engine)
        let pasteboard = NSPasteboard.general
        pasteboard.clearContents()
        return pasteboard.setString(report, forType: .string)
    }

    /// Shows the exact non-sensitive pre-filled GitHub issue text before opening the browser (`Help › Report a Problem…`).
    func reportProblem() {
        activateApp()
        let report = Diagnostics.problemReport()
        let alert = NSAlert()
        alert.messageText = "Report a Problem on GitHub"
        alert.informativeText =
            "Poly will open github.com/IluvatarLabs/poly in your browser with the text below pre-filled. "
            + "Nothing is sent until you submit the issue."
        alert.addButton(withTitle: "Open GitHub Issue")
        alert.addButton(withTitle: "Cancel")

        let scroll = NSScrollView(frame: NSRect(x: 0, y: 0, width: 420, height: 170))
        scroll.hasVerticalScroller = true
        scroll.borderType = .bezelBorder
        let textView = NSTextView(frame: scroll.contentView.bounds)
        textView.isEditable = false
        textView.isSelectable = true
        textView.font = NSFont.monospacedSystemFont(ofSize: 11.5, weight: .regular)
        textView.textContainerInset = NSSize(width: 6, height: 6)
        textView.string = report.body
        textView.autoresizingMask = [.width]
        scroll.documentView = textView
        alert.accessoryView = scroll

        if alert.runModal() == .alertFirstButtonReturn {
            NSWorkspace.shared.open(report.url)
        }
    }

    // MARK: Find

    /// The system's Find menu (`TextEditingCommands`) sends `performFindPanelAction:` up the responder chain, and the
    /// web view answers no find action: the app runs the focused browser tab's (`browser.find…`), a focused terminal's
    /// (`terminal.find…`), or else the chat's (`chat.find…`), just as Close falls back to the window when the page
    /// closes no tab.
    @objc func performFindPanelAction(_ sender: Any?) {
        guard let action = Self.findActions[(sender as? NSMenuItem)?.tag ?? 0] else { return }
        let bridge = commandBridge
        if BrowserPageView.from(window?.firstResponder) != nil {
            bridge.command("browser.\(action)")
            return
        }
        bridge.command("browser.\(action)") { took in
            if took == true { return }
            bridge.command("terminal.\(action)") { took in
                if took != true { bridge.command("chat.\(action)") }
            }
        }
    }

    /// Find…, Find Next and Find Previous, by their `NSFindPanelAction` tags; the page has none of the system's others.
    private static let findActions: [Int: String] = [
        Int(NSFindPanelAction.showFindPanel.rawValue): "find", Int(NSFindPanelAction.next.rawValue): "find-next",
        Int(NSFindPanelAction.previous.rawValue): "find-prev",
    ]

    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        item.action != #selector(performFindPanelAction(_:)) || Self.findActions[item.tag] != nil
    }

    // MARK: Notifications

    /// Shown while Poly is in front too: the page asks for one then only when the user's setting says Always.
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        [.banner, .list, .sound]
    }

    /// Handles notification clicks and approval actions: Deny runs in the background without stealing focus, Allow
    /// activates Poly and focuses the approval card, and a normal banner click opens the chat.
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse
    ) async {
        let info = response.notification.request.content.userInfo
        let chat = info["chat"] as? String
        let requestId = info["requestId"] as? String
        let actionId = response.actionIdentifier
        await handleNotificationResponse(actionId: actionId, chat: chat, requestId: requestId)
    }

    private func handleNotificationResponse(actionId: String, chat: String?, requestId: String?) {
        switch actionId {
        case Self.approvalDenyAction:
            guard let chat, !chat.isEmpty else { return }
            sendNotificationAction(chat: chat, requestId: requestId, action: "deny")
        case Self.approvalAllowAction:
            show()
            bridge.focusPage()
            guard let chat, !chat.isEmpty else { return }
            sendNotificationAction(chat: chat, requestId: requestId, action: "allow")
        default:
            opened(chat: chat)
        }
    }

    private func sendNotificationAction(chat: String, requestId: String?, action: String) {
        var payload: [String: Any] = ["chat": chat, "action": action]
        if let requestId, !requestId.isEmpty { payload["requestId"] = requestId }
        guard let bytes = try? JSONSerialization.data(withJSONObject: payload),
            let text = String(data: bytes, encoding: .utf8)
        else { return }
        bridge.send("mac.notificationAction", text)
    }

    private func opened(chat: String?) {
        show()
        bridge.focusPage()
        if let chat { bridge.send("chat.open", chat) }
    }

    // MARK: Quit

    /// A quit is already underway: a second ⌘Q or termination event waits on the first rather than spawning another
    /// task or replying to AppKit twice.
    private var terminating = false

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard !terminating else { return .terminateLater }
        terminating = true
        UserDefaults.standard.set(window?.styleMask.contains(.fullScreen) == true, forKey: Self.fullScreenKey)
        // AppKit keeps the app alive, its run loop turning, until the reply.
        Task {
            // The page's files are settled first, while the engine that writes them runs; the page's `beforeunload`
            // does nothing in a web view, and a large file is saved only on ⌘S, on its tab's close and as it leaves view.
            guard case .go(let lost, _) = await settleFiles(by: "Quitting") else {
                terminating = false
                sender.reply(toApplicationShouldTerminate: false)
                return
            }
            let running = await engine.running()
            let question = Self.question(running.map { ($0.chats, $0.terminals) })
            let canResume = (running?.resumable ?? 0) > 0
            if lost != nil || question != nil {
                let resumeSetting = canResume ? await engine.resumeOnRestart() : true
                activateApp()
                let alert = NSAlert()
                alert.messageText = "Quit Poly?"
                alert.informativeText = [lost, question].compactMap { $0 }.joined(separator: "\n\n")
                if canResume {
                    alert.showsSuppressionButton = true
                    alert.suppressionButton?.title = "Resume chats when Poly reopens"
                    alert.suppressionButton?.state = resumeSetting ? .on : .off
                }
                // Where edits would be lost, Cancel comes first and is the default, as in the window's close, so that
                // Return never loses them; about running chats alone, Quit stays the default.
                let quitFirst = lost == nil
                for title in quitFirst ? ["Quit", "Cancel"] : ["Cancel", "Quit"] { alert.addButton(withTitle: title) }
                guard alert.runModal() == (quitFirst ? .alertFirstButtonReturn : .alertSecondButtonReturn) else {
                    terminating = false
                    sender.reply(toApplicationShouldTerminate: false)
                    return
                }
                if canResume, let chosen = alert.suppressionButton.map({ $0.state == .on }), chosen != resumeSetting {
                    await engine.setResumeOnRestart(chosen)
                }
            }
            // Always: the engine ends before the app goes, so no agent, command or shell outlives it, nor computer use's
            // helper, which ends with the engine (`macos/PolyCUA/PolyCUA.swift`).
            await engine.stop()
            await bridge.settleDraftStorage()
            sender.reply(toApplicationShouldTerminate: true)
        }
        return .terminateLater
    }

    // MARK: Reload

    /// A reload waiting on the page's files: another meanwhile does nothing.
    private var reloading = false

    /// View › Reload Window, and ⌘K's (`window.reload`, `public/files.js`): Poly's page loaded again, its files settled
    /// first exactly as Quit settles them (`settleFiles`), and those it could not save named with Cancel first, so that a
    /// reload never loses an edit unasked. The engine, its chats and its terminals run on.
    func reloadWindow() {
        guard !reloading, bridge.view != nil else { return }
        reloading = true
        Task {
            defer { reloading = false }
            guard case .go(let lost, _) = await settleFiles(by: "Reloading") else { return }
            if let lost {
                activateApp()
                let alert = NSAlert()
                alert.messageText = "Reload the window?"
                alert.informativeText = lost
                alert.addButton(withTitle: "Cancel")
                alert.addButton(withTitle: "Reload")
                guard alert.runModal() == .alertSecondButtonReturn else { return }
            }
            bridge.reload()
        }
    }

    /// "Saving N files…" on the window while `savePage` waits on the page, or nothing.
    private var savingSheet: NSPanel?
    /// How many `savePage` calls are waiting on the page (Quit and the window's close may both be): the last to finish
    /// takes the sheet away, whichever put it up.
    private var savesWaiting = 0

    /// The page's files saved for Quit or the window's close (`Bridge.saveAll`), with "Saving N files…" on the window
    /// once that takes longer than a moment, so that ⌘Q never looks hung (shown after 800 ms, matching VS Code).
    func savePage(force: Bool = false) async -> [Bridge.Unsaved]? {
        savesWaiting += 1
        let progress = Task {
            try? await Task.sleep(for: .milliseconds(800))
            guard !Task.isCancelled, let window, window.isVisible, window.attachedSheet == nil else { return }
            let count = await bridge.unsaved()?.count
            // Again after the count: another call's sheet, or any other, may have come up meanwhile.
            guard !Task.isCancelled, count != 0, savingSheet == nil, window.isVisible, window.attachedSheet == nil
            else { return }
            let sheet = Self.savingSheet(count)
            savingSheet = sheet
            window.beginSheet(sheet, completionHandler: nil)
        }
        let unsaved = await bridge.saveAll(force: force)
        progress.cancel()
        savesWaiting -= 1
        if savesWaiting == 0, let sheet = savingSheet {
            savingSheet = nil
            sheet.sheetParent?.endSheet(sheet)
        }
        return unsaved
    }

    /// What became of the page's files before Quit or the window's close (`settleFiles`).
    enum FilesSettled {
        /// The person chose Cancel at the question: nothing goes.
        case cancelled
        /// Go on: `lost`, what to say of edits that would be lost (`lostEdits`), nil where none; `asked`, the person
        /// answered the question about them, which stands for the window's own "Close this window?".
        case go(lost: String?, asked: Bool)
    }

    /// The page's files before Quit or the window's close (`by` names which), as `UnsavedQuestion` decides from what
    /// the page says (`Bridge.unsaved`): with Auto save off and files with edits, the person is asked Save, Cancel or
    /// Don't Save, and the page saves only at Save (`savePage(force:)`); with Auto save on, it saves as before; where the
    /// page does not say, nothing is saved, and the person is told Poly has not said, with Cancel first.
    func settleFiles(by act: String) async -> FilesSettled {
        switch UnsavedQuestion.decide(await bridge.unsaved()) {
        case .unknown:
            return .go(lost: Self.lostEdits(nil, by: act), asked: false)
        case .saveAsBefore:
            return .go(lost: Self.lostEdits(await savePage(), by: act), asked: false)
        case .ask(let message, let informative):
            activateApp()
            let alert = NSAlert()
            alert.messageText = message
            alert.informativeText = informative
            for title in UnsavedQuestion.buttons { alert.addButton(withTitle: title) }
            // ⌘D for Don't Save, as in every Mac app's question; Cancel answers Esc by its title.
            alert.buttons[2].keyEquivalent = "d"
            alert.buttons[2].keyEquivalentModifierMask = .command
            switch alert.runModal() {
            case .alertFirstButtonReturn:
                return .go(lost: Self.lostEdits(await savePage(force: true), by: act), asked: true)
            case .alertThirdButtonReturn:
                return .go(lost: nil, asked: true)
            default:
                return .cancelled
            }
        }
    }

    /// A sheet with the system's spinner and "Saving 2 files…", or "Saving files…" where the page gave no count.
    private static func savingSheet(_ count: Int?) -> NSPanel {
        let spinner = NSProgressIndicator()
        spinner.style = .spinning
        spinner.controlSize = .small
        spinner.startAnimation(nil)
        let words =
            switch count {
            case 1?: "Saving 1 file…"
            case let count?: "Saving \(count) files…"
            case nil: "Saving files…"
            }
        let stack = NSStackView(views: [spinner, NSTextField(labelWithString: words)])
        stack.spacing = 8
        stack.edgeInsets = NSEdgeInsets(top: 20, left: 24, bottom: 20, right: 24)
        let panel = NSPanel(contentRect: .zero, styleMask: [.titled], backing: .buffered, defer: false)
        panel.contentView = stack
        panel.setContentSize(stack.fittingSize)
        return panel
    }

    /// What Quit, or closing the window (`by` names which), says of the files the page could not save (`saveAll`), or
    /// nothing when it saved them all: at most ten, one per line with why.
    static func lostEdits(_ unsaved: [Bridge.Unsaved]?, by act: String) -> String? {
        guard let unsaved else {
            return "Poly has not said whether every open file is saved. \(act) loses any edits that are not."
        }
        guard !unsaved.isEmpty else { return nil }
        let head =
            unsaved.count == 1
            ? "This file could not be saved. \(act) loses its edits."
            : "These \(unsaved.count) files could not be saved. \(act) loses their edits."
        let lines = unsaved.prefix(10).map { file in
            let name = file.name.isEmpty ? file.path : file.name
            return name.isEmpty ? file.why : file.why.isEmpty ? name : "\(name): \(file.why)"
        }
        let more = unsaved.count > 10 ? ["and \(unsaved.count - 10) more"] : []
        return ([head] + lines + more).joined(separator: "\n")
    }

    /// What Quit says runs, or nothing when nothing does: "1 chat is running and 2 terminals are running commands.
    /// Quitting stops them."
    private static func question(_ running: (chats: Int, terminals: Int)?) -> String? {
        guard let running else {
            return "Poly has not said whether a chat or a terminal is running. Quitting stops any that is."
        }
        var parts: [String] = []
        switch running.chats {
        case 0: break
        case 1: parts.append("1 chat is running")
        case let count: parts.append("\(count) chats are running")
        }
        switch running.terminals {
        case 0: break
        case 1: parts.append("1 terminal is running a command")
        case let count: parts.append("\(count) terminals are running commands")
        }
        guard !parts.isEmpty else { return nil }
        let stops = running.chats + running.terminals == 1 ? "it" : "them"
        return "\(parts.joined(separator: " and ")). Quitting stops \(stops)."
    }
}
