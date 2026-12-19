import AppKit
import Carbon
import ServiceManagement

@MainActor
final class ClosePolicy: NSObject, NSWindowDelegate {
    // AppKit's synchronous Objective-C forwarding cannot cross an actor-return boundary.
    // Assigned once at installation; the window calls its delegate on the main thread.
    nonisolated(unsafe) weak var original: (any NSWindowDelegate)?
    init(original: (any NSWindowDelegate)?) { self.original = original }

    override func responds(to selector: Selector!) -> Bool {
        if super.responds(to: selector) { return true }
        return original?.responds(to: selector) == true
    }

    override func forwardingTarget(for selector: Selector!) -> Any? { original }

    /// A close waiting on the page's saving: another close meanwhile does nothing.
    private var saving = false

    /// The page goes with the window, so its files are settled first (`AppDelegate.settleFiles`: saved, or asked about
    /// where Auto save is off), and the window closes once they are; those it could not save are named with Cancel, in
    /// the question Settings' "confirmClose" asks, if it asks.
    /// The window answers no now and closes itself after: a refused close makes no sound, from the button or from ⌘W.
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        let choice = UserDefaults.standard.string(forKey: "confirmClose") ?? "never"
        let confirm = choice == "always" || (choice == "shortcut" && AppDelegate.current?.closingByShortcut == true)
        guard let app = AppDelegate.current else { return original?.windowShouldClose?(sender) ?? true }
        guard !saving else { return false }
        saving = true
        Task {
            defer { saving = false }
            guard case .go(let lost, let asked) = await app.settleFiles(by: "Closing the window") else { return }
            // An answer to the question about the files was the close's confirmation: it is not asked again.
            let confirming = confirm && !asked
            if lost != nil || confirming {
                let alert = NSAlert()
                alert.messageText = "Close this window?"
                alert.informativeText = [lost, confirming ? "Chats and terminals keep running." : nil].compactMap { $0 }
                    .joined(separator: "\n\n")
                alert.addButton(withTitle: "Cancel")
                alert.addButton(withTitle: "Close Window")
                guard alert.runModal() == .alertSecondButtonReturn else { return }
            }
            guard original?.windowShouldClose?(sender) ?? true else { return }
            sender.close()
        }
        return false
    }

    func windowWillClose(_ notification: Notification) {
        original?.windowWillClose?(notification)
        Task { @MainActor in AppDelegate.current?.updateActivationPolicy() }
    }

    func windowDidExitFullScreen(_ notification: Notification) {
        original?.windowDidExitFullScreen?(notification)
        Task { @MainActor in AppDelegate.current?.updateActivationPolicy() }
    }
}

