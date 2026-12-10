// Clean-room native macOS Computer Use (CUA) engine for Poly, run in PolyCUA, the helper app that uses computer use's
// Accessibility grant (macOS lists it as PolyCUA) and Screen Recording grant (macOS gives a helper's screen capture to the
// app it is inside, so it lists Poly). Provides live TCC permission checks that ask only at the
// person's act (`askForPermissions`, `openPermissions`), a default deny-list for security and password
// managers, deterministic diffed AXUIElement snapshots with `@eN` refs, scaled ScreenCaptureKit window previews,
// non-focus-stealing background input via CGEvent `postToPid`, and an active-only global Escape kill switch.
// Modeled on MIT-licensed `orca-computer-use-macos` patterns (BackgroundInputTransport, PermissionStatusSnapshot,
// StableElementIndexes, ScreenshotEncoding, AccessibilityWindowIdentity).
import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Darwin
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

/// Sendable wrapper for freshly decoded or freshly constructed JSON dictionaries crossing actor boundaries.
struct CuaPayload: @unchecked Sendable {
    let value: [String: Any]
}

enum CuaError: LocalizedError, Sendable {
    case deniedApp(String)
    case paused(String)
    case permissionDenied(String)
    case targetNotFound(String)
    case invalidArgument(String)
    case actionFailed(String)

    var errorDescription: String? {
        switch self {
        case .deniedApp(let message), .paused(let message), .permissionDenied(let message),
            .targetNotFound(let message), .invalidArgument(let message), .actionFailed(let message):
            return message
        }
    }
}

/// PolyCUA's live macOS TCC permissions, read without asking for them.
struct CuaPermissionsSnapshot: Sendable {
    let accessibility: Bool
    let screenRecording: Bool

    var dictionary: [String: Any] {
        ["accessibility": accessibility, "screenRecording": screenRecording]
    }
}

/// Live CUA session state pushed over the Unix socket subscriber channel (`CuaHost.swift`) and returned by `state`.
struct CuaStatusSnapshot: Sendable {
    let active: Bool
    let mode: String?
    let paused: Bool
    let pauseReason: String?
    let takenOver: Bool
    let killed: Bool
    let target: String?
    let lastAction: String?
    let startedAt: String?
    /// The process whose snapshot or act this session last ran, and its parents (`CuaHost.ancestry`); nil while idle.
    let driver: [Int]?
    let permissions: CuaPermissionsSnapshot
    let updatedAt: String?

    var dictionary: [String: Any] {
        [
            "active": active,
            "mode": mode ?? NSNull(),
            "paused": paused,
            "pauseReason": pauseReason ?? NSNull(),
            "takenOver": takenOver,
            "killed": killed,
            "target": target ?? NSNull(),
            "lastAction": lastAction ?? NSNull(),
            "startedAt": startedAt ?? NSNull(),
            "driver": driver ?? NSNull(),
            "permissions": permissions.dictionary,
            "updatedAt": updatedAt ?? NSNull(),
        ]
    }
}

/// Latest scaled preview frame cached for the Live CUA Viewer (`GET /api/cua/frame`).
struct CuaFrameSnapshot: Sendable {
    var image: String?
    var mime: String
    var width: Int
    var height: Int
    var target: String?
    var action: String?
    var at: String?

    static let empty = CuaFrameSnapshot(
        image: nil, mime: "image/jpeg", width: 0, height: 0, target: nil, action: nil, at: nil)

    var dictionary: [String: Any] {
        [
            "image": image ?? NSNull(),
            "mime": mime,
            "width": width,
            "height": height,
            "target": target ?? NSNull(),
            "action": action ?? NSNull(),
            "at": at ?? NSNull(),
        ]
    }
}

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
        "com.apple.securityagent",
        "com.apple.localauthentication.uiagent",
        "com.apple.authorizationhosthelper",
        "org.keepassxc.keepassxc",
        "com.dashlane.dashlanephonefinal",
        "com.lastpass.lastpass",
        "me.proton.pass.electron",
    ]

    private static let bundlePrefixes: [String] = [
        "com.1password.",
        "com.agilebits.onepassword",
        "com.bitwarden.",
        "com.apple.security.",
    ]

    private static let deniedNames: Set<String> = [
        "keychain access",
        "1password",
        "bitwarden",
        "keepassxc",
        "system settings",
        "system preferences",
        "securityagent",
        "passwords",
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

/// Thread-safe box wrapping a CoreFoundation `AXUIElement` reference for storage inside actor-isolated ref maps. Two boxes
/// are equal when they hold the same element of the app (`CFEqual`), so an element keeps its `@eN` across snapshots
/// while the app keeps it, wherever it moves, as Playwright keeps an element's `ref` (`aria-ref`) for its node.
private final class AXElementBox: @unchecked Sendable, Hashable {
    let element: AXUIElement
    init(_ element: AXUIElement) { self.element = element }

    static func == (lhs: AXElementBox, rhs: AXElementBox) -> Bool { CFEqual(lhs.element, rhs.element) }
    func hash(into hasher: inout Hasher) { hasher.combine(CFHash(element)) }
}

/// Screen Recording as PolyCUA can use it now. macOS's preflight (`CGPreflightScreenCaptureAccess`) answers from what the
/// process read at its start, so a grant made while the helper runs would wait for a restart of it; ScreenCaptureKit asks
/// macOS afresh. So, as Peekaboo does (`PermissionsService.checkScreenRecordingPermissionLive`,
/// `ScreenRecordingPermissionChecker`), once the person has asked for it (`askForPermissions`), never before, since the
/// probe may itself ask, the helper probes ScreenCaptureKit, and a grant once seen holds for the helper's life.
final class ScreenRecordingGrant: @unchecked Sendable {
    static let shared = ScreenRecordingGrant()
    private let lock = NSLock()
    private var seen = false
    private var asked = false

    /// Granted, by the preflight or a probe already made; asks nothing.
    var granted: Bool {
        if lock.withLock({ seen }) { return true }
        guard CGPreflightScreenCaptureAccess() else { return false }
        lock.withLock { seen = true }
        return true
    }

    func markAsked() { lock.withLock { asked = true } }

    /// Granted, probing ScreenCaptureKit where the person has asked and the preflight still says no.
    func probe() async -> Bool {
        if granted { return true }
        guard lock.withLock({ asked }) else { return false }
        guard (try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)) != nil else {
            return false
        }
        lock.withLock { seen = true }
        return true
    }
}

private struct RefTarget: Sendable {
    let ref: String
    let pid: pid_t
    let windowId: CGWindowID
    let windowTitle: String
    let windowFrame: CGRect
    let frame: CGRect
    let role: String
    let title: String
    let isSecure: Bool
    let element: AXElementBox
}

private struct RunningAppInfo: Sendable {
    let pid: pid_t
    let bundleId: String
    let name: String
    let active: Bool
    let hidden: Bool
}

private struct WindowRecord: Sendable {
    let windowId: CGWindowID
    let pid: pid_t
    let title: String
    let frame: CGRect
}

private struct SnapshotElementData: Sendable {
    let key: String
    let role: String
    let title: String
    let value: String
    let placeholder: String
    let enabled: Bool
    let focused: Bool
    let frame: CGRect
    let isSecure: Bool
    let element: AXElementBox
}

private struct WindowSnapshotCache: Sendable {
    /// Each element's index by the element itself, and, for one the app made anew, by its role, title and place among
    /// those alike (`SnapshotElementData.key`), never by its position, which a scroll changes.
    var indexByElement: [AXElementBox: Int]
    var indexByKey: [String: Int]
    var nextIndex: Int
    var linesByRef: [String: String]
    var lastTouched: UInt64
}

/// Installs local and global Escape key monitors only while a CUA desktop session is actively executing.
@MainActor
private final class EscapeKillMonitor {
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
        return mods.isEmpty
    }
}

/// Resolves private CoreGraphics/SkyLight/HIServices symbols once via `dlsym` for window-stamped background input.
private final class BackgroundSymbols: Sendable {
    typealias SetWindowLocation = @convention(c) (CGEvent, CGPoint) -> Void
    typealias PostEventRecordTo =
        @convention(c) (
            UnsafeMutablePointer<ProcessSerialNumber>, UnsafeMutablePointer<UInt8>
        ) -> Int32
    typealias GetProcessForPID = @convention(c) (pid_t, UnsafeMutablePointer<ProcessSerialNumber>) -> OSStatus
    typealias AXGetWindow = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError

    static let shared = BackgroundSymbols()

    let setWindowLocation: SetWindowLocation?
    let postEventRecordTo: PostEventRecordTo?
    let getProcessForPID: GetProcessForPID?
    let axGetWindow: AXGetWindow?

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
    }
}

/// Non-focus-stealing background event delivery via `CGEvent.postToPid` with window stamping.
/// Uses cooperative `Task.sleep` pauses instead of blocking `usleep()` so Swift's cooperative thread pool never stalls.
private enum BackgroundInput {
    struct Target: Sendable {
        let pid: pid_t
        let windowId: CGWindowID
        let windowFrame: CGRect
    }

    private struct KeyStep: Sendable {
        let keyCode: CGKeyCode
        let keyDown: Bool
        let flagsRaw: UInt64
    }

