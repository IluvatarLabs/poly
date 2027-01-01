import AppKit
import Carbon
import ServiceManagement

@MainActor
final class ClosePolicy: NSObject, NSWindowDelegate {
    /// A close waiting on the page's saving: another close meanwhile does nothing.
    private var saving = false

    /// The page goes with the window, so its files are settled first (`AppDelegate.settleFiles`: saved, or asked about
    /// where Auto save is off), and the window closes once they are; those it could not save are named with Cancel, in
    /// the question Settings' "confirmClose" asks, if it asks.
    /// The window answers no now and closes itself after: a refused close makes no sound, from the button or from ⌘W.
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        let choice = UserDefaults.standard.string(forKey: "confirmClose") ?? "never"
        let confirm = choice == "always" || (choice == "shortcut" && AppDelegate.current?.closingByShortcut == true)
        guard let app = AppDelegate.current else { return true }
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
            sender.close()
        }
        return false
    }

    func windowWillClose(_ notification: Notification) {
        Task { @MainActor in AppDelegate.current?.updateActivationPolicy() }
    }

    func windowDidExitFullScreen(_ notification: Notification) {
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
            if fields["key"] as? String == "downloadToDefault" {
                let enabled: Bool
                if let value = fields["value"] as? String, ["on", "off"].contains(value) {
                    enabled = value == "on"
                } else if let value = fields["value"] as? Bool {
                    enabled = value
                } else {
                    return (nil, "Unknown window preference.")
                }
                UserDefaults.standard.set(enabled, forKey: DownloadPreferences.saveToDefaultKey)
                return (nativePreferences(), nil)
            }
            if fields["key"] as? String == "downloadFolder", let raw = fields["value"] as? String {
                if let error = DownloadPreferences.setConfiguredFolder(raw) { return (nil, error) }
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
        case "restartEngine":
            await engine.restart()
            return (true, nil)
        case "show":
            show()
            return (true, nil)
        case "copyDiagnostics":
            return (await copyDiagnosticsAsync(), nil)
        case "reloadWindow":
            reloadWindow()
            return (true, nil)
        default: return (nil, "Unknown Mac action.")
        }
    }

    func clearNotificationClaims(id: String?, chat: String?, scope: String?) {
        if let id, !id.isEmpty { notificationClaims.removeValue(forKey: id) }
        guard let chat, !chat.isEmpty else { return }
        let prefix = "chat:\(chat):"
        let turnId = "chat:\(chat):turn"
        let terminalWaitId = "chat:\(chat):terminal-wait"
        let notWaits = [turnId, terminalWaitId, "chat:\(chat):message"]
        switch scope {
        case "terminal-wait":
            notificationClaims.removeValue(forKey: terminalWaitId)
        case "wait":
            for key in notificationClaims.keys where key.hasPrefix(prefix) && !notWaits.contains(key) {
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
            "downloadToDefault": DownloadPreferences.saveToDefault,
            "downloadFolder": DownloadPreferences.configuredFolder,
            "downloadFolderDefault": DownloadPreferences.defaultFolderURL.path,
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

/// Shared download destination preferences and filename helpers for WebKit views, browser tabs, and Markdown exports.
enum DownloadPreferences {
    static let saveToDefaultKey = "downloadToDefault"
    static let folderKey = "downloadFolder"

    static var saveToDefault: Bool {
        UserDefaults.standard.bool(forKey: saveToDefaultKey)
    }

    static var configuredFolder: String {
        UserDefaults.standard.string(forKey: folderKey) ?? ""
    }

    static var defaultFolderURL: URL {
        FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first
            ?? FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Downloads", isDirectory: true)
    }

    static func resolvedFolderURL() -> URL {
        let raw = configuredFolder
        guard !raw.isEmpty else { return defaultFolderURL }
        let expanded = (raw as NSString).expandingTildeInPath
        return URL(filePath: expanded, directoryHint: .isDirectory)
    }

    /// Initial directory for `NSSavePanel` when a custom download folder is configured and exists as a directory.
    static func panelDirectoryURL() -> URL? {
        guard !configuredFolder.isEmpty else { return nil }
        let url = resolvedFolderURL()
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir), isDir.boolValue else { return nil }
        return url
    }

    /// Resolves and prepares the configured download folder (or `~/Downloads`), returning `nil` if invalid or
    /// unwritable so callers can fall back to `NSSavePanel`.
    static func preparedFolderURL() -> URL? {
        let url = resolvedFolderURL()
        let fm = FileManager.default
        var isDir: ObjCBool = false
        if fm.fileExists(atPath: url.path, isDirectory: &isDir) {
            return isDir.boolValue && fm.isWritableFile(atPath: url.path) ? url : nil
        }
        do {
            try fm.createDirectory(at: url, withIntermediateDirectories: true)
            return fm.isWritableFile(atPath: url.path) ? url : nil
        } catch {
            return nil
        }
    }

    /// Validates and persists `downloadFolder` (empty string resets to `~/Downloads`).
    static func setConfiguredFolder(_ raw: String) -> String? {
        guard !raw.contains("\0") else { return "Choose a folder without NUL characters." }
        if raw.isEmpty {
            UserDefaults.standard.set("", forKey: folderKey)
            return nil
        }
        guard raw.hasPrefix("/") || raw == "~" || raw.hasPrefix("~/") else {
            return "Choose a folder by its full path."
        }
        let expanded = (raw as NSString).expandingTildeInPath
        var isDir: ObjCBool = false
        if FileManager.default.fileExists(atPath: expanded, isDirectory: &isDir), !isDir.boolValue {
            return "Choose a folder, not a file."
        }
        let stored = raw.count > 1 ? raw.replacing(/\/+$/, with: "") : raw
        UserDefaults.standard.set(stored, forKey: folderKey)
        return nil
    }

    /// Sanitizes a suggested download filename to a safe single path component.
    static func sanitizedFilename(_ suggested: String, fallback: String = "download") -> String {
        let clean = suggested.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, !clean.contains("\0") else { return fallback }
        let base = (clean as NSString).lastPathComponent
        guard !base.isEmpty, base != "/", base != ".", base != ".." else { return fallback }
        return base
    }

    /// Computes a non-colliding file URL in `folder` (`name.ext`, `name (1).ext`, `name (2).ext`, ...).
    static func uniqueDestination(in folder: URL, filename: String, fallback: String = "download") -> URL {
        let base = sanitizedFilename(filename, fallback: fallback)
        let fm = FileManager.default
        let exists = { (url: URL) in
            fm.fileExists(atPath: url.path) || (try? fm.attributesOfItem(atPath: url.path)) != nil
        }
        let direct = folder.appendingPathComponent(base, isDirectory: false)
        if !exists(direct) { return direct }
        let ns = base as NSString
        let ext = ns.pathExtension
        let stem = ext.isEmpty ? base : ns.deletingPathExtension
        let suffix = ext.isEmpty ? "" : ".\(ext)"
        var count = 1
        while true {
            let candidate = folder.appendingPathComponent("\(stem) (\(count))\(suffix)", isDirectory: false)
            if !exists(candidate) { return candidate }
            count += 1
        }
    }
}