extension AppDelegate {
    func macAction(_ action: String, fields: [String: Any], bridge: Bridge) async -> (Any?, String?) {
        switch action {
        // The window's zoom in percent, after a step of it where one is given (1, -1, or 0 for actual size): the page's
        // ⌘+, ⌘- and ⌘0 with no tab to take them, and its status bar's reset (`workbench.js` `zoomWindow`).
        case "zoom":
            if let step = fields["step"] as? Int {
                guard [-1, 0, 1].contains(step) else { return (nil, "A zoom step is 1, -1 or 0.") }
                bridge.zoom(step)
            }
            return (bridge.zoomLevel, nil)
        case "notificationClaim":
            guard let chat = fields["chat"] as? String, let signature = fields["signature"] as? String else {
                return (nil, "A notification needs its chat update.")
            }
            let claimKey = (fields["id"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? chat
            if notificationClaims[claimKey] == signature { return (false, nil) }
            notificationClaims[claimKey] = signature
            return (true, nil)
        case "preferences": return (nativePreferences(), nil)
        case "preference":
            if fields["key"] as? String == "dockIcon", let value = fields["value"] as? String,
                ["default", "light", "dark"].contains(value)
            {
                UserDefaults.standard.set(value, forKey: "dockIcon")
                updateDockIcon()
                return (nativePreferences(), nil)
            }
            if fields["key"] as? String == "menuBar", let value = fields["value"] as? String,
                ["on", "off"].contains(value)
            {
                UserDefaults.standard.set(value == "on", forKey: "menuBar")
                updateMenuBar()
                updateActivationPolicy()
                return (nativePreferences(), nil)
            }
            if fields["key"] as? String == "hideDockWhenClosed", let value = fields["value"] as? String,
                ["on", "off"].contains(value)
            {
                UserDefaults.standard.set(value == "on", forKey: "hideDockWhenClosed")
                updateActivationPolicy()
                return (nativePreferences(), nil)
            }
            if fields["key"] as? String == "launchAtLogin", let value = fields["value"] as? String,
                ["on", "off"].contains(value)
            {
                if let error = setLaunchAtLogin(value == "on") { return (nil, error) }
                return (nativePreferences(), nil)
            }
            if fields["key"] as? String == "searchKey", let value = fields["value"] as? String,
                ["on", "off"].contains(value)
            {
                setSearchKey(value == "on")
                return (nativePreferences(), nil)
            }
            if fields["key"] as? String == "autoUpdate", updates.controller != nil,
                let value = fields["value"] as? String, ["on", "off"].contains(value)
            {
                updates.automatically = value == "on"
                return (nativePreferences(), nil)
            }
            guard fields["key"] as? String == "confirmClose", let value = fields["value"] as? String,
                ["always", "shortcut", "never"].contains(value)
            else { return (nil, "Unknown window preference.") }
            UserDefaults.standard.set(value, forKey: "confirmClose")
            return (nativePreferences(), nil)
        case "appsToOpen":
            guard let path = fields["path"] as? String, path.hasPrefix("/") else {
                return (nil, "A file's whole path is required.")
            }
            return (Self.appsToOpen(URL(filePath: path)), nil)
        case "pendingUpdate":
            return (pendingUpdatePayload(), nil)
        case "checkForUpdates":
            guard updates.controller != nil else { return (nil, "Updates are not available in this build.") }
            activateApp()
            updates.check()
            return (true, nil)
        case "restartToUpdate":
            guard updates.pendingUpdate != nil else { return (nil, "No downloaded update is ready to install.") }
            updates.restartToUpdate()
            return (true, nil)
        case "show":
            show()
            return (true, nil)
        case "withdrawNotification":
            await WebView.Coordinator.withdrawNotifications(
                id: fields["id"] as? String,
                identifiers: fields["identifiers"] as? [String],
                chat: fields["chat"] as? String,
                scope: fields["scope"] as? String
            )
            return (true, nil)
        case "copyDiagnostics":
            return (await copyDiagnosticsAsync(), nil)
        case "reloadWindow":
            reloadWindow()
            return (true, nil)
        default: return (nil, "Unknown Mac action.")
        }
    }

    func clearNotificationClaims(id: String?, identifiers: [String]?, chat: String?, scope: String? = nil) {
        if let id, !id.isEmpty { notificationClaims.removeValue(forKey: id) }
        if let identifiers {
            for entry in identifiers where !entry.isEmpty { notificationClaims.removeValue(forKey: entry) }
        }
        guard let chat, !chat.isEmpty else { return }
        let prefix = "chat:\(chat):"
        let turnId = "chat:\(chat):turn"
        let terminalWaitId = "chat:\(chat):terminal-wait"
        switch scope {
        case "terminal-wait":
            notificationClaims.removeValue(forKey: terminalWaitId)
        case "wait":
            for key in notificationClaims.keys where key.hasPrefix(prefix) && key != turnId && key != terminalWaitId {
                notificationClaims.removeValue(forKey: key)
            }
            notificationClaims.removeValue(forKey: "chat:\(chat):wait")
        default:
            notificationClaims.removeValue(forKey: chat)
            for key in notificationClaims.keys where key.hasPrefix(prefix) {
                notificationClaims.removeValue(forKey: key)
            }
        }
    }

    /// The apps macOS offers to open a file, for Open With, as Finder's Open With lists them: the system's default
    /// first, marked, then the rest by name, each `{ name, path, default }`, `path` being what `open -a` takes. A name
    /// the system offers twice (an app copied elsewhere) is kept once, using the copy the system ranks first. None for
    /// a file that is not there.
    static func appsToOpen(_ file: URL) -> [[String: Any]] {
        let fallback = NSWorkspace.shared.urlForApplication(toOpen: file)
        var named: [String: URL] = [:]
        var order: [String] = []
        for app in NSWorkspace.shared.urlsForApplications(toOpen: file) {
            var name = (try? app.resourceValues(forKeys: [.localizedNameKey]))?.localizedName ?? app.lastPathComponent
            if name.hasSuffix(".app") { name.removeLast(4) }
            guard named[name] == nil else { continue }
            named[name] = app
            order.append(name)
        }
        let isDefault = { (name: String) in named[name]?.standardizedFileURL == fallback?.standardizedFileURL }
        let sorted = order.sorted { first, second in
            guard isDefault(first) == isDefault(second) else { return isDefault(first) }
            return first.localizedStandardCompare(second) == .orderedAscending
        }
        // The bundle's path without the slash a folder's URL ends in.
        let pathOf = { (app: URL) in app.path(percentEncoded: false).replacing(/\/+$/, with: "") }
        return sorted.compactMap { name in
            named[name].map { ["name": name, "path": pathOf($0), "default": isDefault(name)] }
        }
    }

    func nativePreferences() -> [String: Any] {
        let loginStatus = SMAppService.mainApp.status
        var values: [String: Any] = [
            "confirmClose": UserDefaults.standard.string(forKey: "confirmClose") ?? "never",
            "menuBar": UserDefaults.standard.bool(forKey: "menuBar") ? "on" : "off",
            "hideDockWhenClosed": UserDefaults.standard.bool(forKey: "hideDockWhenClosed") ? "on" : "off",
            "launchAtLogin": loginStatus == .enabled ? "on" : "off",
            "dockIcon": UserDefaults.standard.string(forKey: "dockIcon") ?? "default",
            "searchKey": UserDefaults.standard.bool(forKey: "searchKey") ? "on" : "off",
        ]
        if loginStatus == .requiresApproval {
            values["launchAtLoginError"] = "Approve Poly in System Settings › General › Login Items."
        }
        // Update automatically, only in a build with the updater (`Updates.swift`).
        if updates.controller != nil {
            values["autoUpdate"] = updates.automatically ? "on" : "off"
            if let error = updates.lastError, !error.isEmpty { values["autoUpdateError"] = error }
            if let checkedAt = updates.lastCheckedAt {
                values["autoUpdateCheckedAt"] = ISO8601DateFormatter().string(from: checkedAt)
            }
        }
        // Why ⌥K, when enabled, could not be held (another app holds it), shown beside its toggle.
        if let searchKeyError { values["searchKeyError"] = searchKeyError }
        return values
    }

    /// ⌥K from anywhere: Poly's search, from any app, by a Carbon hot key held only while the user has it on; off
    /// until then. What is stored is the user's choice, kept whether or not the key could be held, so that each launch
    /// tries again; where it could not be held (another app holds it), the reason is kept for Settings to show beside
    /// the toggle (`searchKeyError`).
    func setSearchKey(_ enabled: Bool) {
        globalKeys?.remove(1)
        UserDefaults.standard.set(enabled, forKey: "searchKey")
        searchKeyError = nil
        guard enabled else { return }
        let keys = globalKeys ?? GlobalKeys()
        globalKeys = keys
        let error = keys.register(1, key: UInt32(kVK_ANSI_K), modifiers: UInt32(optionKey)) { [weak self] pressed in
            guard pressed, let self else { return }
            self.show()
            self.bridge.send("mac.search", "")
        }
        if let error { searchKeyError = "⌥K: \(error)" }
    }

    func updateMenuBar() {
        let enabled = UserDefaults.standard.bool(forKey: "menuBar")
        if enabled {
            if menuBar == nil { menuBar = MenuBar(app: self) }
        } else if let existing = menuBar {
            existing.teardown()
            menuBar = nil
        }
    }

    /// Switches between regular Dock+menu-bar app and accessory (menu-bar-only) when the window closes.
    /// Never hides the Dock icon when the menu bar item is off, so Poly stays reachable.
    func updateActivationPolicy() {
        let hide =
            UserDefaults.standard.bool(forKey: "hideDockWhenClosed")
            && UserDefaults.standard.bool(forKey: "menuBar")
            && !isWindowVisible
        let target: NSApplication.ActivationPolicy = hide ? .accessory : .regular
        guard NSApp.activationPolicy() != target else { return }
        NSApp.setActivationPolicy(target)
        if target == .regular { updateDockIcon() }
    }

    func ensureRegularPolicy() {
        guard NSApp.activationPolicy() != .regular else { return }
        NSApp.setActivationPolicy(.regular)
        updateDockIcon()
    }

    private func setLaunchAtLogin(_ enabled: Bool) -> String? {
        do {
            if enabled {
                if SMAppService.mainApp.status != .enabled {
                    try SMAppService.mainApp.register()
                }
            } else if SMAppService.mainApp.status != .notRegistered {
                try SMAppService.mainApp.unregister()
            }
            return nil
        } catch {
            // When macOS requires Login Items approval, let nativePreferences() report the friendly hint.
            if enabled && SMAppService.mainApp.status == .requiresApproval { return nil }
            return error.localizedDescription
        }
    }

    func updateDockIcon() {
        let choice = UserDefaults.standard.string(forKey: "dockIcon") ?? "default"
        guard choice != "default" else {
            NSApp.applicationIconImage = nil
            return
        }
        let dark = choice == "dark"
        NSApp.applicationIconImage = NSImage(size: NSSize(width: 100, height: 100), flipped: false) { _ in
            (dark ? NSColor(white: 0.12, alpha: 1) : NSColor(white: 0.94, alpha: 1)).setFill()
            NSBezierPath(roundedRect: NSRect(x: 0, y: 0, width: 100, height: 100), xRadius: 22, yRadius: 22).fill()
            // The P from public/icon.svg, with AppKit's upward y axis.
            let mark = NSBezierPath()
            mark.move(to: NSPoint(x: 36, y: 25))
            mark.line(to: NSPoint(x: 36, y: 75))
            mark.line(to: NSPoint(x: 51, y: 75))
            mark.curve(
                to: NSPoint(x: 64, y: 62), controlPoint1: NSPoint(x: 58.18, y: 75),
                controlPoint2: NSPoint(x: 64, y: 69.18))
            mark.curve(
                to: NSPoint(x: 51, y: 49), controlPoint1: NSPoint(x: 64, y: 54.82),
                controlPoint2: NSPoint(x: 58.18, y: 49))
            mark.line(to: NSPoint(x: 36, y: 49))
            mark.lineWidth = 11
            mark.lineCapStyle = .round
            mark.lineJoinStyle = .round
            (dark ? NSColor.white : NSColor.black).setStroke()
            mark.stroke()
            return true
        }
    }
}