    /// Awaited before each character typed and before each click or key chord; throws once the person has paused,
    /// taken over or stopped computer use, or the request was cancelled (`CuaEngine.ensureRunning`), so nothing more is
    /// posted after that. A press and its release are never split, so no key or button is left held down in the target.
    typealias Checkpoint = @Sendable () async throws -> Void

    private static let pressPauseNanos: UInt64 = 28_000_000
    private static let typePauseNanos: UInt64 = 6_000_000
    private static let keyPauseNanos: UInt64 = 8_000_000
    private static let focusPauseNanos: UInt64 = 18_000_000
    private static let settlePauseNanos: UInt64 = 40_000_000
    private static let windowIDField = CGEventField(rawValue: 51)!

    static func click(
        target: Target,
        at point: CGPoint,
        button: CGMouseButton,
        clickCount: Int,
        flags: CGEventFlags,
        needsKeyScope: Bool,
        checkpoint: @escaping Checkpoint
    ) async throws {
        let downType: CGEventType =
            switch button {
            case .right: .rightMouseDown
            case .center: .otherMouseDown
            default: .leftMouseDown
            }
        let upType: CGEventType =
            switch button {
            case .right: .rightMouseUp
            case .center: .otherMouseUp
            default: .leftMouseUp
            }
        let deliver: () async throws -> Void = {
            // A click, or a double-click, is one gesture: posted whole, so a stop never turns it into a single click.
            try await checkpoint()
            for state in 1...max(1, min(clickCount, 3)) {
                try postMouseEvent(
                    downType, target: target, at: point, button: button, clickState: Int64(state), flags: flags)
                try? await Task.sleep(nanoseconds: pressPauseNanos)
                try postMouseEvent(
                    upType, target: target, at: point, button: button, clickState: Int64(state), flags: flags)
                try? await Task.sleep(nanoseconds: pressPauseNanos)
            }
        }
        if needsKeyScope {
            try await withTemporaryKeyScope(target, deliver)
        } else {
            try await deliver()
        }
    }

    static func typeText(_ text: String, target: Target, checkpoint: Checkpoint) async throws {
        let chunks = text.map { Array(String($0).utf16) }
        try await withTemporaryKeyScope(target) {
            for utf16 in chunks {
                try await checkpoint()
                try postUnicodeKey(utf16: utf16, keyDown: true, pid: target.pid)
                try? await Task.sleep(nanoseconds: typePauseNanos)
                try postUnicodeKey(utf16: nil, keyDown: false, pid: target.pid)
                try? await Task.sleep(nanoseconds: typePauseNanos)
            }
        }
    }

    static func pressKey(
        named keyName: String, modifierNames: [String], target: Target, checkpoint: Checkpoint
    ) async throws {
        guard let keyCode = Self.keyCode(for: keyName) else {
            throw CuaError.invalidArgument("Unsupported key name: \(keyName).")
        }
        var modifiers: [(keyCode: CGKeyCode, flag: CGEventFlags)] = []
        for raw in modifierNames {
            switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
            case "cmd", "command", "meta":
                modifiers.append((CGKeyCode(kVK_Command), .maskCommand))
            case "shift":
                modifiers.append((CGKeyCode(kVK_Shift), .maskShift))
            case "opt", "option", "alt":
                modifiers.append((CGKeyCode(kVK_Option), .maskAlternate))
            case "ctrl", "control":
                modifiers.append((CGKeyCode(kVK_Control), .maskControl))
            default:
                throw CuaError.invalidArgument("Unsupported modifier: \(raw).")
            }
        }
        var steps: [KeyStep] = []
        var activeFlags = CGEventFlags()
        for mod in modifiers {
            activeFlags.insert(mod.flag)
            steps.append(KeyStep(keyCode: mod.keyCode, keyDown: true, flagsRaw: activeFlags.rawValue))
        }
        steps.append(KeyStep(keyCode: keyCode, keyDown: true, flagsRaw: activeFlags.rawValue))
        steps.append(KeyStep(keyCode: keyCode, keyDown: false, flagsRaw: activeFlags.rawValue))
        for mod in modifiers.reversed() {
            activeFlags.remove(mod.flag)
            steps.append(KeyStep(keyCode: mod.keyCode, keyDown: false, flagsRaw: activeFlags.rawValue))
        }
        try await withTemporaryKeyScope(target) {
            // A chord is posted whole: a stop inside it would leave a modifier held down.
            try await checkpoint()
            for step in steps {
                try postKeyStep(step, pid: target.pid)
                try? await Task.sleep(nanoseconds: keyPauseNanos)
            }
        }
    }

    static func scroll(target: Target, at point: CGPoint, deltaY: Int32, deltaX: Int32) throws {
        guard
            let event = CGEvent(
                scrollWheelEvent2Source: nil, units: .line, wheelCount: 2, wheel1: deltaY, wheel2: deltaX, wheel3: 0)
        else { throw CuaError.actionFailed("Could not create scroll wheel event.") }
        stamp(event, target: target, at: point)
        event.postToPid(target.pid)
    }

    private static func postMouseEvent(
        _ type: CGEventType,
        target: Target,
        at point: CGPoint,
        button: CGMouseButton,
        clickState: Int64,
        flags: CGEventFlags
    ) throws {
        let event = try makeMouseEvent(
            type, target: target, at: point, button: button, clickState: clickState, flags: flags)
        event.postToPid(target.pid)
    }

    private static func postUnicodeKey(utf16: [UInt16]?, keyDown: Bool, pid: pid_t) throws {
        guard let event = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: keyDown) else {
            throw CuaError.actionFailed("Could not create keyboard event.")
        }
        // Set Unicode string on key-down only to avoid duplicate insertion in Chromium/Electron apps.
        if keyDown, var chars = utf16 {
            event.keyboardSetUnicodeString(stringLength: chars.count, unicodeString: &chars)
        }
        event.postToPid(pid)
    }

    private static func postKeyStep(_ step: KeyStep, pid: pid_t) throws {
        guard let event = CGEvent(keyboardEventSource: nil, virtualKey: step.keyCode, keyDown: step.keyDown) else {
            throw CuaError.actionFailed("Could not create key chord event.")
        }
        event.flags = CGEventFlags(rawValue: step.flagsRaw)
        event.postToPid(pid)
    }

    private static func makeMouseEvent(
        _ type: CGEventType,
        target: Target,
        at point: CGPoint,
        button: CGMouseButton,
        clickState: Int64,
        flags: CGEventFlags
    ) throws -> CGEvent {
        guard
            let event = CGEvent(
                mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: button)
        else { throw CuaError.actionFailed("Could not create mouse event.") }
        event.flags = flags
        event.setIntegerValueField(.mouseEventClickState, value: clickState)
        stamp(event, target: target, at: point)
        return event
    }

    private static func stamp(_ event: CGEvent, target: Target, at point: CGPoint) {
        event.location = point
        event.setIntegerValueField(windowIDField, value: Int64(target.windowId))
        if let setWindowLocation = BackgroundSymbols.shared.setWindowLocation {
            let local = CGPoint(x: point.x - target.windowFrame.minX, y: point.y - target.windowFrame.minY)
            setWindowLocation(event, local)
        }
    }

    /// Sends focus-without-raise / makeKey records to an inactive window for the duration of key/WebKit delivery,
    /// falling back to plain `postToPid` if SkyLight symbols are unavailable. Never activates or raises the app.
    private static func withTemporaryKeyScope(_ target: Target, _ body: () async throws -> Void) async throws {
        let symbols = BackgroundSymbols.shared
        guard let getPSN = symbols.getProcessForPID, let postRecord = symbols.postEventRecordTo else {
            try await body()
            return
        }
        var psn = ProcessSerialNumber()
        guard getPSN(target.pid, &psn) == noErr else {
            try await body()
            return
        }
        let isFrontmost = await MainActor.run { NSRunningApplication(processIdentifier: target.pid)?.isActive == true }
        if isFrontmost {
            try await body()
            return
        }
        var focus = makeFocusRecord(windowId: target.windowId, focus: true)
        var makeKey1 = makeKeyWindowRecord(windowId: target.windowId, kind: 0x01)
        var makeKey2 = makeKeyWindowRecord(windowId: target.windowId, kind: 0x02)
        var defocus = makeFocusRecord(windowId: target.windowId, focus: false)
        let focused = postRecord(&psn, &focus) == noErr
        if focused {
            try? await Task.sleep(nanoseconds: focusPauseNanos)
            _ = postRecord(&psn, &makeKey1)
            _ = postRecord(&psn, &makeKey2)
            try? await Task.sleep(nanoseconds: settlePauseNanos)
        }
        do {
            try await body()
        } catch {
            if focused {
                try? await Task.sleep(nanoseconds: settlePauseNanos)
                _ = postRecord(&psn, &defocus)
            }
            throw error
        }
        if focused {
            try? await Task.sleep(nanoseconds: settlePauseNanos)
            _ = postRecord(&psn, &defocus)
        }
    }

    private static func makeFocusRecord(windowId: CGWindowID, focus: Bool) -> [UInt8] {
        var bytes = [UInt8](repeating: 0, count: 0xF8)
        bytes[0x04] = 0xF8
        bytes[0x08] = 0x0D
        writeWindowId(windowId, into: &bytes)
        bytes[0x8A] = focus ? 0x01 : 0x02
        return bytes
    }

    private static func makeKeyWindowRecord(windowId: CGWindowID, kind: UInt8) -> [UInt8] {
        var bytes = [UInt8](repeating: 0, count: 0xF8)
        bytes[0x04] = 0xF8
        bytes[0x08] = kind
        bytes[0x3A] = 0x10
        writeWindowId(windowId, into: &bytes)
        for idx in 0x20..<0x30 { bytes[idx] = 0xFF }
        return bytes
    }

    private static func writeWindowId(_ windowId: CGWindowID, into bytes: inout [UInt8]) {
        withUnsafeBytes(of: windowId.littleEndian) { raw in
            for (offset, byte) in raw.enumerated() { bytes[0x3C + offset] = byte }
        }
    }

    private static let namedKeyCodes: [String: CGKeyCode] = [
        "return": CGKeyCode(kVK_Return), "enter": CGKeyCode(kVK_Return),
        "tab": CGKeyCode(kVK_Tab), "space": CGKeyCode(kVK_Space),
        "delete": CGKeyCode(kVK_Delete), "backspace": CGKeyCode(kVK_Delete),
        "forwarddelete": CGKeyCode(kVK_ForwardDelete),
        "escape": CGKeyCode(kVK_Escape), "esc": CGKeyCode(kVK_Escape),
        "left": CGKeyCode(kVK_LeftArrow), "right": CGKeyCode(kVK_RightArrow),
        "down": CGKeyCode(kVK_DownArrow), "up": CGKeyCode(kVK_UpArrow),
        "home": CGKeyCode(kVK_Home), "end": CGKeyCode(kVK_End),
        "pageup": CGKeyCode(kVK_PageUp), "pagedown": CGKeyCode(kVK_PageDown),
        "a": CGKeyCode(kVK_ANSI_A), "b": CGKeyCode(kVK_ANSI_B), "c": CGKeyCode(kVK_ANSI_C),
        "d": CGKeyCode(kVK_ANSI_D), "e": CGKeyCode(kVK_ANSI_E), "f": CGKeyCode(kVK_ANSI_F),
        "g": CGKeyCode(kVK_ANSI_G), "h": CGKeyCode(kVK_ANSI_H), "i": CGKeyCode(kVK_ANSI_I),
        "j": CGKeyCode(kVK_ANSI_J), "k": CGKeyCode(kVK_ANSI_K), "l": CGKeyCode(kVK_ANSI_L),
        "m": CGKeyCode(kVK_ANSI_M), "n": CGKeyCode(kVK_ANSI_N), "o": CGKeyCode(kVK_ANSI_O),
        "p": CGKeyCode(kVK_ANSI_P), "q": CGKeyCode(kVK_ANSI_Q), "r": CGKeyCode(kVK_ANSI_R),
        "s": CGKeyCode(kVK_ANSI_S), "t": CGKeyCode(kVK_ANSI_T), "u": CGKeyCode(kVK_ANSI_U),
        "v": CGKeyCode(kVK_ANSI_V), "w": CGKeyCode(kVK_ANSI_W), "x": CGKeyCode(kVK_ANSI_X),
        "y": CGKeyCode(kVK_ANSI_Y), "z": CGKeyCode(kVK_ANSI_Z),
        "0": CGKeyCode(kVK_ANSI_0), "1": CGKeyCode(kVK_ANSI_1), "2": CGKeyCode(kVK_ANSI_2),
        "3": CGKeyCode(kVK_ANSI_3), "4": CGKeyCode(kVK_ANSI_4), "5": CGKeyCode(kVK_ANSI_5),
        "6": CGKeyCode(kVK_ANSI_6), "7": CGKeyCode(kVK_ANSI_7), "8": CGKeyCode(kVK_ANSI_8),
        "9": CGKeyCode(kVK_ANSI_9),
        "-": CGKeyCode(kVK_ANSI_Minus), "=": CGKeyCode(kVK_ANSI_Equal),
        "[": CGKeyCode(kVK_ANSI_LeftBracket), "]": CGKeyCode(kVK_ANSI_RightBracket),
        ";": CGKeyCode(kVK_ANSI_Semicolon), "'": CGKeyCode(kVK_ANSI_Quote),
        ",": CGKeyCode(kVK_ANSI_Comma), ".": CGKeyCode(kVK_ANSI_Period),
        "/": CGKeyCode(kVK_ANSI_Slash), "\\": CGKeyCode(kVK_ANSI_Backslash),
        "`": CGKeyCode(kVK_ANSI_Grave),
        "f1": CGKeyCode(kVK_F1), "f2": CGKeyCode(kVK_F2), "f3": CGKeyCode(kVK_F3),
        "f4": CGKeyCode(kVK_F4), "f5": CGKeyCode(kVK_F5), "f6": CGKeyCode(kVK_F6),
        "f7": CGKeyCode(kVK_F7), "f8": CGKeyCode(kVK_F8), "f9": CGKeyCode(kVK_F9),
        "f10": CGKeyCode(kVK_F10), "f11": CGKeyCode(kVK_F11), "f12": CGKeyCode(kVK_F12),
    ]

    private static func keyCode(for name: String) -> CGKeyCode? {
        namedKeyCodes[name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()]
    }
}

