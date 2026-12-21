// Security deny-list, active-only global Escape kill switch, and private SkyLight/AX symbol loader for PolyCUA.
import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Darwin
import Foundation

/// Default security deny-list refusing automation of Poly itself, credential managers, System Settings, SecurityAgent,
/// and active terminal security prompts.
enum CuaDenyList {
    /// Poly itself (release and test builds) and this helper whatever its build. Poly's
    /// window is where the person approves an agent's acts and stops it, so no agent may read or click it.
    private static let polyBundleIDs: Set<String> = {
        var ids: Set<String> = ["dev.poly.poly", "dev.poly.polytest", "dev.poly.cua", "dev.poly.polytest.cua"]
        if let own = Bundle.main.bundleIdentifier?.lowercased(), !own.isEmpty { ids.insert(own) }
        return ids
    }()

    private static let exactBundleIDs: Set<String> = [
        "com.apple.keychainaccess",
        "com.apple.passwords",
        "com.apple.systempreferences",
        "com.apple.settings.privacysecurity.extension",
        "com.apple.preferences.security",
        "com.apple.securityagent",
        "com.apple.localauthentication.uiagent",
        "com.apple.authorizationhosthelper",
        "com.apple.loginwindow",
        // Note: `com.apple.appkit.xpc.openandsavepanelservice` (Powerbox NSOpenPanel/NSSavePanel) is intentionally NOT
        // globally denied here: it is gated per-host by `powerboxDeniedHostReason` + `powerboxBelongsToHost` so denied
        // apps' file panels stay blocked while allowed apps' Open/Upload/Save dialogs work cleanly (Orca/Peekaboo).
        "com.apple.notificationcenterui",
        "org.keepassxc.keepassxc",
        "com.dashlane.dashlanephonefinal",
        "com.lastpass.lastpass",
        "me.proton.pass.electron",
        "com.nordpass.macos",
        "com.nordsec.nordpass",
    ]

    private static let bundlePrefixes: [String] = [
        "com.1password.",
        "com.agilebits.onepassword",
        "com.bitwarden.",
        "com.nordpass.",
        "com.nordsec.nordpass",
        "com.apple.security.",
    ]

    private static let deniedNames: Set<String> = [
        "poly",
        "polytest",
        "polycua",
        "keychain access",
        "1password",
        "bitwarden",
        "keepassxc",
        "dashlane",
        "lastpass",
        "proton pass",
        "nordpass",
        "system settings",
        "system preferences",
        "securityagent",
        "passwords",
        "loginwindow",
        "notification center",
    ]

    private static let terminalBundleIDs: Set<String> = [
        "com.apple.terminal",
        "com.googlecode.iterm2",
    ]

    private static let securityPromptPatterns: [String] = [
        "password:",
        "passphrase",
        "sudo ",
        "keychain",
        "touch id",
        "enter pin",
        "authentication",
        "verify your identity",
    ]

    static func refusalReason(bundleId: String?, name: String?, pid: pid_t) -> String? {
        let rawId = bundleId?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
        if pid == ProcessInfo.processInfo.processIdentifier || polyBundleIDs.contains(rawId) {
            return "Refused: Poly's own window, where agents are approved and stopped, is never automated."
        }
        if !rawId.isEmpty {
            if exactBundleIDs.contains(rawId) || bundlePrefixes.contains(where: { rawId.hasPrefix($0) }) {
                let label = name?.isEmpty == false ? "\(name!) (\(rawId))" : rawId
                return "Refused: \(label) is protected by Poly's default security deny-list."
            }
        }
        if let rawName = name?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
            deniedNames.contains(rawName)
        {
            return "Refused: \(name ?? rawName) is protected by Poly's default security deny-list."
        }
        return nil
    }

    /// Key chords no agent may send, whatever the app: Orca's macOS list (`computer-blocked-key-combos.ts`, after
    /// vercel-labs/agent-desktop), most specific first so the refusal names what the chord would do; more modifiers still
    /// match (⌥⇧⌘Q logs out as ⇧⌘Q does). Shut down and restart need the power or eject key, which no key name here sends.
    private static let blockedShortcuts: [(modifiers: Set<String>, keys: Set<String>, effect: String)] = [
        (["command", "control"], ["q"], "lock the screen"),
        (["command", "shift"], ["q"], "log out of macOS"),
        (["command", "option"], ["escape", "esc"], "open the Force Quit window"),
        (["command", "shift"], ["delete", "backspace"], "empty the Trash"),
        (["command"], ["q"], "quit the app"),
    ]