/// Core macOS CUA state and executor behind `CuaHost`'s Unix domain socket, in PolyCUA.
actor CuaEngine {
    private static let interactiveRoles: Set<String> = [
        "AXButton", "AXTextField", "AXTextArea", "AXSecureTextField", "AXSearchField",
        "AXPopUpButton", "AXComboBox", "AXCheckBox", "AXRadioButton", "AXMenuItem",
        "AXMenuBarItem", "AXLink", "AXTab", "AXSlider", "AXDisclosureTriangle",
        "AXStaticText", "AXHeading", "AXRow", "AXCell", "AXWebArea", "AXImage",
    ]

    private static let maxDepth = 16
    private static let maxVisitedNodes = 2_400
    private static let maxScreenshotEdge: CGFloat = 1280
    private static let maxScreenshotBytes = 750_000
    private static let maxCachedWindows = 64
    private static let autoIdleNanoseconds: UInt64 = 45_000_000_000

    private var active = false
    private var mode: String?
    private var paused = false
    private var takenOver = false
    private var killed = false
    private var pauseReason: String?
    private var targetLabel: String?
    private var targetPid: pid_t?
    private var lastAction: String?
    private var startedAt: String?
    /// See `CuaStatusSnapshot.driver`.
    private var driver: [Int]?
    private var updatedAt: String?
    private var lastFrame: CuaFrameSnapshot = .empty
    private var inFlightActions = 0
    private var autoIdleTask: Task<Void, Never>?
    private var cacheTouchSeq: UInt64 = 0
    private var onStatusChange: (@Sendable (CuaStatusSnapshot) -> Void)?

    /// Cached `@eN` refs from the most recent snapshot per target PID.
    private var refsByPid: [pid_t: [String: RefTarget]] = [:]
    /// Per-window stable ref history for deterministic numbering and snapshot diffing.
    private var snapshotCache: [String: WindowSnapshotCache] = [:]

    private let escapeMonitor: EscapeKillMonitor

    init() {
        escapeMonitor = MainActor.assumeIsolated { EscapeKillMonitor() }
    }

    func setOnStatusChange(_ handler: (@Sendable (CuaStatusSnapshot) -> Void)?) {
        onStatusChange = handler
    }

    // MARK: Dispatch

    /// `fromApp`: the request came from the engine that started this helper, which only Poly's page reaches (`CuaHost`);
    /// only then is `resume` honoured. `caller`: the requesting process and its parents (`CuaHost.ancestry`).
    func call(
        method: String, params: CuaPayload, fromApp: Bool = false, caller: [Int] = []
    ) async throws -> CuaPayload {
        CuaPayload(value: try await handle(method: method, params: params.value, fromApp: fromApp, caller: caller))
    }

    private func handle(
        method: String, params: [String: Any], fromApp: Bool, caller: [Int]
    ) async throws -> [String: Any] {
        switch method {
        case "permissions":
            return Self.readPermissions().dictionary
        case "openPermissions":
            let kind = (params["kind"] as? String) ?? "accessibility"
            try await openPermissions(kind: kind)
            notifyStatusChange()
            return ["ok": true, "kind": kind, "permissions": Self.readPermissions().dictionary]
        case "apps":
            return ["apps": await listApps()]
        case "snapshot":
            return try await snapshot(params: params, caller: caller)
        case "act":
            return try await act(params: params, caller: caller)
        case "state", "status":
            return statusDictionary()
        case "frame":
            return lastFrame.dictionary
        case "control":
            return try await control(params: params, fromApp: fromApp)
        default:
            throw CuaError.invalidArgument("Unknown CUA method: \(method).")
        }
    }

    func shutdown() async {
        autoIdleTask?.cancel()
        autoIdleTask = nil
        active = false
        mode = nil
        targetLabel = nil
        targetPid = nil
        startedAt = nil
        driver = nil
        await syncEscapeMonitor()
        notifyStatusChange()
    }

    // MARK: Permissions

    nonisolated static func readPermissions() -> CuaPermissionsSnapshot {
        CuaPermissionsSnapshot(
            accessibility: AXIsProcessTrusted(),
            screenRecording: ScreenRecordingGrant.shared.granted
        )
    }

    private var permissionWatch: Task<Void, Never>?

    /// After the person asked for a permission: each grant seen within 1.5 s and the status pushed (`notifyStatusChange`),
    /// so the card goes and capture starts with no restart of PolyCUA (`ScreenRecordingGrant`), for up to 10 minutes after
    /// the last ask, as Peekaboo's settings poll while they show what is missing.
    /// `screenAsked`: the person asked for Screen Recording, so its probe may run; asked for Accessibility alone, it never
    /// does, as it could ask macOS for Screen Recording unbidden (Peekaboo unlocks it only at that request).
    func watchPermissions(screenAsked: Bool) {
        if screenAsked { ScreenRecordingGrant.shared.markAsked() }
        permissionWatch?.cancel()
        permissionWatch = Task {
            var last = Self.readPermissions()
            for _ in 0..<400 {
                let screen = await ScreenRecordingGrant.shared.probe()
                let now = CuaPermissionsSnapshot(accessibility: AXIsProcessTrusted(), screenRecording: screen)
                if now.accessibility != last.accessibility || now.screenRecording != last.screenRecording {
                    notifyStatusChange()
                }
                last = now
                if now.accessibility, now.screenRecording { return }
                try? await Task.sleep(nanoseconds: 1_500_000_000)
                if Task.isCancelled { return }
            }
        }
    }

    /// Asks macOS for each permission PolyCUA lacks, never for one it has, which also lists it in its pane of Privacy &
    /// Security: Accessibility as PolyCUA, Screen Recording as Poly, the app PolyCUA is inside, to which macOS gives its
    /// screen capture. Only at the person's act: turning computer use on (`--ask`) or Open Settings (`openPermissions`).
    @MainActor
    static func askForPermissions(_ kinds: Set<String> = ["accessibility", "screenRecording"]) {
        // The option's name as a string: the framework's global for it is not concurrency-safe in Swift 6.
        if kinds.contains("accessibility"), !AXIsProcessTrusted() {
            _ = AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary)
        }
        if kinds.contains("screenRecording"), !ScreenRecordingGrant.shared.granted {
            _ = CGRequestScreenCaptureAccess()
        }
    }

    /// The permission's pane of Privacy & Security, asked for first so that the pane lists PolyCUA (Accessibility) or Poly
    /// (Screen Recording), as Orca opens Screen Recording's (`requestAndOpenSettings`).
    func openPermissions(kind: String) async throws {
        let urlString: String
        switch kind {
        case "accessibility":
            urlString = "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
        case "screenRecording":
            urlString = "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
        default:
            throw CuaError.invalidArgument("Choose accessibility or screenRecording.")
        }
        guard let url = URL(string: urlString) else {
            throw CuaError.actionFailed("Invalid System Settings URL.")
        }
        await MainActor.run {
            Self.askForPermissions([kind])
            _ = NSWorkspace.shared.open(url)
        }
        watchPermissions(screenAsked: kind == "screenRecording")
    }

    // MARK: State & Control

    func statusSnapshot() -> CuaStatusSnapshot {
        CuaStatusSnapshot(
            active: active,
            mode: mode,
            paused: paused,
            pauseReason: pauseReason,
            takenOver: takenOver,
            killed: killed,
            target: targetLabel,
            lastAction: lastAction,
            startedAt: startedAt,
            driver: driver,
            permissions: Self.readPermissions(),
            updatedAt: updatedAt
        )
    }

    func statusDictionary() -> [String: Any] {
        statusSnapshot().dictionary
    }

    private func notifyStatusChange() {
        onStatusChange?(statusSnapshot())
    }

    private func scheduleAutoIdleIfNeeded() {
        autoIdleTask?.cancel()
        autoIdleTask = nil
        guard active, !paused, !killed, inFlightActions == 0 else { return }
        autoIdleTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: Self.autoIdleNanoseconds)
            guard !Task.isCancelled, let self else { return }
            await self.handleAutoIdleTimeout()
        }
    }

    private func handleAutoIdleTimeout() async {
        guard active, !paused, !killed, inFlightActions == 0 else { return }
        autoIdleTask = nil
        active = false
        mode = nil
        targetLabel = nil
        targetPid = nil
        startedAt = nil
        driver = nil
        updatedAt = Self.isoNow()
        await syncEscapeMonitor()
        notifyStatusChange()
    }

    func control(params: [String: Any], fromApp: Bool) async throws -> [String: Any] {
        guard let action = params["action"] as? String else {
            throw CuaError.invalidArgument(
                "Control action is required (pause, resume, takeover, kill, open-permissions).")
        }
        let reason = (params["reason"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        switch action {
        case "pause":
            autoIdleTask?.cancel()
            autoIdleTask = nil
            paused = true
            pauseReason = (reason?.isEmpty == false ? reason : nil) ?? "Paused by user"
            updatedAt = Self.isoNow()
            await syncEscapeMonitor()
            notifyStatusChange()
        case "takeover":
            autoIdleTask?.cancel()
            autoIdleTask = nil
            paused = true
            takenOver = true
            pauseReason = (reason?.isEmpty == false ? reason : nil) ?? "Human takeover active"
            updatedAt = Self.isoNow()
            await syncEscapeMonitor()
            notifyStatusChange()
        case "resume":
            // A pause, a takeover or a stop is the person's, so only the person undoes it: any process of the user can
            // read the token, the agent being restrained among them, and stopping stays open to all.
            guard fromApp else {
                throw CuaError.permissionDenied(
                    "Refused: only the person at Poly's window can resume computer use.")
            }
            paused = false
            takenOver = false
            killed = false
            pauseReason = nil
            updatedAt = Self.isoNow()
            await syncEscapeMonitor()
            scheduleAutoIdleIfNeeded()
            notifyStatusChange()
        case "kill":
            autoIdleTask?.cancel()
            autoIdleTask = nil
            active = false
            mode = nil
            driver = nil
            paused = true
            takenOver = false
            killed = true
            pauseReason = (reason?.isEmpty == false ? reason : nil) ?? "Stopped by kill switch"
            updatedAt = Self.isoNow()
            await syncEscapeMonitor()
            notifyStatusChange()
        case "open-permissions":
            let kind = (params["kind"] as? String) ?? "accessibility"
            try await openPermissions(kind: kind)
            notifyStatusChange()
        default:
            throw CuaError.invalidArgument("Unknown control action: \(action).")
        }
        return statusDictionary()
    }

    private func triggerEscapeKillSwitch() async {
        guard active else { return }
        autoIdleTask?.cancel()
        autoIdleTask = nil
        active = false
        mode = nil
        driver = nil
        paused = true
        killed = true
        takenOver = false
        pauseReason = "Stopped by Esc kill switch"
        updatedAt = Self.isoNow()
        await syncEscapeMonitor()
        notifyStatusChange()
    }

    private func syncEscapeMonitor() async {
        let shouldMonitor = active && !paused && !killed
        let monitor = escapeMonitor
        await MainActor.run {
            monitor.setActive(shouldMonitor) { [weak self] in
                guard let self else { return }
                Task { await self.triggerEscapeKillSwitch() }
            }
        }
    }

    /// Throws once the request was cancelled (`CuaHost`, when its caller stopped waiting) or while the person has
    /// paused, taken over or stopped computer use. The actor is free at every `await` of a snapshot or an act, so a
    /// `control` from the socket or the Esc monitor's kill has run by the next call.
    private func ensureRunning(_ what: String) throws {
        try Task.checkCancellation()
        guard paused || takenOver || killed else { return }
        let why = pauseReason ?? (takenOver ? "Human takeover is active." : "CUA session is paused.")
        throw CuaError.paused("\(what): \(why)")
    }

    /// A snapshot or an act begins, unless the person has stopped computer use: checked here, before any `await`, so a
    /// stop that came during the caller's own awaits is never undone by marking the session active again. While active,
    /// the Esc kill switch listens, as an agent reads the screen as well as while it acts, until `endActivity`.
    private func beginActivity(_ refused: String, caller: [Int]) async throws {
        try ensureRunning(refused)
        if !active || startedAt == nil { startedAt = Self.isoNow() }
        if !caller.isEmpty { driver = caller }
        active = true
        mode = "desktop"
        updatedAt = Self.isoNow()
        autoIdleTask?.cancel()
        autoIdleTask = nil
        inFlightActions += 1
        await syncEscapeMonitor()
        notifyStatusChange()
    }

    private func endActivity() {
        inFlightActions = max(0, inFlightActions - 1)
        updatedAt = Self.isoNow()
        scheduleAutoIdleIfNeeded()
        notifyStatusChange()
    }

    private nonisolated static func isProcessAlive(_ pid: pid_t) -> Bool {
        kill(pid, 0) == 0 || errno != ESRCH
    }

    private func pruneDeadCaches() {
        let deadPids = refsByPid.keys.filter { !Self.isProcessAlive($0) }
        for pid in deadPids {
            refsByPid.removeValue(forKey: pid)
        }
        let deadKeys = snapshotCache.keys.filter { key in
            guard let pidText = key.split(separator: ":").first, let pid = pid_t(pidText) else { return true }
            return !Self.isProcessAlive(pid)
        }
        for key in deadKeys {
            snapshotCache.removeValue(forKey: key)
        }
        if snapshotCache.count > Self.maxCachedWindows {
            let overflow = snapshotCache.count - Self.maxCachedWindows
            let oldestKeys =
                snapshotCache
                .sorted { $0.value.lastTouched < $1.value.lastTouched }
                .prefix(overflow)
                .map(\.key)
            for key in oldestKeys {
                snapshotCache.removeValue(forKey: key)
            }
        }
    }

    // MARK: Running Apps

    func listApps() async -> [[String: Any]] {
        pruneDeadCaches()
        let apps = await Self.fetchRegularApps()
        let windows = Self.fetchOnScreenWindows()
        let windowsByPid = Dictionary(grouping: windows, by: \.pid)
        var rows: [[String: Any]] = []
        for app in apps {
            if CuaDenyList.refusalReason(bundleId: app.bundleId, name: app.name, pid: app.pid) != nil { continue }
            let appWindows = (windowsByPid[app.pid] ?? []).map { win -> [String: Any] in
                [
                    "windowId": Int(win.windowId),
                    "title": win.title,
                    "bounds": Self.rectDictionary(win.frame),
                ]
            }
            rows.append([
                "pid": Int(app.pid),
                "bundleId": app.bundleId,
                "name": app.name,
                "active": app.active,
                "hidden": app.hidden,
                "windows": appWindows,
            ])
        }
        rows.sort { lhs, rhs in
            let leftActive = lhs["active"] as? Bool ?? false
            let rightActive = rhs["active"] as? Bool ?? false
            if leftActive != rightActive { return leftActive }
            return (lhs["name"] as? String ?? "").localizedCaseInsensitiveCompare(rhs["name"] as? String ?? "")
                == .orderedAscending
        }
        return rows
    }

    // MARK: AX Snapshot & Optional ScreenCaptureKit Preview

    func snapshot(params: [String: Any], caller: [Int] = []) async throws -> [String: Any] {
        try ensureRunning("Snapshot refused")
        pruneDeadCaches()
        let app = try await resolveTargetApp(params: params)
        if let reason = CuaDenyList.refusalReason(bundleId: app.bundleId, name: app.name, pid: app.pid) {
            throw CuaError.deniedApp(reason)
        }
        guard AXIsProcessTrusted() else {
            throw CuaError.permissionDenied(
                "Accessibility permission is required. Allow PolyCUA in System Settings > Privacy & Security > Accessibility."
            )
        }
        try await beginActivity("Snapshot refused", caller: caller)
        defer { endActivity() }

        let includeScreenshot = (params["includeScreenshot"] as? Bool) ?? true
        let requestedMax = (params["maxElements"] as? NSNumber)?.intValue ?? 250
        let maxElements = max(20, min(requestedMax, 500))
        let pid = app.pid
        let appName = app.name
        let bundleId = app.bundleId
        let secureInputActive =
            CuaDenyList.isTerminalApp(bundleId: bundleId)
            ? await MainActor.run { IsSecureEventInputEnabled() }
            : false

        // Checked again after the awaits above, right before the window is read.
        try ensureRunning("Snapshot refused")
        let collected = try await Task.detached(priority: .userInitiated) {
            try Self.collectWindowSnapshot(
                pid: pid, appName: appName, bundleId: bundleId, maxElements: maxElements,
                secureInputActive: secureInputActive)
        }.value
        try ensureRunning("Snapshot stopped")

        // Stable `@eN` refs: an element keeps its index while the app keeps it (`AXElementBox`), and one the app made anew
        // takes the index of its like (role, title, place among those alike), never one by its position, which a scroll
        // changes. The tree is the elements' lines alone, no position unless asked (`boxes`), as Playwright MCP's
        // `browser_snapshot` gives its tree; what changed since this window's last snapshot is counted, not repeated.
        let boxes = (params["boxes"] as? Bool) ?? false
        let cacheKey = "\(pid):\(collected.windowId)"
        cacheTouchSeq &+= 1
        let touchSeq = cacheTouchSeq
        var cache =
            snapshotCache[cacheKey]
            ?? WindowSnapshotCache(
                indexByElement: [:], indexByKey: [:], nextIndex: 1, linesByRef: [:], lastTouched: touchSeq)
        var claimed = Set<Int>()
        var assignedIndices: [Int] = []
        var nextIndexByElement: [AXElementBox: Int] = [:]
        var nextIndexByKey: [String: Int] = [:]
        var alike: [String: Int] = [:]
        for item in collected.elements {
            let base = item.key
            let place = alike[base, default: 0]
            alike[base] = place + 1
            let key = "\(base)#\(place)"
            let index: Int
            if let known = cache.indexByElement[item.element], claimed.insert(known).inserted {
                index = known
            } else if let known = cache.indexByKey[key], claimed.insert(known).inserted {
                index = known
            } else {
                index = cache.nextIndex
                cache.nextIndex += 1
                claimed.insert(index)
            }
            assignedIndices.append(index)
            nextIndexByElement[item.element] = index
            nextIndexByKey[key] = index
        }

        var refMap: [String: RefTarget] = [:]
        var lines: [String] = []
        var currentLinesByRef: [String: String] = [:]
        var added = 0
        var changed = 0
        let hadPrevious = !cache.linesByRef.isEmpty

        for (offset, item) in collected.elements.enumerated() {
            let ref = "@e\(assignedIndices[offset])"
            refMap[ref] = RefTarget(
                ref: ref, pid: pid, windowId: collected.windowId, windowTitle: collected.windowTitle,
                windowFrame: collected.windowFrame, frame: item.frame, role: item.role, title: item.title,
                isSecure: item.isSecure, element: item.element)
            let line = Self.formatElementLine(ref: ref, item: item)
            lines.append(boxes ? "\(line) \(Self.boxText(item.frame))" : line)
            currentLinesByRef[ref] = line
            if hadPrevious, cache.linesByRef[ref] != line {
                if cache.linesByRef[ref] == nil { added += 1 } else { changed += 1 }
            }
        }
        let removed = hadPrevious ? cache.linesByRef.keys.filter { currentLinesByRef[$0] == nil }.count : 0

        cache.indexByElement = nextIndexByElement
        cache.indexByKey = nextIndexByKey
        cache.linesByRef = currentLinesByRef
        cache.lastTouched = touchSeq
        snapshotCache[cacheKey] = cache
        refsByPid[pid] = refMap
        pruneDeadCaches()

        let label = collected.windowTitle.isEmpty ? appName : "\(appName) — \(collected.windowTitle)"
        targetLabel = label
        targetPid = pid
        updatedAt = Self.isoNow()
        notifyStatusChange()

        var head =
            "\(appName) (\(bundleId.isEmpty ? "no bundle id" : bundleId), pid \(pid)) · window \(collected.windowId)"
        if !collected.windowTitle.isEmpty { head += " \"\(collected.windowTitle)\"" }
        head += " \(Self.boxText(collected.windowFrame)) · \(lines.count) elements"
        if hadPrevious {
            head += "\nSince this window's last snapshot: \(added) new, \(changed) changed, \(removed) gone; refs kept."
        }
        var response: [String: Any] = [
            "pid": Int(pid),
            "bundleId": bundleId,
            "appName": appName,
            "windowId": Int(collected.windowId),
            "windowTitle": collected.windowTitle,
            "windowBounds": Self.rectDictionary(collected.windowFrame),
            "elementCount": lines.count,
            "tree": lines.joined(separator: "\n"),
            "diff": ["hasPrevious": hadPrevious, "added": added, "changed": changed, "removed": removed],
            "text": ([head] + lines).joined(separator: "\n"),
        ]

        if includeScreenshot {
            if ScreenRecordingGrant.shared.granted {
                let captured = await Self.captureWindowJPEG(windowId: collected.windowId, bounds: collected.windowFrame)
                // A stop that came during the capture: the picture is neither kept nor given out.
                try ensureRunning("Snapshot stopped")
                if let encoded = captured {
                    let now = Self.isoNow()
                    lastFrame = CuaFrameSnapshot(
                        image: encoded.base64, mime: "image/jpeg", width: encoded.width, height: encoded.height,
                        target: label, action: lastAction ?? "Snapshot \(appName)", at: now)
                    response["screenshot"] = encoded.base64
                    response["screenshotMime"] = "image/jpeg"
                    response["screenshotWidth"] = encoded.width
                    response["screenshotHeight"] = encoded.height
                } else {
                    response["screenshot"] = NSNull()
                    response["screenshotError"] = "Could not capture window frame with ScreenCaptureKit."
                }
            } else {
                response["screenshot"] = NSNull()
                response["screenshotError"] =
                    "Screen Recording permission is not granted. Allow Poly in System Settings > Privacy & Security > "
                    + "Screen & System Audio Recording. AX snapshot succeeded without a visual preview."
            }
        }
        if let error = response["screenshotError"] as? String, let text = response["text"] as? String {
            response["text"] = "\(text)\n\(error)"
        }

        return response
    }

    // MARK: Background Non-Focus-Stealing Actions

    func act(params: [String: Any], caller: [Int] = []) async throws -> [String: Any] {
        try ensureRunning("Action refused")
        guard let action = (params["action"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
            !action.isEmpty
        else {
            throw CuaError.invalidArgument(
                "Specify an action: click, doubleClick, rightClick, press, setValue, type, key, or scroll.")
        }
        // A blocked chord is refused before anything else is read, whatever the app (`CuaDenyList.shortcutRefusal`).
        if action == "key", let key = params["key"] as? String,
            let refusal = CuaDenyList.shortcutRefusal(key: key, modifiers: (params["modifiers"] as? [String]) ?? [])
        {
            throw CuaError.deniedApp(refusal)
        }
        guard AXIsProcessTrusted() else {
            throw CuaError.permissionDenied(
                "Accessibility permission is required. Allow PolyCUA in System Settings > Privacy & Security > Accessibility."
            )
        }

        let app = try await resolveTargetApp(params: params)
        if let reason = CuaDenyList.refusalReason(bundleId: app.bundleId, name: app.name, pid: app.pid) {
            throw CuaError.deniedApp(reason)
        }

        // Terminal/iTerm security prompt guard before any synthetic input.
        if CuaDenyList.isTerminalApp(bundleId: app.bundleId) {
            let secureInput = await MainActor.run { IsSecureEventInputEnabled() }
            let windowTitle = Self.fetchOnScreenWindows().first(where: { $0.pid == app.pid })?.title
            if let refusal = CuaDenyList.terminalPromptRefusal(
                windowTitle: windowTitle, textSample: nil, secureInputActive: secureInput)
            {
                throw CuaError.deniedApp(refusal)
            }
        }

        let resolvedTarget = try resolveInputTarget(params: params, app: app)
        if let refEntry = resolvedTarget.refEntry, refEntry.isSecure, ["type", "key", "setValue"].contains(action) {
            throw CuaError.deniedApp("Refused: automated typing into secure password fields is blocked by default.")
        }
        if action == "press" || action == "setValue", resolvedTarget.refEntry == nil {
            throw CuaError.invalidArgument("\(action) acts on an element: give its ref from cua_snapshot.")
        }

        let label =
            resolvedTarget.windowTitle.isEmpty ? app.name : "\(app.name) — \(resolvedTarget.windowTitle)"
        targetLabel = label
        targetPid = app.pid
        let actionSummary = Self.describeAction(action: action, params: params, refEntry: resolvedTarget.refEntry)
        lastAction = actionSummary
        try await beginActivity("Action refused", caller: caller)
        defer { endActivity() }

        let inputTarget = BackgroundInput.Target(
            pid: app.pid, windowId: resolvedTarget.windowId, windowFrame: resolvedTarget.windowFrame)
        let point = resolvedTarget.point
        // The walk up the target's accessibility tree is off the actor, as a snapshot's is: an app that is slow to
        // answer must not hold up a `control` (a kill) meanwhile.
        let needsWebKitScope: Bool
        if let element = resolvedTarget.refEntry?.element {
            needsWebKitScope = await Task.detached(priority: .userInitiated) {
                Self.isNonChromiumWebKit(element.element)
            }.value
        } else {
            needsWebKitScope = false
        }
        let hasRefTarget = resolvedTarget.refEntry != nil
        let typeTextParam = params["text"] as? String
        let keyParam = params["key"] as? String
        let modifiersParam = (params["modifiers"] as? [String]) ?? []
        let deltaYParam = Int32((params["deltaY"] as? NSNumber)?.intValue ?? -3)
        let deltaXParam = Int32((params["deltaX"] as? NSNumber)?.intValue ?? 0)
        let checkpoint: BackgroundInput.Checkpoint = { try await self.ensureRunning("Action stopped") }

        // Re-check pause/kill state immediately before posting events; each gesture and character checks again.
        try ensureRunning("Action refused")
        switch action {
        case "click":
            try await BackgroundInput.click(
                target: inputTarget, at: point, button: .left, clickCount: 1, flags: [],
                needsKeyScope: needsWebKitScope, checkpoint: checkpoint)
        case "doubleClick":
            try await BackgroundInput.click(
                target: inputTarget, at: point, button: .left, clickCount: 2, flags: [],
                needsKeyScope: needsWebKitScope, checkpoint: checkpoint)
        case "rightClick":
            try await BackgroundInput.click(
                target: inputTarget, at: point, button: .right, clickCount: 1, flags: [],
                needsKeyScope: needsWebKitScope, checkpoint: checkpoint)
        case "type":
            guard let text = typeTextParam, !text.isEmpty else {
                throw CuaError.invalidArgument("Specify non-empty text for type action.")
            }
            if hasRefTarget {
                try await BackgroundInput.click(
                    target: inputTarget, at: point, button: .left, clickCount: 1, flags: [],
                    needsKeyScope: needsWebKitScope, checkpoint: checkpoint)
                try? await Task.sleep(nanoseconds: 25_000_000)
            }
            try await BackgroundInput.typeText(text, target: inputTarget, checkpoint: checkpoint)
        case "key":
            guard let key = keyParam, !key.isEmpty else {
                throw CuaError.invalidArgument("Specify key for key action.")
            }
            try await BackgroundInput.pressKey(
                named: key, modifierNames: modifiersParam, target: inputTarget, checkpoint: checkpoint)
        case "scroll":
            try BackgroundInput.scroll(target: inputTarget, at: point, deltaY: deltaYParam, deltaX: deltaXParam)
        case "press", "setValue":
            // The element's own accessibility action or value, no pointer or key, so it works on a control behind
            // another window, as Peekaboo's `action AXPress` and Orca's `set-value`; off the actor, as a snapshot's walk.
            guard let element = resolvedTarget.refEntry?.element else { break }
            let value = action == "setValue" ? ((params["value"] as? String) ?? typeTextParam) : nil
            if action == "setValue", value == nil {
                throw CuaError.invalidArgument("Specify value for setValue.")
            }
            try await Task.detached(priority: .userInitiated) {
                if let value {
                    try Self.setAXValue(element.element, value)
                } else {
                    try Self.pressAX(element.element)
                }
            }.value
        default:
            throw CuaError.invalidArgument("Unsupported action: \(action).")
        }

        // The preview after the act, for the Live Viewer: none is taken or kept once the person has stopped it.
        if !(paused || takenOver || killed), ScreenRecordingGrant.shared.granted,
            let encoded = await Self.captureWindowJPEG(
                windowId: resolvedTarget.windowId, bounds: resolvedTarget.windowFrame),
            !(paused || takenOver || killed)
        {
            lastFrame = CuaFrameSnapshot(
                image: encoded.base64, mime: "image/jpeg", width: encoded.width, height: encoded.height,
                target: label, action: actionSummary, at: Self.isoNow())
        }

        return [
            "ok": true,
            "pid": Int(app.pid),
            "appName": app.name,
            "windowId": Int(resolvedTarget.windowId),
            "action": action,
            "summary": actionSummary,
            "point": ["x": Int(point.x.rounded()), "y": Int(point.y.rounded())],
            "paused": paused,
        ]
    }

    // MARK: Target Resolution

    private func resolveTargetApp(params: [String: Any]) async throws -> RunningAppInfo {
        let apps = await Self.fetchRegularApps()
        if let pidNum = params["pid"] as? NSNumber {
            let pid = pid_t(pidNum.int32Value)
            if let found = apps.first(where: { $0.pid == pid }) { return found }
            let running = await MainActor.run { NSRunningApplication(processIdentifier: pid) }
            if let running {
                return RunningAppInfo(
                    pid: pid, bundleId: running.bundleIdentifier ?? "", name: running.localizedName ?? "PID \(pid)",
                    active: running.isActive, hidden: running.isHidden)
            }
            throw CuaError.targetNotFound("No running application found with pid \(pid).")
        }
        if let bundleId = (params["bundleId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
            !bundleId.isEmpty
        {
            if let found = apps.first(where: { $0.bundleId.caseInsensitiveCompare(bundleId) == .orderedSame }) {
                return found
            }
            throw CuaError.targetNotFound("No running application found with bundleId \(bundleId).")
        }
        if let lastPid = targetPid, let found = apps.first(where: { $0.pid == lastPid }) {
            return found
        }
        // No target named: the frontmost app the deny-list allows, as when this ran inside Poly, whose own window it
        // skipped; Poly, PolyCUA and the protected apps are passed over (`CuaDenyList.refusalReason`).
        let allowed = { (app: RunningAppInfo) in
            CuaDenyList.refusalReason(bundleId: app.bundleId, name: app.name, pid: app.pid) == nil
        }
        if let front = apps.first(where: { $0.active && allowed($0) }) { return front }
        if let any = apps.first(where: allowed) { return any }
        throw CuaError.targetNotFound("Specify a target pid or bundleId.")
    }

    private func resolveInputTarget(params: [String: Any], app: RunningAppInfo) throws -> (
        windowId: CGWindowID, windowFrame: CGRect, windowTitle: String, point: CGPoint, refEntry: RefTarget?
    ) {
        if let rawRef = (params["ref"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !rawRef.isEmpty {
            let normalized = rawRef.hasPrefix("@") ? rawRef : "@\(rawRef)"
            guard let entry = refsByPid[app.pid]?[normalized] else {
                throw CuaError.targetNotFound(
                    "Element ref \(normalized) not found for \(app.name). Run snapshot first to refresh element refs.")
            }
            let center = CGPoint(x: entry.frame.midX, y: entry.frame.midY)
            return (entry.windowId, entry.windowFrame, entry.windowTitle, center, entry)
        }

        let windows = Self.fetchOnScreenWindows().filter { $0.pid == app.pid }
        guard let window = windows.first else {
            throw CuaError.targetNotFound("No visible on-screen window found for \(app.name) (pid \(app.pid)).")
        }
        let xNum = (params["x"] as? NSNumber)?.doubleValue
        let yNum = (params["y"] as? NSNumber)?.doubleValue
        let point: CGPoint
        if let xNum, let yNum {
            point = CGPoint(x: xNum, y: yNum)
        } else {
            point = CGPoint(x: window.frame.midX, y: window.frame.midY)
        }
        return (window.windowId, window.frame, window.title, point, nil)
    }

    // MARK: AX Tree Collection (Off-Main-Thread)

    private struct CollectedSnapshot: Sendable {
        let windowId: CGWindowID
        let windowTitle: String
        let windowFrame: CGRect
        let elements: [SnapshotElementData]
    }

    private nonisolated static func collectWindowSnapshot(
        pid: pid_t, appName: String, bundleId: String, maxElements: Int, secureInputActive: Bool
    ) throws -> CollectedSnapshot {
        let appElement = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appElement, 2.0)
        // Enable manual accessibility for Chromium/Electron windows when supported.
        var settable: DarwinBoolean = false
        if AXUIElementIsAttributeSettable(appElement, "AXManualAccessibility" as CFString, &settable) == .success,
            settable.boolValue
        {
            _ = AXUIElementSetAttributeValue(appElement, "AXManualAccessibility" as CFString, kCFBooleanTrue)
        }

        let windows = fetchOnScreenWindows().filter { $0.pid == pid }
        let axWindow = primaryAXWindow(of: appElement)
        let windowTitle =
            (axWindow.flatMap { axString($0, kAXTitleAttribute) })
            ?? windows.first?.title
            ?? ""

        let axFrame = axWindow.flatMap { axFrame(of: $0) }
        let axWindowId = axWindow.flatMap { axWindowID(of: $0) }
        let matchedCGWindow =
            windows.first(where: { win in axWindowId.map { win.windowId == $0 } ?? false })
            ?? windows.first
        guard let windowId = axWindowId ?? matchedCGWindow?.windowId else {
            throw CuaError.targetNotFound("No accessible window found for \(appName) (pid \(pid)).")
        }
        let windowFrame = axFrame ?? matchedCGWindow?.frame ?? .zero

        if CuaDenyList.isTerminalApp(bundleId: bundleId) {
            if let refusal = CuaDenyList.terminalPromptRefusal(
                windowTitle: windowTitle, textSample: nil, secureInputActive: secureInputActive)
            {
                throw CuaError.deniedApp(refusal)
            }
        }

        var collected: [SnapshotElementData] = []
        var visited = 0
        if let root = axWindow {
            walkAX(
                element: root, depth: 0, maxElements: maxElements, visited: &visited, results: &collected,
                isTerminal: CuaDenyList.isTerminalApp(bundleId: bundleId), windowTitle: windowTitle)
        }

        if CuaDenyList.isTerminalApp(bundleId: bundleId) {
            if collected.contains(where: { $0.isSecure }) {
                throw CuaError.deniedApp(
                    "Refused: Terminal/iTerm contains a secure password input protected by Poly's deny-list.")
            }
            let sample = collected.prefix(20).map { "\($0.title) \($0.value)" }.joined(separator: "\n")
            if let refusal = CuaDenyList.terminalPromptRefusal(
                windowTitle: windowTitle, textSample: sample, secureInputActive: secureInputActive)
            {
                throw CuaError.deniedApp(refusal)
            }
        }

        return CollectedSnapshot(
            windowId: windowId, windowTitle: windowTitle, windowFrame: windowFrame, elements: collected)
    }

    private nonisolated static func walkAX(
        element: AXUIElement,
        depth: Int,
        maxElements: Int,
        visited: inout Int,
        results: inout [SnapshotElementData],
        isTerminal: Bool,
        windowTitle: String
    ) {
        guard depth <= maxDepth, visited < maxVisitedNodes, results.count < maxElements else { return }
        visited += 1

        let role = axString(element, kAXRoleAttribute) ?? ""
        let subrole = axString(element, kAXSubroleAttribute) ?? ""
        let isSecure = role == "AXSecureTextField" || subrole == "AXSecureTextField"
        let title =
            cleanText(axString(element, kAXTitleAttribute))
            ?? cleanText(axString(element, kAXDescriptionAttribute))
            ?? ""
        let rawValue = isSecure ? "[redacted]" : (cleanText(axValueString(element)) ?? "")
        let placeholder = cleanText(axString(element, kAXPlaceholderValueAttribute)) ?? ""
        let enabled = axBool(element, kAXEnabledAttribute) ?? true
        let focused = axBool(element, kAXFocusedAttribute) ?? false
        let frame = axFrame(of: element) ?? .zero

        let hasGeometry = frame.width >= 2 && frame.height >= 2
        let hasText = !title.isEmpty || !rawValue.isEmpty || !placeholder.isEmpty
        if interactiveRoles.contains(role), hasGeometry, role != "AXStaticText" || hasText {
            let key = "\(role)|\(subrole)|\(title.prefix(60))"
            results.append(
                SnapshotElementData(
                    key: key, role: role, title: String(title.prefix(120)), value: String(rawValue.prefix(160)),
                    placeholder: String(placeholder.prefix(80)), enabled: enabled, focused: focused, frame: frame,
                    isSecure: isSecure, element: AXElementBox(element)))
        }

        // Compact controls with labels don't need redundant child text traversal.
        if role == "AXButton" || role == "AXMenuItem" || role == "AXCheckBox" || role == "AXTab", !title.isEmpty {
            return
        }

        var childrenRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &childrenRef) == .success,
            let children = childrenRef as? [AXUIElement]
        else { return }
        for child in children {
            if results.count >= maxElements || visited >= maxVisitedNodes { break }
            walkAX(
                element: child, depth: depth + 1, maxElements: maxElements, visited: &visited, results: &results,
                isTerminal: isTerminal, windowTitle: windowTitle)
        }
    }

    private nonisolated static func primaryAXWindow(of appElement: AXUIElement) -> AXUIElement? {
        for attr in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] {
            var ref: CFTypeRef?
            if AXUIElementCopyAttributeValue(appElement, attr as CFString, &ref) == .success,
                let ref, CFGetTypeID(ref) == AXUIElementGetTypeID()
            {
                return (ref as! AXUIElement)
            }
        }
        var listRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(appElement, kAXWindowsAttribute as CFString, &listRef) == .success,
            let list = listRef as? [AXUIElement], let first = list.first
        {
            return first
        }
        return nil
    }

    private nonisolated static func axWindowID(of element: AXUIElement) -> CGWindowID? {
        if let getWindow = BackgroundSymbols.shared.axGetWindow {
            var wid: CGWindowID = 0
            if getWindow(element, &wid) == .success, wid != 0 { return wid }
        }
        var value: CFTypeRef?
        if AXUIElementCopyAttributeValue(element, "AXWindowNumber" as CFString, &value) == .success,
            let num = value as? NSNumber, let wid = CGWindowID(exactly: num.doubleValue), wid != 0
        {
            return wid
        }
        return nil
    }

    private nonisolated static func isNonChromiumWebKit(_ element: AXUIElement) -> Bool {
        var current: AXUIElement? = element
        for _ in 0..<32 {
            guard let node = current else { return false }
            let role = axString(node, kAXRoleAttribute)
            if role == "AXWebArea" {
                var names: CFArray?
                if AXUIElementCopyAttributeNames(node, &names) == .success, let list = names as? [String],
                    list.contains("ChromeAXNodeId")
                {
                    return false
                }
                return true
            }
            if role == kAXWindowRole { return false }
            var parentRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(node, kAXParentAttribute as CFString, &parentRef) == .success,
                let parentRef, CFGetTypeID(parentRef) == AXUIElementGetTypeID()
            {
                current = (parentRef as! AXUIElement)
            } else {
                return false
            }
        }
        return false
    }

    private nonisolated static func axString(_ element: AXUIElement, _ attribute: String) -> String? {
        var ref: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &ref) == .success else { return nil }
        return ref as? String
    }

    private nonisolated static func axValueString(_ element: AXUIElement) -> String? {
        var ref: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXValueAttribute as CFString, &ref) == .success, let ref else {
            return nil
        }
        if let text = ref as? String { return text }
        if let num = ref as? NSNumber { return num.stringValue }
        return nil
    }

    private nonisolated static func axBool(_ element: AXUIElement, _ attribute: String) -> Bool? {
        var ref: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute as CFString, &ref) == .success else { return nil }
        return (ref as? NSNumber)?.boolValue
    }

    private nonisolated static func axFrame(of element: AXUIElement) -> CGRect? {
        var posRef: CFTypeRef?
        var sizeRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &posRef) == .success,
            AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &sizeRef) == .success,
            let posRef, let sizeRef,
            CFGetTypeID(posRef) == AXValueGetTypeID(), CFGetTypeID(sizeRef) == AXValueGetTypeID()
        else { return nil }
        var point = CGPoint.zero
        var size = CGSize.zero
        guard AXValueGetValue(posRef as! AXValue, .cgPoint, &point),
            AXValueGetValue(sizeRef as! AXValue, .cgSize, &size)
        else { return nil }
        return CGRect(origin: point, size: size)
    }

    // MARK: ScreenCaptureKit Window Capture

    private struct EncodedPreview: Sendable {
        let base64: String
        let width: Int
        let height: Int
    }

    private nonisolated static func captureWindowJPEG(windowId: CGWindowID, bounds: CGRect) async -> EncodedPreview? {
        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            guard let scWindow = content.windows.first(where: { $0.windowID == windowId }) else { return nil }
            let filter = SCContentFilter(desktopIndependentWindow: scWindow)
            let config = SCStreamConfiguration()
            let sourceWidth = max(bounds.width, scWindow.frame.width, 1)
            let sourceHeight = max(bounds.height, scWindow.frame.height, 1)
            let edge = max(sourceWidth, sourceHeight)
            let scale = edge > maxScreenshotEdge ? (maxScreenshotEdge / edge) : 1.0
            config.width = max(1, Int((sourceWidth * scale).rounded()))
            config.height = max(1, Int((sourceHeight * scale).rounded()))
            config.scalesToFit = true
            config.preservesAspectRatio = true
            config.showsCursor = false
            config.ignoreShadowsSingleWindow = true
            config.ignoreGlobalClipSingleWindow = true
            let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
            return encodeJPEG(image)
        } catch {
            return nil
        }
    }

    private nonisolated static func encodeJPEG(_ image: CGImage) -> EncodedPreview? {
        var scale: CGFloat = 1.0
        let edge = CGFloat(max(image.width, image.height, 1))
        if edge > maxScreenshotEdge { scale = maxScreenshotEdge / edge }
        var best: EncodedPreview?
        for _ in 0..<4 {
            let width = max(1, Int((CGFloat(image.width) * scale).rounded()))
            let height = max(1, Int((CGFloat(image.height) * scale).rounded()))
            guard
                let context = CGContext(
                    data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0,
                    space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)
            else { return best }
            let rect = CGRect(x: 0, y: 0, width: width, height: height)
            context.setFillColor(CGColor(gray: 1, alpha: 1))
            context.fill(rect)
            context.interpolationQuality = .medium
            context.draw(image, in: rect)
            guard let flattened = context.makeImage() else { return best }
            let data = NSMutableData()
            guard
                let dest = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil)
            else { return best }
            let props: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: 0.78]
            CGImageDestinationAddImage(dest, flattened, props as CFDictionary)
            guard CGImageDestinationFinalize(dest) else { return best }
            let raw = data as Data
            best = EncodedPreview(base64: raw.base64EncodedString(), width: width, height: height)
            if raw.count <= maxScreenshotBytes { return best }
            scale *= 0.8
        }
        return best
    }

    // MARK: System Enumeration & Formatting

    private static func fetchRegularApps() async -> [RunningAppInfo] {
        await MainActor.run {
            NSWorkspace.shared.runningApplications
                .filter { $0.activationPolicy == .regular }
                .map { app in
                    RunningAppInfo(
                        pid: app.processIdentifier,
                        bundleId: app.bundleIdentifier ?? "",
                        name: app.localizedName ?? "App \(app.processIdentifier)",
                        active: app.isActive,
                        hidden: app.isHidden)
                }
        }
    }

    private nonisolated static func fetchOnScreenWindows() -> [WindowRecord] {
        let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
        guard let list = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else { return [] }
        var out: [WindowRecord] = []
        for entry in list {
            let layer = (entry[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
            guard layer == 0 else { continue }
            guard let wid = (entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
                let pid = (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                let boundsDict = entry[kCGWindowBounds as String] as? NSDictionary,
                let rect = CGRect(dictionaryRepresentation: boundsDict),
                rect.width >= 20, rect.height >= 20
            else { continue }
            let title = (entry[kCGWindowName as String] as? String) ?? ""
            out.append(WindowRecord(windowId: wid, pid: pid, title: title, frame: rect))
        }
        return out
    }

    /// `AXPress` where the element offers it (Orca's `performAction`); an app slow to answer is not pressed twice.
    private nonisolated static func pressAX(_ element: AXUIElement) throws {
        AXUIElementSetMessagingTimeout(element, 2.0)
        var names: CFArray?
        guard AXUIElementCopyActionNames(element, &names) == .success,
            let list = names as? [String], list.contains(kAXPressAction as String)
        else {
            throw CuaError.actionFailed("This element offers no AXPress; click it instead.")
        }
        let result = AXUIElementPerformAction(element, kAXPressAction as CFString)
        guard result == .success else {
            throw CuaError.actionFailed("AXPress failed (AXError \(result.rawValue)).")
        }
    }

    /// The element's value set as Orca's `set-value` sets it: only where settable, never a file-name field (Finder shows
    /// the new name but keeps the old), a number or a switch's state as the value already held is, else the text.
    private nonisolated static func setAXValue(_ element: AXUIElement, _ text: String) throws {
        AXUIElementSetMessagingTimeout(element, 2.0)
        var settable: DarwinBoolean = false
        guard AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable) == .success,
            settable.boolValue
        else {
            throw CuaError.actionFailed("This element's value cannot be set; type into it instead.")
        }
        var filename: CFTypeRef?
        if AXUIElementCopyAttributeValue(element, "AXFilename" as CFString, &filename) == .success, filename != nil {
            throw CuaError.actionFailed("A file name is not changed by setting its value; type into it instead.")
        }
        var current: CFTypeRef?
        _ = AXUIElementCopyAttributeValue(element, kAXValueAttribute as CFString, &current)
        let written: CFTypeRef
        if let current, CFGetTypeID(current) == CFBooleanGetTypeID() {
            switch text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
            case "true", "1", "on", "yes": written = kCFBooleanTrue
            case "false", "0", "off", "no": written = kCFBooleanFalse
            default: throw CuaError.invalidArgument("This element holds true or false.")
            }
        } else if let current, CFGetTypeID(current) == CFNumberGetTypeID() {
            guard let number = Double(text.trimmingCharacters(in: .whitespacesAndNewlines)) else {
                throw CuaError.invalidArgument("This element holds a number.")
            }
            written = NSNumber(value: number)
        } else {
            written = text as CFString
        }
        let result = AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, written)
        guard result == .success else {
            throw CuaError.actionFailed("Setting the value failed (AXError \(result.rawValue)).")
        }
    }

    private nonisolated static func formatElementLine(ref: String, item: SnapshotElementData) -> String {
        let shortRole = item.role.hasPrefix("AX") ? String(item.role.dropFirst(2)).lowercased() : item.role.lowercased()
        var parts = ["\(ref) \(shortRole)"]
        if !item.title.isEmpty { parts.append("\"\(item.title)\"") }
        if !item.value.isEmpty, item.value != item.title { parts.append("value=\"\(item.value)\"") }
        if !item.placeholder.isEmpty, item.placeholder != item.title {
            parts.append("placeholder=\"\(item.placeholder)\"")
        }
        if item.focused { parts.append("[focused]") }
        if !item.enabled { parts.append("[disabled]") }
        return parts.joined(separator: " ")
    }

    /// A frame as `(x,y wxh)` in screen points.
    private nonisolated static func boxText(_ rect: CGRect) -> String {
        "(\(Int(rect.minX.rounded())),\(Int(rect.minY.rounded())) \(Int(rect.width.rounded()))x\(Int(rect.height.rounded())))"
    }

    private nonisolated static func describeAction(
        action: String, params: [String: Any], refEntry: RefTarget?
    ) -> String {
        switch action {
        case "click", "doubleClick", "rightClick":
            if let refEntry {
                let title = refEntry.title.isEmpty ? refEntry.role : refEntry.title
                return "\(action) \(refEntry.ref) (\(title))"
            }
            return "\(action) at coordinates"
        case "press", "setValue":
            let name = refEntry.map { "\($0.ref) (\($0.title.isEmpty ? $0.role : $0.title))" } ?? "element"
            return action == "press" ? "Press \(name)" : "Set \(name)"
        case "type":
            let count = (params["text"] as? String)?.count ?? 0
            return "Type \(count) characters"
        case "key":
            let key = (params["key"] as? String) ?? ""
            let mods = (params["modifiers"] as? [String]) ?? []
            return mods.isEmpty ? "Key \(key)" : "Key \((mods + [key]).joined(separator: "+"))"
        case "scroll":
            let dy = (params["deltaY"] as? NSNumber)?.intValue ?? -3
            return "Scroll \(dy > 0 ? "up" : "down") (\(abs(dy)))"
        default:
            return action
        }
    }

    private nonisolated static func cleanText(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let collapsed = raw.replacingOccurrences(of: "\r", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return collapsed.isEmpty ? nil : collapsed
    }

    private nonisolated static func rectDictionary(_ rect: CGRect) -> [String: Int] {
        [
            "x": Int(rect.minX.rounded()),
            "y": Int(rect.minY.rounded()),
            "width": Int(rect.width.rounded()),
            "height": Int(rect.height.rounded()),
        ]
    }

    private nonisolated static func isoNow() -> String {
        ISO8601DateFormatter().string(from: Date())
    }
}