    /// Why `key` with `modifiers` is refused, or nil where it may be sent.
    static func shortcutRefusal(key: String, modifiers: [String]) -> String? {
        let name = key.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let held = Set(
            modifiers.map { raw -> String in
                switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
                case "cmd", "command", "meta": return "command"
                case "opt", "option", "alt": return "option"
                case "ctrl", "control": return "control"
                case let other: return other
                }
            })
        guard let blocked = blockedShortcuts.first(where: { $0.keys.contains(name) && $0.modifiers.isSubset(of: held) })
        else { return nil }
        let chord = (modifiers + [key]).joined(separator: "+")
        return "Refused: \(chord) would \(blocked.effect), so Poly's computer use never sends it."
    }

    static func isTerminalApp(bundleId: String?) -> Bool {
        guard let lower = bundleId?.lowercased() else { return false }
        return terminalBundleIDs.contains(lower)
    }

    static func terminalPromptRefusal(windowTitle: String?, textSample: String?, secureInputActive: Bool) -> String? {
        if secureInputActive {
            return "Refused: Terminal/iTerm secure input (password prompt) is active and protected by Poly's deny-list."
        }
        let combined = "\(windowTitle ?? "")\n\(textSample ?? "")".lowercased()
        if securityPromptPatterns.contains(where: { combined.contains($0) }) {
            return "Refused: Terminal/iTerm security prompt is protected by Poly's default deny-list."
        }
        return nil
    }
}

/// Installs local and global Escape key monitors only while a CUA desktop session is actively executing.
@MainActor
final class EscapeKillMonitor {
    private var globalMonitor: Any?
    private var localMonitor: Any?

    func setActive(_ active: Bool, onEscape: @escaping @Sendable () -> Void) {
        if active {
            guard globalMonitor == nil, localMonitor == nil else { return }
            globalMonitor = NSEvent.addGlobalMonitorForEvents(matching: .keyDown) { event in
                if Self.isPlainEscape(event) { onEscape() }
            }
            localMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
                if Self.isPlainEscape(event) { onEscape() }
                return event
            }
        } else {
            teardown()
        }
    }

    func teardown() {
        if let globalMonitor {
            NSEvent.removeMonitor(globalMonitor)
            self.globalMonitor = nil
        }
        if let localMonitor {
            NSEvent.removeMonitor(localMonitor)
            self.localMonitor = nil
        }
    }

    private static func isPlainEscape(_ event: NSEvent) -> Bool {
        guard event.keyCode == UInt16(kVK_Escape) else { return false }
        let mods = event.modifierFlags.intersection([.command, .option, .control, .shift])
        guard mods.isEmpty else { return false }
        if let cgEvent = event.cgEvent {
            // Never trip the kill switch on PolyCUA's own synthetic Escape events, while letting real HID and
            // remote desktop (VNC/Screen Sharing) Escape presses stop automation immediately.
            if cgEvent.getIntegerValueField(.eventSourceUserData) == InputTransport.syntheticEventUserData {
                return false
            }
            if cgEvent.getIntegerValueField(.eventSourceUnixProcessID)
                == Int64(ProcessInfo.processInfo.processIdentifier)
            {
                return false
            }
        }
        return true
    }
}

/// Resolves private CoreGraphics/SkyLight/HIServices symbols once via `dlsym` for window-stamped background input.
final class BackgroundSymbols: Sendable {
    typealias SetWindowLocation = @convention(c) (CGEvent, CGPoint) -> Void
    typealias PostEventRecordTo =
        @convention(c) (
            UnsafeMutablePointer<ProcessSerialNumber>, UnsafeMutablePointer<UInt8>
        ) -> Int32
    typealias GetProcessForPID = @convention(c) (pid_t, UnsafeMutablePointer<ProcessSerialNumber>) -> OSStatus
    typealias AXGetWindow = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError
    typealias AXGetActualPid = @convention(c) (AXUIElement, UnsafeMutablePointer<pid_t>) -> AXError

    static let shared = BackgroundSymbols()

    let setWindowLocation: SetWindowLocation?
    let postEventRecordTo: PostEventRecordTo?
    let getProcessForPID: GetProcessForPID?
    let axGetWindow: AXGetWindow?
    let axGetActualPid: AXGetActualPid?

    private init() {
        let skyLight = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY)
        let appServices = dlopen(
            "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices", RTLD_LAZY)
        let defaultHandle = UnsafeMutableRawPointer(bitPattern: -2)
        func load<T>(_ handle: UnsafeMutableRawPointer?, _ symbol: String, as type: T.Type) -> T? {
            guard let ptr = dlsym(handle, symbol) ?? dlsym(defaultHandle, symbol) else { return nil }
            return unsafeBitCast(ptr, to: type)
        }
        setWindowLocation = load(skyLight, "CGEventSetWindowLocation", as: SetWindowLocation.self)
        postEventRecordTo = load(skyLight, "SLPSPostEventRecordTo", as: PostEventRecordTo.self)
        getProcessForPID = load(appServices, "GetProcessForPID", as: GetProcessForPID.self)
        axGetWindow = load(appServices, "_AXUIElementGetWindow", as: AXGetWindow.self)
        axGetActualPid = load(appServices, "_AXUIElementGetActualPid", as: AXGetActualPid.self)
    }
}
