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
    let ownerPid: pid_t
    let windowId: CGWindowID
    let elementWindowId: CGWindowID
    let windowTitle: String
    let windowFrame: CGRect
    let elementWindowFrame: CGRect
    let frame: CGRect
    let role: String
    let title: String
    let isSecure: Bool
    let isRemoteSheet: Bool
    let element: AXElementBox
}

private struct RunningAppInfo: Sendable {
    let pid: pid_t
    let bundleId: String
    let name: String
    let active: Bool
    let hidden: Bool
    let isRegular: Bool
}

private struct WindowRecord: Sendable {
    let windowId: CGWindowID
    let pid: pid_t
    let title: String
    let frame: CGRect
    let layer: Int
}

private struct SnapshotElementData: Sendable {
    let key: String
    let stableKey: String
    let role: String
    let title: String
    let value: String
    let placeholder: String
    let enabled: Bool
    let focused: Bool
    let frame: CGRect
    let isSecure: Bool
    var ownerPid: pid_t
    let elementWindowId: CGWindowID
    let elementWindowFrame: CGRect
    var isRemoteSheet: Bool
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
private final class BackgroundSymbols: Sendable {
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

/// Unified input delivery over window-stamped background `CGEvent.postToPid` (non-focus-stealing default) or
/// foreground `.cghidEventTap` (with activation verification, z-order point guard, keyboard focus guard, and
/// pointer/focus restoration). Uses cooperative `Task.sleep` pauses so Swift's cooperative thread pool never stalls.
private enum InputTransport {
    struct BackgroundTarget: Sendable {
        let pid: pid_t
        let windowId: CGWindowID
        let windowFrame: CGRect
        let needsKeyScope: Bool
    }

    struct ForegroundContext: Sendable {
        let appPid: pid_t
        let targetOwnerPid: pid_t
        let toOwnerPid: pid_t?
        let axWindow: AXElementBox?
        let targetElement: AXElementBox?
        let toElement: AXElementBox?
    }

    struct KeyStep: Sendable {
        let keyCode: CGKeyCode
        let keyDown: Bool
        let flagsRaw: UInt64
    }

    /// Awaited before each character typed and before each click or key chord; throws once the person has paused,
    /// taken over or stopped computer use, or the request was cancelled (`CuaEngine.ensureRunning`), so nothing more is
    /// posted after that. A press and its release are never split, so no key or button is left held down in the target.
    typealias Checkpoint = @Sendable () async throws -> Void
    typealias ShouldRestore = @Sendable () async -> Bool

    /// Distinct marker stamped onto every synthetic CGEvent posted by PolyCUA so `EscapeKillMonitor` ignores it.
    static let syntheticEventUserData: Int64 = 0x504F_4C59_4355_4101

    case background(BackgroundTarget)
    case foreground(ForegroundContext, ShouldRestore)

    private final class PointTracker: @unchecked Sendable {
        var lastPoint: CGPoint?
    }

    private var backgroundNeedsKeyScope: Bool {
        if case .background(let target) = self { return target.needsKeyScope }
        return false
    }

    private enum Mode {
        case background(BackgroundTarget)
        case foreground(ForegroundContext, PointTracker)

        var isForeground: Bool {
            if case .foreground = self { return true }
            return false
        }

        var clickHoldNanos: UInt64 { isForeground ? fgClickHoldNanos : bgPressPauseNanos }
        var typePauseNanos: UInt64 { isForeground ? fgTypePauseNanos : bgTypePauseNanos }
        var clickBeforeTypePauseNanos: UInt64 { isForeground ? 30_000_000 : 25_000_000 }

        private func post(_ event: CGEvent, at point: CGPoint? = nil, trackCursor: Bool = false) {
            event.setIntegerValueField(.eventSourceUserData, value: InputTransport.syntheticEventUserData)
            switch self {
            case .background(let target):
                if let point { InputTransport.stamp(event, target: target, at: point) }
                event.postToPid(target.pid)
            case .foreground(_, let tracker):
                if let point { event.location = point }
                event.post(tap: .cghidEventTap)
                if trackCursor, let point { tracker.lastPoint = point }
            }
        }

        func postMouse(
            _ type: CGEventType, at point: CGPoint, button: CGMouseButton, clickState: Int64, flags: CGEventFlags
        ) throws {
            guard
                let event = CGEvent(
                    mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: button)
            else { throw CuaError.actionFailed("Could not create mouse event.") }
            event.flags = flags
            if clickState > 0 { event.setIntegerValueField(.mouseEventClickState, value: clickState) }
            post(event, at: point, trackCursor: true)
        }

        func postUnicodeKey(utf16: [UInt16]?, keyDown: Bool) throws {
            guard let event = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: keyDown) else {
                throw CuaError.actionFailed("Could not create keyboard event.")
            }
            // Set Unicode string on key-down only to avoid duplicate insertion in Chromium/Electron apps.
            if keyDown, var chars = utf16 {
                event.keyboardSetUnicodeString(stringLength: chars.count, unicodeString: &chars)
            }
            post(event)
        }

        func postKeyStep(_ step: KeyStep) throws {
            guard let event = CGEvent(keyboardEventSource: nil, virtualKey: step.keyCode, keyDown: step.keyDown) else {
                throw CuaError.actionFailed("Could not create key chord event.")
            }
            event.flags = CGEventFlags(rawValue: step.flagsRaw)
            post(event)
        }

        func postScroll(at point: CGPoint, deltaY: Int32, deltaX: Int32) throws {
            guard
                let event = CGEvent(
                    scrollWheelEvent2Source: nil, units: .line, wheelCount: 2, wheel1: deltaY, wheel2: deltaX,
                    wheel3: 0)
            else { throw CuaError.actionFailed("Could not create scroll wheel event.") }
            post(event, at: point)
        }

        func guardMousePoint(_ point: CGPoint, useDestinationOwner: Bool = false) async throws {
            guard case .foreground(let ctx, _) = self else { return }
            let ownerPid = useDestinationOwner ? (ctx.toOwnerPid ?? ctx.targetOwnerPid) : ctx.targetOwnerPid
            try await InputTransport.verifyForegroundPoint(point, allowedPids: [ctx.appPid, ownerPid])
        }

        func prepareForegroundMouse(
            at point: CGPoint,
            endPoint: CGPoint? = nil,
            button: CGMouseButton = .left,
            flags: CGEventFlags = [],
            checkpoint: Checkpoint
        ) async throws {
            guard isForeground else { return }
            try await guardMousePoint(point)
            if let endPoint { try await guardMousePoint(endPoint, useDestinationOwner: true) }
            try postMouse(.mouseMoved, at: point, button: button, clickState: 0, flags: flags)
            try? await Task.sleep(nanoseconds: InputTransport.fgMovePauseNanos)
            try await checkpoint()
            try await guardMousePoint(point)
            if let endPoint { try await guardMousePoint(endPoint, useDestinationOwner: true) }
        }

        func guardKeyboard() async throws {
            switch self {
            case .background:
                let secureInput = await MainActor.run { IsSecureEventInputEnabled() }
                if secureInput {
                    throw CuaError.deniedApp(
                        "Refused: macOS Secure Event Input is active (a password or authentication prompt is focused), "
                            + "so computer use synthetic input is blocked."
                    )
                }
            case .foreground(let ctx, _):
                try await InputTransport.verifyForegroundKeyboard(context: ctx)
            }
        }
    }

    private static let bgPressPauseNanos: UInt64 = 28_000_000
    private static let fgMovePauseNanos: UInt64 = 25_000_000
    private static let fgClickHoldNanos: UInt64 = 50_000_000
    private static let fgMultiClickGapNanos: UInt64 = 35_000_000
    private static let dragStepPauseNanos: UInt64 = 16_000_000
    private static let dragSteps = 12
    private static let bgTypePauseNanos: UInt64 = 6_000_000
    private static let fgTypePauseNanos: UInt64 = 10_000_000
    private static let keyPauseNanos: UInt64 = 8_000_000
    private static let focusPauseNanos: UInt64 = 18_000_000
    private static let bgSettlePauseNanos: UInt64 = 40_000_000
    private static let fgSettlePauseNanos: UInt64 = 120_000_000
    private static let activationPollSliceNanos: UInt64 = 25_000_000
    private static let activationPollMaxSlices = 14
    private static let pointerRestoreTolerancePt: CGFloat = 6.0
    private static let windowIDField = CGEventField(rawValue: 51)!

    func click(
        at point: CGPoint, button: CGMouseButton, clickCount: Int, flags: CGEventFlags,
        checkpoint: @escaping Checkpoint
    ) async throws -> (point: CGPoint, endPoint: CGPoint?) {
        try await run(point: point, needsKeyScope: backgroundNeedsKeyScope, checkpoint: checkpoint) { mode, live, _ in
            try await Self.deliverClick(
                mode: mode, at: live, button: button, clickCount: clickCount, flags: flags, checkpoint: checkpoint)
        }
    }

    func drag(
        from startPoint: CGPoint, to endPoint: CGPoint, checkpoint: @escaping Checkpoint
    ) async throws -> (point: CGPoint, endPoint: CGPoint?) {
        try await run(
            point: startPoint, endPoint: endPoint, needsKeyScope: backgroundNeedsKeyScope, checkpoint: checkpoint
        ) { mode, liveStart, liveEnd in
            let finalEnd = liveEnd ?? endPoint
            try await checkpoint()
            try await mode.prepareForegroundMouse(at: liveStart, endPoint: finalEnd, checkpoint: checkpoint)
            try mode.postMouse(.leftMouseDown, at: liveStart, button: .left, clickState: 1, flags: [])
            var currentPoint = liveStart
            var mouseDown = true
            do {
                for step in 1...Self.dragSteps {
                    try? await Task.sleep(nanoseconds: Self.dragStepPauseNanos)
                    try await checkpoint()
                    let progress = CGFloat(step) / CGFloat(Self.dragSteps)
                    currentPoint = CGPoint(
                        x: liveStart.x + (finalEnd.x - liveStart.x) * progress,
                        y: liveStart.y + (finalEnd.y - liveStart.y) * progress)
                    try mode.postMouse(.leftMouseDragged, at: currentPoint, button: .left, clickState: 1, flags: [])
                }
                try? await Task.sleep(nanoseconds: Self.dragStepPauseNanos)
                try mode.postMouse(.leftMouseUp, at: finalEnd, button: .left, clickState: 1, flags: [])
                mouseDown = false
            } catch {
                if mouseDown {
                    try? mode.postMouse(.leftMouseUp, at: currentPoint, button: .left, clickState: 1, flags: [])
                }
                throw error
            }
        }
    }

    func typeText(
        _ text: String, at point: CGPoint, clickFirst: Bool, checkpoint: @escaping Checkpoint
    ) async throws -> (point: CGPoint, endPoint: CGPoint?) {
        let chunks = text.map { Array(String($0).utf16) }
        return try await run(point: point, needsKeyScope: true, checkpoint: checkpoint) { mode, livePoint, _ in
            if clickFirst {
                try await Self.deliverClick(
                    mode: mode, at: livePoint, button: .left, clickCount: 1, flags: [], checkpoint: checkpoint)
                try? await Task.sleep(nanoseconds: mode.clickBeforeTypePauseNanos)
            }
            for utf16 in chunks {
                try await checkpoint()
                try await mode.guardKeyboard()
                try mode.postUnicodeKey(utf16: utf16, keyDown: true)
                try? await Task.sleep(nanoseconds: mode.typePauseNanos)
                try mode.postUnicodeKey(utf16: nil, keyDown: false)
                try? await Task.sleep(nanoseconds: mode.typePauseNanos)
            }
        }
    }

    func pressKey(
        named keyName: String, modifierNames: [String], at point: CGPoint, checkpoint: @escaping Checkpoint
    ) async throws -> (point: CGPoint, endPoint: CGPoint?) {
        let steps = try Self.buildKeySteps(named: keyName, modifierNames: modifierNames)
        return try await run(point: point, needsKeyScope: true, checkpoint: checkpoint) { mode, _, _ in
            // A chord is posted whole: a stop inside it would leave a modifier held down.
            try await checkpoint()
            try await mode.guardKeyboard()
            for step in steps {
                try mode.postKeyStep(step)
                try? await Task.sleep(nanoseconds: Self.keyPauseNanos)
            }
        }
    }

    func scroll(
        at point: CGPoint, deltaY: Int32, deltaX: Int32, checkpoint: @escaping Checkpoint
    ) async throws -> (point: CGPoint, endPoint: CGPoint?) {
        try await run(point: point, needsKeyScope: false, checkpoint: checkpoint) { mode, livePoint, _ in
            try await checkpoint()
            try await mode.prepareForegroundMouse(at: livePoint, checkpoint: checkpoint)
            try mode.postScroll(at: livePoint, deltaY: deltaY, deltaX: deltaX)
        }
    }

    private func run(
        point: CGPoint, endPoint: CGPoint? = nil, needsKeyScope: Bool, checkpoint: @escaping Checkpoint,
        body: (Mode, CGPoint, CGPoint?) async throws -> Void
    ) async throws -> (point: CGPoint, endPoint: CGPoint?) {
        switch self {
        case .background(let target):
            let mode = Mode.background(target)
            if needsKeyScope {
                try await Self.withTemporaryKeyScope(target) { try await body(mode, point, endPoint) }
            } else {
                try await body(mode, point, endPoint)
            }
            return (point, endPoint)
        case .foreground(let context, let shouldRestore):
            return try await Self.withForegroundSession(
                context: context, fallbackStart: point, fallbackEnd: endPoint,
                checkpoint: checkpoint, shouldRestore: shouldRestore
            ) { liveStart, liveEnd, tracker in
                try await body(.foreground(context, tracker), liveStart, liveEnd)
                return (liveStart, liveEnd)
            }
        }
    }

    private static func mouseTypes(for button: CGMouseButton) -> (down: CGEventType, up: CGEventType) {
        switch button {
        case .right: (.rightMouseDown, .rightMouseUp)
        case .center: (.otherMouseDown, .otherMouseUp)
        default: (.leftMouseDown, .leftMouseUp)
        }
    }

    private static func deliverClick(
        mode: Mode, at point: CGPoint, button: CGMouseButton, clickCount: Int, flags: CGEventFlags,
        checkpoint: Checkpoint
    ) async throws {
        let (downType, upType) = mouseTypes(for: button)
        // A click, or a double-click, is one gesture: posted whole, so a stop never turns it into a single click.
        try await checkpoint()
        try await mode.prepareForegroundMouse(at: point, button: button, flags: flags, checkpoint: checkpoint)
        let count = max(1, min(clickCount, 3))
        for state in 1...count {
            try mode.postMouse(downType, at: point, button: button, clickState: Int64(state), flags: flags)
            try? await Task.sleep(nanoseconds: mode.clickHoldNanos)
            try mode.postMouse(upType, at: point, button: button, clickState: Int64(state), flags: flags)
            if !mode.isForeground {
                try? await Task.sleep(nanoseconds: bgPressPauseNanos)
            } else if state < count {
                try? await Task.sleep(nanoseconds: fgMultiClickGapNanos)
            }
        }
    }

    private static func setAXFrontmost(pid: pid_t) async {
        await Task.detached(priority: .userInitiated) {
            let axApp = AXUIElementCreateApplication(pid)
            AXUIElementSetMessagingTimeout(axApp, 1.0)
            _ = AXUIElementSetAttributeValue(axApp, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
        }.value
    }

    private static func verifyForegroundPoint(_ point: CGPoint, allowedPids: Set<pid_t>) async throws {
        try await Task.detached(priority: .userInitiated) {
            let windows = CuaEngine.fetchOnScreenWindows(maxLayer: Int.max)
            guard
                let targetIdx = windows.firstIndex(where: {
                    allowedPids.contains($0.pid) && $0.frame.contains(point)
                })
            else {
                throw CuaError.actionFailed(
                    "Target point is outside any visible target window; refusing foreground click.")
            }

            // Layer (a): Deny-list guard across all layers above the target window (immediately refuses Poly,
            // 1Password, Keychain, System Settings, SecurityAgent, LocalAuthentication, or denied Powerbox dialogs
            // at any layer without false-rejecting click-through overlays like Magnet/Rectangle/Menubar).
            for win in windows[..<targetIdx] where win.frame.contains(point) {
                try CuaEngine.validatePidAllowed(win.pid)
            }

            // Layer (b): True WindowServer click hit-test — ignores `ignoresMouseEvents = true` overlays (`Magnet`,
            // `Dock`, `Rectangle`, etc.) and returns the real element receiving the click.
            var hitElement: AXUIElement?
            let err = AXUIElementCopyElementAtPosition(
                AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &hitElement)
            try CuaEngine.checkAPIDisabled(err)
            if err == .success, let hitElement {
                let actualPid = CuaEngine.actualPid(of: hitElement, fallback: 0)
                var axPid: pid_t = 0
                _ = AXUIElementGetPid(hitElement, &axPid)
                if actualPid > 0 { try CuaEngine.validatePidAllowed(actualPid) }
                if axPid > 0, axPid != actualPid { try CuaEngine.validatePidAllowed(axPid) }
                guard allowedPids.contains(actualPid) || allowedPids.contains(axPid) else {
                    let occluder = actualPid != 0 ? actualPid : axPid
                    throw CuaError.actionFailed(
                        "Target point is occluded by another app's window (pid \(occluder)); refusing foreground click."
                    )
                }
                return
            }

            // Fallback for non-AX surfaces: check normal/floating/modal windows (`layer < dockLayer`) above target.
            let dockLayer = Int(CGWindowLevelForKey(.dockWindow))
            if let occluder = windows[..<targetIdx].first(where: {
                $0.layer < dockLayer && $0.frame.contains(point) && !allowedPids.contains($0.pid)
            }) {
                throw CuaError.actionFailed(
                    "Target point is occluded by another app's window (pid \(occluder.pid)); refusing foreground click."
                )
            }
        }.value
    }

    private static func verifyForegroundKeyboard(context: ForegroundContext) async throws {
        let (frontPid, secureInput): (pid_t?, Bool) = await MainActor.run {
            (NSWorkspace.shared.frontmostApplication?.processIdentifier, IsSecureEventInputEnabled())
        }
        if secureInput {
            throw CuaError.deniedApp(
                "Refused: macOS Secure Event Input is active (a password or authentication prompt is focused), "
                    + "so computer use synthetic input is blocked."
            )
        }
        if let frontPid {
            try CuaEngine.validatePidAllowed(frontPid)
        }
        guard frontPid == context.appPid || frontPid == context.targetOwnerPid else {
            throw CuaError.actionFailed(
                "Target window lost focus before foreground keyboard input; aborting so keystrokes never hit another app."
            )
        }
    }

    private static func withForegroundSession<T: Sendable>(
        context: ForegroundContext,
        fallbackStart: CGPoint,
        fallbackEnd: CGPoint?,
        checkpoint: @escaping Checkpoint,
        shouldRestore: @escaping ShouldRestore,
        body: (CGPoint, CGPoint?, PointTracker) async throws -> T
    ) async throws -> T {
        try CuaEngine.validatePidAllowed(context.appPid)
        try CuaEngine.validatePidAllowed(context.targetOwnerPid)
        if let toOwnerPid = context.toOwnerPid {
            try CuaEngine.validatePidAllowed(toOwnerPid)
        }
        if CuaEngine.isScreenLocked() {
            throw CuaError.actionFailed("macOS screen is locked; unlock the Mac before running computer use.")
        }
        try await checkpoint()

        let previousAppPid: pid_t? = await MainActor.run {
            NSWorkspace.shared.frontmostApplication?.processIdentifier
        }
        let savedMouseLocation = CGEvent(source: nil)?.location
        let tracker = PointTracker()

        let initialFrontMatches: Bool = await MainActor.run {
            if let running = NSRunningApplication(processIdentifier: context.appPid) {
                if running.isHidden { running.unhide() }
                _ = running.activate(options: [])
            }
            let front = NSWorkspace.shared.frontmostApplication?.processIdentifier
            return front == context.appPid || front == context.targetOwnerPid
        }
        if !initialFrontMatches {
            await setAXFrontmost(pid: context.appPid)
        }
        if let axWindow = context.axWindow {
            await Task.detached(priority: .userInitiated) {
                let role = CuaEngine.axString(axWindow.element, kAXRoleAttribute)
                let raiseErr = AXUIElementPerformAction(axWindow.element, kAXRaiseAction as CFString)
                if role == kAXSheetRole || raiseErr != .success {
                    var current = axWindow.element
                    for _ in 0..<4 {
                        var parentRef: CFTypeRef?
                        guard
                            AXUIElementCopyAttributeValue(current, kAXParentAttribute as CFString, &parentRef)
                                == .success,
                            let parentRef, CFGetTypeID(parentRef) == AXUIElementGetTypeID()
                        else { break }
                        let parent = parentRef as! AXUIElement
                        let parentRole = CuaEngine.axString(parent, kAXRoleAttribute)
                        if parentRole == kAXApplicationRole { break }
                        if AXUIElementPerformAction(parent, kAXRaiseAction as CFString) == .success,
                            parentRole == kAXWindowRole
                        {
                            break
                        }
                        current = parent
                    }
                }
            }.value
        }

        var activated = false
        for slice in 0...activationPollMaxSlices {
            try await checkpoint()
            let frontPid: pid_t? = await MainActor.run {
                NSWorkspace.shared.frontmostApplication?.processIdentifier
            }
            if frontPid == context.appPid || frontPid == context.targetOwnerPid {
                activated = true
                break
            }
            if slice < activationPollMaxSlices {
                try? await Task.sleep(nanoseconds: activationPollSliceNanos)
            }
        }
        guard activated else {
            throw CuaError.actionFailed(
                "Could not activate target window for foreground input; aborting so events never hit another app.")
        }
        try await checkpoint()

        func refreshPoint(_ element: AXElementBox?, fallback: CGPoint?) async -> CGPoint? {
            guard let element else { return fallback }
            let fresh = await Task.detached(priority: .userInitiated) {
                CuaEngine.axFrame(of: element.element)
            }.value
            if let fresh, fresh.width >= 2, fresh.height >= 2 {
                return CGPoint(x: fresh.midX, y: fresh.midY)
            }
            return fallback
        }

        let refreshedStart = await refreshPoint(context.targetElement, fallback: fallbackStart) ?? fallbackStart
        let refreshedEnd = await refreshPoint(context.toElement, fallback: fallbackEnd)

        let restoreAfter: () async -> Void = {
            try? await Task.sleep(nanoseconds: fgSettlePauseNanos)
            guard await shouldRestore() else { return }
            if let saved = savedMouseLocation, let synthetic = tracker.lastPoint,
                let current = CGEvent(source: nil)?.location
            {
                if hypot(current.x - synthetic.x, current.y - synthetic.y) <= pointerRestoreTolerancePt {
                    CGWarpMouseCursorPosition(saved)
                    CGAssociateMouseAndMouseCursorPosition(1)
                }
            }
            if let previousAppPid, previousAppPid != context.appPid {
                let needAXFallback: Bool = await MainActor.run {
                    let currentFrontPid = NSWorkspace.shared.frontmostApplication?.processIdentifier
                    let stillOnTarget = currentFrontPid == context.appPid || currentFrontPid == context.targetOwnerPid
                    guard stillOnTarget,
                        let prevApp = NSRunningApplication(processIdentifier: previousAppPid),
                        !prevApp.isTerminated
                    else { return false }
                    let activated = prevApp.activate(options: [])
                    return !activated || NSWorkspace.shared.frontmostApplication?.processIdentifier != previousAppPid
                }
                if needAXFallback {
                    await setAXFrontmost(pid: previousAppPid)
                }
            }
        }

        do {
            let result = try await body(refreshedStart, refreshedEnd, tracker)
            await restoreAfter()
            return result
        } catch {
            await restoreAfter()
            throw error
        }
    }

    private static func stamp(_ event: CGEvent, target: BackgroundTarget, at point: CGPoint) {
        event.location = point
        event.setIntegerValueField(windowIDField, value: Int64(target.windowId))
        if let setWindowLocation = BackgroundSymbols.shared.setWindowLocation {
            let local = CGPoint(x: point.x - target.windowFrame.minX, y: point.y - target.windowFrame.minY)
            setWindowLocation(event, local)
        }
    }

    /// Sends focus-without-raise / makeKey records to an inactive window for the duration of key/WebKit delivery,
    /// falling back to plain `postToPid` if SkyLight symbols are unavailable. Never activates or raises the app.
    private static func withTemporaryKeyScope(_ target: BackgroundTarget, _ body: () async throws -> Void) async throws
    {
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
            try? await Task.sleep(nanoseconds: bgSettlePauseNanos)
        }
        do {
            try await body()
        } catch {
            if focused {
                try? await Task.sleep(nanoseconds: bgSettlePauseNanos)
                _ = postRecord(&psn, &defocus)
            }
            throw error
        }
        if focused {
            try? await Task.sleep(nanoseconds: bgSettlePauseNanos)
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

    static func buildKeySteps(named keyName: String, modifierNames: [String]) throws -> [KeyStep] {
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
        return steps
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
    private static let frameMinIntervalSeconds: TimeInterval = 0.45
    private static let staleAccessibilityMessage =
        "Accessibility permission is stale or disabled (AXError .apiDisabled). Toggle PolyCUA off and back on in "
        + "System Settings > Privacy & Security > Accessibility."

    private let launchedAt = Date()
    private var active = false
    private var mode: String?
    private var paused = false
    private var takenOver = false
    private var killed = false
    private var pauseReason: String?
    private var targetLabel: String?
    private var targetPid: pid_t?
    private var lastTargetWindowId: CGWindowID?
    private var lastTargetWindowFrame: CGRect?
    private var lastFrameCapturedAt: Date?
    private var lastAction: String?
    private var startedAt: String?
    /// See `CuaStatusSnapshot.driver`.
    private var driver: [Int]?
    private var updatedAt: String?
    private var lastFrame: CuaFrameSnapshot = .empty
    private var capturingFrame = false
    private var inFlightActions = 0
    private var autoIdleTask: Task<Void, Never>?
    private var cacheTouchSeq: UInt64 = 0
    private var onStatusChange: (@Sendable (CuaStatusSnapshot) -> Void)?
    private var foregroundBusy = false
    private var foregroundWaiters: [(id: UUID, continuation: CheckedContinuation<Bool, Never>)] = []

    /// Cached `@eN` refs from the most recent snapshot per target PID.
    private var refsByPid: [pid_t: [String: RefTarget]] = [:]
    /// Per-window stable ref history for deterministic numbering and snapshot diffing.
    private var snapshotCache: [String: WindowSnapshotCache] = [:]
    /// PIDs for which the `AXEnhancedUserInterface` fallback has already been attempted.
    private var enhancedUIPids: Set<pid_t> = []

    private let escapeMonitor: EscapeKillMonitor

    init() {
        _ = AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 2.0)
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
            return await currentFrame()
        case "control":
            return try await control(params: params, fromApp: fromApp)
        default:
            throw CuaError.invalidArgument("Unknown CUA method: \(method).")
        }
    }

    /// On-demand preview capture for the Live CUA Viewer when computer use is active, at zero agent token cost.
    private func currentFrame() async -> [String: Any] {
        guard !capturingFrame else { return lastFrame.dictionary }
        if active, !paused, !takenOver, !killed, ScreenRecordingGrant.shared.granted,
            let wid = lastTargetWindowId, let frame = lastTargetWindowFrame,
            lastFrame.image == nil
                || (lastFrameCapturedAt.map { Date().timeIntervalSince($0) >= Self.frameMinIntervalSeconds } ?? true)
        {
            capturingFrame = true
            defer { capturingFrame = false }
            lastFrameCapturedAt = Date()
            let label = targetLabel
            let action = lastAction
            if let encoded = await Self.captureWindowJPEG(windowId: wid, bounds: frame),
                active, !paused, !takenOver, !killed, lastTargetWindowId == wid
            {
                lastFrameCapturedAt = Date()
                lastFrame = CuaFrameSnapshot(
                    image: encoded.base64, mime: "image/jpeg", width: encoded.width, height: encoded.height,
                    target: label, action: action, at: Self.isoNow())
            }
        }
        return lastFrame.dictionary
    }

    func shutdown() async {
        resetSessionState(clearIdentity: true)
        wakeForegroundWaitersForStop()
        await syncEscapeMonitor()
        notifyStatusChange()
    }

    // MARK: Permissions & Lock-Screen Checks

    nonisolated static func isScreenLocked() -> Bool {
        guard let dict = CGSessionCopyCurrentDictionary() as? [String: Any] else { return false }
        if let locked = dict["CGSSessionScreenIsLocked"] as? Bool { return locked }
        if let locked = (dict["CGSSessionScreenIsLocked"] as? NSNumber)?.boolValue { return locked }
        return false
    }

    fileprivate nonisolated static func checkAPIDisabled(_ error: AXError) throws {
        if error == .apiDisabled {
            throw CuaError.permissionDenied(staleAccessibilityMessage)
        }
    }

    /// Lightweight non-prompting startup settling poll for Accessibility trust propagation (up to 1.5 s).
    func settleAccessibilityTrust() async {
        guard !AXIsProcessTrusted() else { return }
        for _ in 0..<15 {
            try? await Task.sleep(nanoseconds: 100_000_000)
            if Task.isCancelled { return }
            if AXIsProcessTrusted() {
                notifyStatusChange()
                return
            }
        }
    }

    private func ensureAccessibilityTrusted() async throws {
        if AXIsProcessTrusted() { return }
        let elapsed = Date().timeIntervalSince(launchedAt)
        if elapsed < 2.0 {
            let remaining = min(1.5, max(0.0, 2.0 - elapsed))
            let deadline = Date().addingTimeInterval(remaining)
            while Date() < deadline {
                try? await Task.sleep(nanoseconds: 100_000_000)
                try Task.checkCancellation()
                if AXIsProcessTrusted() {
                    notifyStatusChange()
                    return
                }
            }
        }
        throw CuaError.permissionDenied(
            "Accessibility permission is required. Allow PolyCUA in System Settings > Privacy & Security > Accessibility."
        )
    }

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

    private func resetSessionState(clearIdentity: Bool) {
        autoIdleTask?.cancel()
        autoIdleTask = nil
        active = false
        mode = nil
        driver = nil
        lastTargetWindowId = nil
        lastTargetWindowFrame = nil
        lastFrameCapturedAt = nil
        if clearIdentity {
            targetLabel = nil
            targetPid = nil
            startedAt = nil
        }
    }

    private func applyKill(reason: String) async {
        resetSessionState(clearIdentity: false)
        paused = true
        takenOver = false
        killed = true
        pauseReason = reason
        updatedAt = Self.isoNow()
        wakeForegroundWaitersForStop()
        await syncEscapeMonitor()
        notifyStatusChange()
    }

    private func handleAutoIdleTimeout() async {
        guard active, !paused, !killed, inFlightActions == 0 else { return }
        resetSessionState(clearIdentity: true)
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
        case "pause", "takeover":
            autoIdleTask?.cancel()
            autoIdleTask = nil
            paused = true
            if action == "takeover" { takenOver = true }
            let defaultReason = action == "takeover" ? "Human takeover active" : "Paused by user"
            pauseReason = (reason?.isEmpty == false ? reason : nil) ?? defaultReason
            updatedAt = Self.isoNow()
            wakeForegroundWaitersForStop()
            await syncEscapeMonitor()
            notifyStatusChange()
        case "resume":
            // A pause, a takeover or a stop is the person's, so only the person undoes it: any process of the user can
            // read the token, the agent being restrained among them, and stopping stays open to all.
            guard fromApp else {
                throw CuaError.permissionDenied(
                    "Refused: only the person at Poly's window can resume computer use.")
            }
            if (params["onlyIfKilled"] as? Bool) == true, !killed {
                return statusDictionary()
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
            await applyKill(reason: (reason?.isEmpty == false ? reason : nil) ?? "Stopped by kill switch")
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
        await applyKill(reason: "Stopped by Esc kill switch")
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

    private func setTarget(
        pid: pid_t, label: String, windowId: CGWindowID? = nil, windowFrame: CGRect? = nil, action: String? = nil
    ) {
        if targetPid != pid {
            lastTargetWindowId = nil
            lastTargetWindowFrame = nil
        }
        targetPid = pid
        targetLabel = label
        if let windowId { lastTargetWindowId = windowId }
        if let windowFrame { lastTargetWindowFrame = windowFrame }
        if let action { lastAction = action }
    }

    /// FIFO async serializer ensuring concurrent foreground actions never interleave focus or cursor state,
    /// while leaving the actor free for `control`, `state`, and `frame` requests.
    private func acquireForegroundSlot() async throws {
        try ensureRunning("Action refused")
        if !foregroundBusy {
            foregroundBusy = true
            return
        }
        let waiterId = UUID()
        let acquired = await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<Bool, Never>) in
                if Task.isCancelled || paused || takenOver || killed {
                    continuation.resume(returning: false)
                } else if !foregroundBusy {
                    foregroundBusy = true
                    continuation.resume(returning: true)
                } else {
                    foregroundWaiters.append((waiterId, continuation))
                }
            }
        } onCancel: {
            Task { await self.cancelForegroundWaiter(id: waiterId) }
        }
        do {
            try ensureRunning("Action refused")
            guard acquired else {
                throw CuaError.paused("Action stopped while waiting for foreground input.")
            }
        } catch {
            if acquired { releaseForegroundSlot() }
            throw error
        }
    }

    private func releaseForegroundSlot() {
        if !foregroundWaiters.isEmpty {
            let next = foregroundWaiters.removeFirst()
            next.continuation.resume(returning: true)
        } else {
            foregroundBusy = false
        }
    }

    private func cancelForegroundWaiter(id: UUID) {
        if let idx = foregroundWaiters.firstIndex(where: { $0.id == id }) {
            let waiter = foregroundWaiters.remove(at: idx)
            waiter.continuation.resume(returning: false)
        }
    }

    private func wakeForegroundWaitersForStop() {
        guard !foregroundWaiters.isEmpty else { return }
        let waiters = foregroundWaiters
        foregroundWaiters.removeAll()
        for waiter in waiters {
            waiter.continuation.resume(returning: false)
        }
    }

    private func withForegroundSlot<T: Sendable>(_ body: () async throws -> T) async throws -> T {
        try await acquireForegroundSlot()
        defer { releaseForegroundSlot() }
        return try await body()
    }

    private nonisolated static func isProcessAlive(_ pid: pid_t) -> Bool {
        kill(pid, 0) == 0 || errno != ESRCH
    }

    private func pruneDeadCaches() {
        let deadPids = refsByPid.keys.filter { !Self.isProcessAlive($0) }
        for pid in deadPids {
            refsByPid.removeValue(forKey: pid)
        }
        enhancedUIPids = enhancedUIPids.filter { Self.isProcessAlive($0) }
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
        let (apps, allRunning) = await Self.fetchRunningApps()
        let windows = Self.fetchOnScreenWindows()
        let windowsByPid = Dictionary(grouping: windows, by: \.pid)
        let allowedApps = apps.filter {
            CuaDenyList.refusalReason(bundleId: $0.bundleId, name: $0.name, pid: $0.pid) == nil
        }

        // Associate any on-screen macOS Powerbox (NSOpenPanel/NSSavePanel) panels strictly with their verified host
        // app (by Powerbox host name + z-order with no intervening window; never attached to denied apps).
        var powerboxByHostPid: [pid_t: [WindowRecord]] = [:]
        for win in windows where Self.isPowerboxProcess(win.pid) {
            guard Self.powerboxDeniedHostReason(for: win.pid, runningApps: allRunning) == nil else { continue }
            if let host = allowedApps.first(where: {
                Self.powerboxBelongsToHost(
                    pbWindow: win, allWindows: windows, hostPid: $0.pid, hostName: $0.name, runningApps: allRunning)
            }) {
                powerboxByHostPid[host.pid, default: []].append(win)
            }
        }

        func windowDict(_ win: WindowRecord, remoteSheet: Bool = false) -> [String: Any] {
            var entry: [String: Any] = [
                "windowId": Int(win.windowId),
                "title": remoteSheet && win.title.isEmpty ? "Open/Save Panel" : win.title,
                "bounds": Self.rectDictionary(win.frame),
            ]
            if remoteSheet {
                entry["isRemoteSheet"] = true
                entry["ownerPid"] = Int(win.pid)
            }
            if win.layer != 0 { entry["layer"] = win.layer }
            return entry
        }

        var rows: [[String: Any]] = []
        for app in allowedApps {
            let ownWindows = windowsByPid[app.pid] ?? []
            let existingIds = Set(ownWindows.map(\.windowId))
            let appWindows =
                ownWindows.map { windowDict($0) }
                + (powerboxByHostPid[app.pid] ?? [])
                .filter { !existingIds.contains($0.windowId) }
                .map { windowDict($0, remoteSheet: true) }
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
        if Self.isScreenLocked() {
            throw CuaError.actionFailed("macOS screen is locked; unlock the Mac before running computer use.")
        }
        pruneDeadCaches()
        let app = try await resolveTargetApp(params: params)
        if let reason = CuaDenyList.refusalReason(bundleId: app.bundleId, name: app.name, pid: app.pid) {
            throw CuaError.deniedApp(reason)
        }
        try Self.validatePidAllowed(app.pid)
        if Self.isPowerboxProcess(app.pid) {
            throw CuaError.invalidArgument(
                "Target the host app's pid from cua_apps instead of openAndSavePanelService directly; "
                    + "host-app snapshots and actions automatically handle its Open/Save panel."
            )
        }
        try await ensureAccessibilityTrusted()

        let requestedWindowId = Self.parseWindowId(params["windowId"])
        let rawQuery = (params["query"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let queryFilter: String? = (rawQuery?.isEmpty == false) ? rawQuery : nil
        let rawRootRef = (params["rootRef"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let rootRefNormalized: String? =
            (rawRootRef?.isEmpty == false)
            ? (rawRootRef!.hasPrefix("@") ? rawRootRef! : "@\(rawRootRef!)")
            : nil

        var rootRefTarget: RefTarget?
        if let rootRefNormalized {
            guard let entry = refsByPid[app.pid]?[rootRefNormalized] else {
                throw CuaError.targetNotFound(
                    "rootRef \(rootRefNormalized) not found for \(app.name). Run cua_snapshot first to refresh element refs."
                )
            }
            if let requestedWindowId, entry.windowId != requestedWindowId, entry.elementWindowId != requestedWindowId {
                throw CuaError.targetNotFound(
                    "rootRef \(rootRefNormalized) belongs to window \(entry.windowId), not window \(requestedWindowId). Run cua_snapshot first to refresh element refs."
                )
            }
            try Self.validateOwnerPid(entry.ownerPid, hostPid: app.pid)
            rootRefTarget = entry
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
        let alreadyTriedEnhancedUI = enhancedUIPids.contains(pid)
        let rootTargetSnapshot = rootRefTarget

        // Checked again after the awaits above, right before the window is read.
        try ensureRunning("Snapshot refused")
        let collected = try await Task.detached(priority: .userInitiated) {
            try Self.collectWindowSnapshot(
                pid: pid, appName: appName, bundleId: bundleId, maxElements: maxElements,
                secureInputActive: secureInputActive, requestedWindowId: requestedWindowId,
                query: queryFilter, rootTarget: rootTargetSnapshot, alreadyTriedEnhancedUI: alreadyTriedEnhancedUI)
        }.value
        if collected.triedEnhancedUI {
            enhancedUIPids.insert(pid)
        }
        try ensureRunning("Snapshot stopped")

        // Stable `@eN` refs: an element keeps its index while the app keeps it (`AXElementBox`), and one the app made anew
        // takes the index of its like (role, title, place among those alike), never one by its position, which a scroll
        // changes. When `rootRef` is set, look up ONLY by `AXElementBox` and never merge subtree keys into `indexByKey`
        // so subtree `#0/#1` indices cannot collide with or corrupt full-window refs.
        let boxes = (params["boxes"] as? Bool) ?? false
        let isSubtree = rootRefNormalized != nil
        let isFiltered = queryFilter != nil || isSubtree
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
        for item in collected.elements {
            let key = item.stableKey
            let index: Int
            if let known = cache.indexByElement[item.element], claimed.insert(known).inserted {
                index = known
            } else if !isSubtree, let known = cache.indexByKey[key], claimed.insert(known).inserted {
                index = known
            } else {
                index = cache.nextIndex
                cache.nextIndex += 1
                claimed.insert(index)
            }
            assignedIndices.append(index)
            nextIndexByElement[item.element] = index
            if !isSubtree {
                nextIndexByKey[key] = index
            }
        }

        var refMap: [String: RefTarget] = [:]
        var lines: [String] = []
        var currentLinesByRef: [String: String] = [:]
        var added = 0
        var changed = 0
        let hadPrevious = !isFiltered && !cache.linesByRef.isEmpty

        for (offset, item) in collected.elements.enumerated() {
            let ref = "@e\(assignedIndices[offset])"
            refMap[ref] = RefTarget(
                ref: ref, pid: pid, ownerPid: item.ownerPid, windowId: collected.windowId,
                elementWindowId: item.elementWindowId, windowTitle: collected.windowTitle,
                windowFrame: collected.windowFrame, elementWindowFrame: item.elementWindowFrame, frame: item.frame,
                role: item.role, title: item.title, isSecure: item.isSecure, isRemoteSheet: item.isRemoteSheet,
                element: item.element)
            let line = Self.formatElementLine(ref: ref, item: item)
            lines.append(boxes ? "\(line) \(Self.boxText(item.frame))" : line)
            currentLinesByRef[ref] = line
            if hadPrevious, cache.linesByRef[ref] != line {
                if cache.linesByRef[ref] == nil { added += 1 } else { changed += 1 }
            }
        }
        let removed = hadPrevious ? cache.linesByRef.keys.filter { currentLinesByRef[$0] == nil }.count : 0

        if isFiltered {
            for (el, idx) in nextIndexByElement { cache.indexByElement[el] = idx }
            if !isSubtree {
                for (k, idx) in nextIndexByKey { cache.indexByKey[k] = idx }
            }
            cache.lastTouched = touchSeq
            snapshotCache[cacheKey] = cache
            var mergedRefs = refsByPid[pid] ?? [:]
            for (ref, target) in refMap { mergedRefs[ref] = target }
            refsByPid[pid] = mergedRefs
        } else {
            cache.indexByElement = nextIndexByElement
            cache.indexByKey = nextIndexByKey
            cache.linesByRef = currentLinesByRef
            cache.lastTouched = touchSeq
            snapshotCache[cacheKey] = cache
            refsByPid[pid] = refMap
        }
        pruneDeadCaches()

        let label = collected.windowTitle.isEmpty ? appName : "\(appName) — \(collected.windowTitle)"
        setTarget(pid: pid, label: label, windowId: collected.windowId, windowFrame: collected.windowFrame)
        updatedAt = Self.isoNow()
        notifyStatusChange()

        var head =
            "\(appName) (\(bundleId.isEmpty ? "no bundle id" : bundleId), pid \(pid)) · window \(collected.windowId)"
        if !collected.windowTitle.isEmpty { head += " \"\(collected.windowTitle)\"" }
        if collected.isSheet { head += collected.isRemoteSheet ? " [remote sheet]" : " [sheet]" }
        head += " \(Self.boxText(collected.windowFrame)) · \(lines.count) elements"
        if let rootRefNormalized { head += " · subtree \(rootRefNormalized)" }
        if let queryFilter { head += " · query \"\(queryFilter)\"" }
        if hadPrevious {
            head += "\nSince this window's last snapshot: \(added) new, \(changed) changed, \(removed) gone; refs kept."
        }

        var textParts = [head] + lines
        if collected.truncated {
            let truncLine =
                collected.omittedCount > 0
                ? "… truncated (\(collected.omittedCount) more controls omitted; pass query, rootRef, or higher maxElements to narrow)"
                : "… truncated (snapshot limit reached; pass query, rootRef, or higher maxElements to narrow)"
            textParts.append(truncLine)
        }

        var response: [String: Any] = [
            "pid": Int(pid),
            "bundleId": bundleId,
            "appName": appName,
            "windowId": Int(collected.windowId),
            "windowTitle": collected.windowTitle,
            "windowBounds": Self.rectDictionary(collected.windowFrame),
            "elementCount": lines.count,
            "truncated": collected.truncated,
            "omittedCount": collected.omittedCount,
            "tree": lines.joined(separator: "\n"),
            "diff": ["hasPrevious": hadPrevious, "added": added, "changed": changed, "removed": removed],
            "text": textParts.joined(separator: "\n"),
        ]
        if collected.isRemoteSheet {
            response["isRemoteSheet"] = true
        }

        if includeScreenshot {
            if ScreenRecordingGrant.shared.granted {
                let captured = await Self.captureWindowJPEG(windowId: collected.windowId, bounds: collected.windowFrame)
                // A stop that came during the capture: the picture is neither kept nor given out.
                try ensureRunning("Snapshot stopped")
                if let encoded = captured {
                    if lastTargetWindowId == collected.windowId {
                        lastFrameCapturedAt = Date()
                        lastFrame = CuaFrameSnapshot(
                            image: encoded.base64, mime: "image/jpeg", width: encoded.width, height: encoded.height,
                            target: label, action: lastAction ?? "Snapshot \(appName)", at: Self.isoNow())
                    }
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

    // MARK: Actions (Background Default + Foreground HID Fallback)

    func act(params: [String: Any], caller: [Int] = []) async throws -> [String: Any] {
        try ensureRunning("Action refused")
        guard let action = (params["action"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
            !action.isEmpty
        else {
            throw CuaError.invalidArgument(
                "Specify an action: click, doubleClick, rightClick, press, setValue, type, key, scroll, drag, wait, or launchApp."
            )
        }
        // A blocked chord is refused before anything else is read, whatever the app (`CuaDenyList.shortcutRefusal`).
        if action == "key", let key = params["key"] as? String,
            let refusal = CuaDenyList.shortcutRefusal(key: key, modifiers: (params["modifiers"] as? [String]) ?? [])
        {
            throw CuaError.deniedApp(refusal)
        }
        if Self.isScreenLocked() {
            throw CuaError.actionFailed("macOS screen is locked; unlock the Mac before running computer use.")
        }

        if action == "launchApp" {
            return try await performLaunchApp(params: params, caller: caller)
        }

        let supportedActions: Set<String> = [
            "click", "doubleClick", "rightClick", "press", "setValue", "type", "key", "scroll", "drag", "wait",
        ]
        guard supportedActions.contains(action) else {
            throw CuaError.invalidArgument("Unsupported action: \(action).")
        }

        let app = try await resolveTargetApp(params: params)
        if let reason = CuaDenyList.refusalReason(bundleId: app.bundleId, name: app.name, pid: app.pid) {
            throw CuaError.deniedApp(reason)
        }
        try Self.validatePidAllowed(app.pid)
        if Self.isPowerboxProcess(app.pid) {
            throw CuaError.invalidArgument(
                "Target the host app's pid from cua_apps instead of openAndSavePanelService directly; "
                    + "host-app snapshots and actions automatically handle its Open/Save panel."
            )
        }
        try await ensureAccessibilityTrusted()

        // Refuse synthetic input whenever any macOS process holds Secure Event Input (password or auth prompt).
        let secureInput = await MainActor.run { IsSecureEventInputEnabled() }
        if secureInput {
            throw CuaError.deniedApp(
                "Refused: macOS Secure Event Input is active (a password or authentication prompt is focused), "
                    + "so computer use synthetic input is blocked."
            )
        }

        // Terminal/iTerm security prompt guard before any synthetic input or wait.
        if CuaDenyList.isTerminalApp(bundleId: app.bundleId) {
            let requestedWindowId = Self.parseWindowId(params["windowId"])
            let appWindows = Self.fetchOnScreenWindows().filter { $0.pid == app.pid }
            let windowTitle =
                (requestedWindowId.flatMap { wid in appWindows.first(where: { $0.windowId == wid })?.title })
                ?? appWindows.first?.title
            if let refusal = CuaDenyList.terminalPromptRefusal(
                windowTitle: windowTitle, textSample: nil, secureInputActive: secureInput)
            {
                throw CuaError.deniedApp(refusal)
            }
        }

        if action == "wait" {
            return try await performWait(params: params, app: app, caller: caller)
        }

        let resolvedTarget = try resolveInputTarget(params: params, app: app, requireExplicitPoint: action == "drag")
        // Security: validate the true element/window owner PID (including live actualPid) before any action.
        let effectivePid =
            if let refEntry = resolvedTarget.refEntry {
                try await Self.resolveLiveOwnerPid(for: refEntry, hostPid: app.pid)
            } else {
                resolvedTarget.ownerPid
            }
        try Self.validateOwnerPid(effectivePid, hostPid: app.pid)

        var dragDestination: (point: CGPoint, refEntry: RefTarget?, ownerPid: pid_t, isRemoteSheet: Bool)?
        if action == "drag" {
            let dest = try resolveDragEndTarget(params: params, app: app)
            let destOwnerPid =
                if let toEntry = dest.refEntry {
                    try await Self.resolveLiveOwnerPid(for: toEntry, hostPid: app.pid)
                } else {
                    dest.ownerPid
                }
            try Self.validateOwnerPid(destOwnerPid, hostPid: app.pid)
            dragDestination = (
                dest.point, dest.refEntry, destOwnerPid,
                dest.isRemoteSheet || Self.isPowerboxProcess(destOwnerPid)
            )
        }

        if let refEntry = resolvedTarget.refEntry, refEntry.isSecure, ["type", "key", "setValue"].contains(action) {
            throw CuaError.deniedApp("Refused: automated typing into secure password fields is blocked by default.")
        }
        if action == "press" || action == "setValue", resolvedTarget.refEntry == nil {
            throw CuaError.invalidArgument("\(action) acts on an element: give its ref from cua_snapshot.")
        }

        let typeTextParam = params["text"] as? String
        let keyParam = params["key"] as? String
        let modifiersParam = (params["modifiers"] as? [String]) ?? []
        let deltaYParam = Int32((params["deltaY"] as? NSNumber)?.intValue ?? -3)
        let deltaXParam = Int32((params["deltaX"] as? NSNumber)?.intValue ?? 0)
        if action == "type", typeTextParam?.isEmpty ?? true {
            throw CuaError.invalidArgument("Specify non-empty text for type action.")
        }
        if action == "key", keyParam?.isEmpty ?? true {
            throw CuaError.invalidArgument("Specify key for key action.")
        }
        if action == "setValue", ((params["value"] as? String) ?? typeTextParam) == nil {
            throw CuaError.invalidArgument("Specify value for setValue.")
        }

        let label =
            resolvedTarget.windowTitle.isEmpty ? app.name : "\(app.name) — \(resolvedTarget.windowTitle)"
        let actionSummary = Self.describeAction(action: action, params: params, refEntry: resolvedTarget.refEntry)
        try await beginActivity("Action refused", caller: caller)
        defer { endActivity() }
        try ensureRunning("Action refused")
        setTarget(
            pid: app.pid, label: label, windowId: resolvedTarget.windowId, windowFrame: resolvedTarget.windowFrame,
            action: actionSummary)
        updatedAt = Self.isoNow()
        notifyStatusChange()

        let requestedForeground = (params["foreground"] as? Bool) ?? false
        let isRemoteTarget =
            resolvedTarget.isRemoteSheet
            || Self.isPowerboxProcess(effectivePid)
            || (dragDestination?.isRemoteSheet == true)
        let useForeground = requestedForeground || isRemoteTarget

        var point = resolvedTarget.point
        var finalToPoint = dragDestination?.point
        let hasRefTarget = resolvedTarget.refEntry != nil
        let checkpoint: InputTransport.Checkpoint = { try await self.ensureRunning("Action stopped") }
        let shouldRestore: InputTransport.ShouldRestore = { await self.canRestoreForegroundState() }

        let delivery: String
        var autoForeground = false

        if action == "setValue" {
            guard let element = resolvedTarget.refEntry?.element,
                let value = (params["value"] as? String) ?? typeTextParam
            else {
                throw CuaError.invalidArgument("Specify value for setValue.")
            }
            try ensureRunning("Action refused")
            try await Task.detached(priority: .userInitiated) {
                try Self.setAXValue(element.element, value)
            }.value
            delivery = "ax"
        } else if action == "press", !useForeground {
            guard let element = resolvedTarget.refEntry?.element else {
                throw CuaError.invalidArgument("press acts on an element: give its ref from cua_snapshot.")
            }
            try ensureRunning("Action refused")
            try await Task.detached(priority: .userInitiated) {
                try Self.pressAX(element.element)
            }.value
            delivery = "ax"
        } else {
            let transport: InputTransport
            if useForeground {
                let axWin = await Task.detached(priority: .userInitiated) {
                    Self.findAXWindow(
                        appPid: app.pid, appName: app.name, windowId: resolvedTarget.windowId,
                        element: resolvedTarget.refEntry?.element.element)
                }.value
                let fgContext = InputTransport.ForegroundContext(
                    appPid: app.pid,
                    targetOwnerPid: effectivePid,
                    toOwnerPid: dragDestination?.ownerPid,
                    axWindow: axWin,
                    targetElement: resolvedTarget.refEntry?.element,
                    toElement: dragDestination?.refEntry?.element)
                transport = .foreground(fgContext, shouldRestore)
                delivery = "foreground"
                autoForeground = !requestedForeground && isRemoteTarget
            } else {
                // The walk up the target's accessibility tree is off the actor, as a snapshot's is: an app that is slow
                // to answer must not hold up a `control` (a kill) meanwhile.
                let needsWebKitScope: Bool
                if let element = resolvedTarget.refEntry?.element {
                    needsWebKitScope = await Task.detached(priority: .userInitiated) {
                        Self.isNonChromiumWebKit(element.element)
                    }.value
                } else {
                    needsWebKitScope = false
                }
                transport = .background(
                    InputTransport.BackgroundTarget(
                        pid: effectivePid,
                        windowId: resolvedTarget.effectiveWindowId,
                        windowFrame: resolvedTarget.effectiveWindowFrame,
                        needsKeyScope: needsWebKitScope))
                delivery = "background"
            }

            // Re-check pause/kill state immediately before posting events; each gesture and character checks again.
            try ensureRunning("Action refused")

            let startPoint = point
            let executeInput: () async throws -> (point: CGPoint, endPoint: CGPoint?) = {
                switch action {
                case "click", "doubleClick", "rightClick", "press":
                    let button: CGMouseButton = action == "rightClick" ? .right : .left
                    let clickCount = action == "doubleClick" ? 2 : 1
                    return try await transport.click(
                        at: startPoint, button: button, clickCount: clickCount, flags: [], checkpoint: checkpoint)
                case "drag":
                    guard let dest = dragDestination else {
                        throw CuaError.invalidArgument("drag requires destination coordinates (toX, toY) or toRef.")
                    }
                    return try await transport.drag(from: startPoint, to: dest.point, checkpoint: checkpoint)
                case "type":
                    guard let text = typeTextParam, !text.isEmpty else {
                        throw CuaError.invalidArgument("Specify non-empty text for type action.")
                    }
                    return try await transport.typeText(
                        text, at: startPoint, clickFirst: hasRefTarget, checkpoint: checkpoint)
                case "key":
                    guard let key = keyParam, !key.isEmpty else {
                        throw CuaError.invalidArgument("Specify key for key action.")
                    }
                    return try await transport.pressKey(
                        named: key, modifierNames: modifiersParam, at: startPoint, checkpoint: checkpoint)
                case "scroll":
                    return try await transport.scroll(
                        at: startPoint, deltaY: deltaYParam, deltaX: deltaXParam, checkpoint: checkpoint)
                default:
                    throw CuaError.invalidArgument("Unsupported action: \(action).")
                }
            }

            let delivered =
                if useForeground {
                    try await withForegroundSlot {
                        try await executeInput()
                    }
                } else {
                    try await executeInput()
                }
            point = delivered.point
            if let end = delivered.endPoint {
                finalToPoint = end
            }
        }

        // The preview after the act, for the Live Viewer: none is taken or kept once the person has stopped it.
        if !(paused || takenOver || killed), ScreenRecordingGrant.shared.granted,
            let encoded = await Self.captureWindowJPEG(
                windowId: resolvedTarget.windowId, bounds: resolvedTarget.windowFrame),
            !(paused || takenOver || killed), lastTargetWindowId == resolvedTarget.windowId
        {
            lastFrameCapturedAt = Date()
            lastFrame = CuaFrameSnapshot(
                image: encoded.base64, mime: "image/jpeg", width: encoded.width, height: encoded.height,
                target: label, action: actionSummary, at: Self.isoNow())
        }

        var response: [String: Any] = [
            "ok": true,
            "pid": Int(app.pid),
            "targetPid": Int(effectivePid),
            "appName": app.name,
            "windowId": Int(resolvedTarget.windowId),
            "action": action,
            "delivery": delivery,
            "summary": actionSummary,
            "point": ["x": Int(point.x.rounded()), "y": Int(point.y.rounded())],
            "paused": paused,
        ]
        if autoForeground {
            response["autoForeground"] = true
        }
        if let finalToPoint {
            response["toPoint"] = ["x": Int(finalToPoint.x.rounded()), "y": Int(finalToPoint.y.rounded())]
        }
        return response
    }

    private func canRestoreForegroundState() -> Bool {
        !(paused || takenOver || killed) && !Task.isCancelled
    }

    // MARK: Wait & LaunchApp Actions

    private func performWait(
        params: [String: Any], app: RunningAppInfo, caller: [Int]
    ) async throws -> [String: Any] {
        let rawText = (params["text"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let waitText: String? = (rawText?.isEmpty == false) ? rawText : nil
        let rawTitle = (params["windowTitle"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let waitWindowTitle: String? = (rawTitle?.isEmpty == false) ? rawTitle : nil
        let rawRef = (params["ref"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let waitRefNormalized: String? =
            (rawRef?.isEmpty == false) ? (rawRef!.hasPrefix("@") ? rawRef! : "@\(rawRef!)") : nil
        let expectedEnabled = params["enabled"] as? Bool
        let requestedWindowId = Self.parseWindowId(params["windowId"])

        guard waitText != nil || waitWindowTitle != nil || waitRefNormalized != nil else {
            throw CuaError.invalidArgument("wait requires at least one condition: text, windowTitle, or ref.")
        }

        var refEntry: RefTarget?
        if let waitRefNormalized {
            guard let found = refsByPid[app.pid]?[waitRefNormalized] else {
                throw CuaError.targetNotFound(
                    "Element ref \(waitRefNormalized) not found for \(app.name). Run cua_snapshot first to refresh element refs."
                )
            }
            try Self.validateOwnerPid(found.ownerPid, hostPid: app.pid)
            refEntry = found
        }

        let requestedTimeout = (params["timeoutMs"] as? NSNumber)?.intValue ?? 5_000
        let timeoutMs = max(100, min(requestedTimeout, 30_000))
        let actionSummary = Self.describeAction(action: "wait", params: params, refEntry: refEntry)
        try await beginActivity("Wait refused", caller: caller)
        defer { endActivity() }
        try ensureRunning("Wait refused")
        setTarget(
            pid: app.pid, label: app.name, windowId: refEntry?.windowId, windowFrame: refEntry?.windowFrame,
            action: actionSummary)
        updatedAt = Self.isoNow()
        notifyStatusChange()

        let start = Date()
        let deadline = start.addingTimeInterval(Double(timeoutMs) / 1000.0)
        let pid = app.pid
        let appName = app.name
        let bundleId = app.bundleId
        let refElementBox = refEntry?.element
        let refOwnerPid = refEntry?.ownerPid ?? pid
        let refWindowId = refEntry?.windowId
        let refWindowFrame = refEntry?.windowFrame

        while true {
            try ensureRunning("Wait stopped")
            if Self.isScreenLocked() {
                throw CuaError.actionFailed("macOS screen is locked; unlock the Mac before running computer use.")
            }

            let secureInputActive =
                CuaDenyList.isTerminalApp(bundleId: bundleId)
                ? await MainActor.run { IsSecureEventInputEnabled() }
                : false
            if secureInputActive,
                let refusal = CuaDenyList.terminalPromptRefusal(
                    windowTitle: nil, textSample: nil, secureInputActive: true)
            {
                throw CuaError.deniedApp(refusal)
            }

            let checkResult: (matched: Bool, windowId: CGWindowID?, windowFrame: CGRect?) =
                try await Task.detached(priority: .userInitiated) {
                    var matchedWindowId: CGWindowID? = refWindowId ?? requestedWindowId
                    var matchedWindowFrame: CGRect? = refWindowFrame

                    // 1. Check `ref` existence / `enabled` state if requested.
                    if let refElementBox {
                        let livePid = Self.actualPid(of: refElementBox.element, fallback: refOwnerPid)
                        try Self.validateOwnerPid(livePid, hostPid: pid)
                        var roleRef: CFTypeRef?
                        let roleErr = AXUIElementCopyAttributeValue(
                            refElementBox.element, kAXRoleAttribute as CFString, &roleRef)
                        try Self.checkAPIDisabled(roleErr)
                        guard roleErr == .success else { return (false, matchedWindowId, matchedWindowFrame) }
                        if let expectedEnabled {
                            var enabledRef: CFTypeRef?
                            let enabledErr = AXUIElementCopyAttributeValue(
                                refElementBox.element, kAXEnabledAttribute as CFString, &enabledRef)
                            try Self.checkAPIDisabled(enabledErr)
                            let actualEnabled =
                                (enabledErr == .success ? (enabledRef as? NSNumber)?.boolValue : nil) ?? true
                            if actualEnabled != expectedEnabled {
                                return (false, matchedWindowId, matchedWindowFrame)
                            }
                        }
                    }

                    // 2. Check `windowTitle` across app windows, sheets, and on-screen windows.
                    if let waitWindowTitle {
                        let needle = waitWindowTitle.lowercased()
                        let match = try Self.findWindowMatchingTitle(
                            pid: pid, appName: appName, needle: needle, requestedWindowId: requestedWindowId)
                        guard let match else { return (false, matchedWindowId, matchedWindowFrame) }
                        matchedWindowId = match.windowId
                        matchedWindowFrame = match.frame
                    }

                    // 3. Check `text` against the target window's AX snapshot.
                    if let waitText {
                        let textWindowId = (matchedWindowId.flatMap { $0 != 0 ? $0 : nil }) ?? requestedWindowId
                        do {
                            let snap = try Self.collectWindowSnapshot(
                                pid: pid, appName: appName, bundleId: bundleId, maxElements: 500,
                                secureInputActive: secureInputActive, requestedWindowId: textWindowId,
                                query: waitText, rootTarget: nil, alreadyTriedEnhancedUI: true)
                            matchedWindowId = snap.windowId
                            matchedWindowFrame = snap.windowFrame
                            let titleHit = snap.windowTitle.localizedCaseInsensitiveContains(waitText)
                            if snap.elements.isEmpty, !titleHit {
                                return (false, matchedWindowId, matchedWindowFrame)
                            }
                        } catch let error as CuaError {
                            if case .targetNotFound = error {
                                return (false, matchedWindowId, matchedWindowFrame)
                            }
                            throw error
                        }
                    }

                    return (true, matchedWindowId, matchedWindowFrame)
                }.value

            try ensureRunning("Wait stopped")
            let elapsedMs = max(0, Int((Date().timeIntervalSince(start) * 1000.0).rounded()))
            if checkResult.matched {
                if let wid = checkResult.windowId, wid != 0 {
                    lastTargetWindowId = wid
                    if let frame = checkResult.windowFrame { lastTargetWindowFrame = frame }
                }
                return [
                    "ok": true,
                    "action": "wait",
                    "delivery": "wait",
                    "pid": Int(app.pid),
                    "targetPid": Int(app.pid),
                    "appName": app.name,
                    "windowId": Int(checkResult.windowId ?? 0),
                    "matched": true,
                    "elapsedMs": elapsedMs,
                    "summary": actionSummary,
                ]
            }

            let remainingSeconds = deadline.timeIntervalSinceNow
            if remainingSeconds <= 0 {
                var conditions: [String] = []
                if let waitText { conditions.append("text \"\(waitText)\"") }
                if let waitWindowTitle { conditions.append("windowTitle \"\(waitWindowTitle)\"") }
                if let waitRefNormalized {
                    if let expectedEnabled {
                        conditions.append("\(waitRefNormalized) enabled=\(expectedEnabled)")
                    } else {
                        conditions.append("\(waitRefNormalized)")
                    }
                }
                throw CuaError.actionFailed(
                    "Wait timed out after \(elapsedMs) ms waiting for \(conditions.joined(separator: ", ")) in \(app.name)."
                )
            }
            let sleepNanos = UInt64(min(0.2, remainingSeconds) * 1_000_000_000)
            try? await Task.sleep(nanoseconds: max(10_000_000, sleepNanos))
        }
    }

    private func performLaunchApp(params: [String: Any], caller: [Int]) async throws -> [String: Any] {
        let rawBundleId = (params["bundleId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let bundleId: String? = (rawBundleId?.isEmpty == false) ? rawBundleId : nil
        let rawAppName = (params["appName"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let appName: String? = (rawAppName?.isEmpty == false) ? rawAppName : nil

        guard bundleId != nil || appName != nil else {
            throw CuaError.invalidArgument("launchApp requires bundleId or appName.")
        }
        if let appName, appName.contains("/") || appName.contains("..") {
            throw CuaError.invalidArgument("Invalid appName: \(appName).")
        }

        // Security check BEFORE any lookup or launch.
        if let reason = CuaDenyList.refusalReason(bundleId: bundleId, name: appName, pid: 0) {
            throw CuaError.deniedApp(reason)
        }
        if let lowerBundle = bundleId?.lowercased(), lowerBundle.contains("openandsavepanelservice") {
            throw CuaError.invalidArgument(
                "Target the host app's bundleId or appName instead of openAndSavePanelService directly.")
        }
        if let lowerName = appName?.lowercased(), lowerName.contains("open and save panel service") {
            throw CuaError.invalidArgument(
                "Target the host app's bundleId or appName instead of Open and Save Panel Service directly.")
        }

        let summaryName = appName ?? bundleId ?? "app"
        let actionSummary = "Launch \(summaryName)"
        try await beginActivity("Launch refused", caller: caller)
        defer { endActivity() }
        try ensureRunning("Launch refused")
        lastAction = actionSummary
        updatedAt = Self.isoNow()
        notifyStatusChange()

        // Check if already running (lookup only; unhide only after re-checking running + deny-list).
        let existing: RunningAppInfo? = await MainActor.run {
            let candidates = NSWorkspace.shared.runningApplications
            let matched: NSRunningApplication?
            if let bundleId {
                matched = candidates.first(where: {
                    $0.bundleIdentifier?.caseInsensitiveCompare(bundleId) == .orderedSame
                })
            } else if let appName {
                matched =
                    candidates.first(where: {
                        $0.activationPolicy == .regular
                            && $0.localizedName?.caseInsensitiveCompare(appName) == .orderedSame
                    })
                    ?? candidates.first(where: {
                        $0.localizedName?.caseInsensitiveCompare(appName) == .orderedSame
                    })
            } else {
                matched = nil
            }
            guard let matched else { return nil }
            return RunningAppInfo(
                pid: matched.processIdentifier,
                bundleId: matched.bundleIdentifier ?? "",
                name: matched.localizedName ?? summaryName,
                active: matched.isActive,
                hidden: matched.isHidden,
                isRegular: matched.activationPolicy == .regular)
        }

        if let existing {
            try ensureRunning("Launch stopped")
            if let reason = CuaDenyList.refusalReason(
                bundleId: existing.bundleId, name: existing.name, pid: existing.pid)
            {
                throw CuaError.deniedApp(reason)
            }
            try Self.validatePidAllowed(existing.pid)
            if Self.isPowerboxProcess(existing.pid) {
                throw CuaError.invalidArgument(
                    "Target the host app instead of openAndSavePanelService directly.")
            }
            if existing.hidden {
                let existingPid = existing.pid
                await MainActor.run {
                    _ = NSRunningApplication(processIdentifier: existingPid)?.unhide()
                }
            }
            setTarget(pid: existing.pid, label: existing.name)
            updatedAt = Self.isoNow()
            notifyStatusChange()
            return [
                "ok": true,
                "action": "launchApp",
                "delivery": "launch",
                "pid": Int(existing.pid),
                "targetPid": Int(existing.pid),
                "bundleId": existing.bundleId,
                "appName": existing.name,
                "launched": false,
                "alreadyRunning": true,
                "summary": "\(existing.name) is already running",
            ]
        }

        // Resolve application bundle URL off MainActor so filesystem scanning never blocks EscapeKillMonitor.
        guard let appURL = await Self.resolveApplicationURL(bundleId: bundleId, appName: appName) else {
            throw CuaError.targetNotFound("Application not found for \(bundleId ?? appName ?? "").")
        }

        // Security check on resolved bundle's Info.plist BEFORE opening!
        let bundle = Bundle(url: appURL)
        let resolvedBundleId = bundle?.bundleIdentifier ?? bundleId ?? ""
        let resolvedName =
            (bundle?.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String)
            ?? (bundle?.object(forInfoDictionaryKey: "CFBundleName") as? String)
            ?? appURL.deletingPathExtension().lastPathComponent
        if let reason = CuaDenyList.refusalReason(bundleId: resolvedBundleId, name: resolvedName, pid: 0) {
            throw CuaError.deniedApp(reason)
        }

        try ensureRunning("Launch stopped")
        let launched = try await Self.openAppInBackground(at: appURL)
        try ensureRunning("Launch stopped")

        let finalBundleId = launched.bundleId.isEmpty ? resolvedBundleId : launched.bundleId
        let finalName = launched.name.isEmpty ? resolvedName : launched.name
        if let reason = CuaDenyList.refusalReason(bundleId: finalBundleId, name: finalName, pid: launched.pid) {
            throw CuaError.deniedApp(reason)
        }
        try Self.validatePidAllowed(launched.pid)
        if Self.isPowerboxProcess(launched.pid) {
            throw CuaError.invalidArgument(
                "Target the host app instead of openAndSavePanelService directly.")
        }
        setTarget(pid: launched.pid, label: finalName)
        updatedAt = Self.isoNow()
        notifyStatusChange()
        return [
            "ok": true,
            "action": "launchApp",
            "delivery": "launch",
            "pid": Int(launched.pid),
            "targetPid": Int(launched.pid),
            "bundleId": finalBundleId,
            "appName": finalName,
            "launched": true,
            "alreadyRunning": false,
            "summary": "Launched \(finalName)",
        ]
    }

    private static func resolveApplicationURL(bundleId: String?, appName: String?) async -> URL? {
        if let bundleId {
            let url = await MainActor.run {
                NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleId)
            }
            if let url { return url }
        }
        guard let appName else { return nil }
        return await Task.detached(priority: .userInitiated) {
            let cleanName = appName.hasSuffix(".app") ? String(appName.dropLast(4)) : appName
            let homeApps = FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Applications")
            let searchDirs = [
                URL(fileURLWithPath: "/Applications", isDirectory: true),
                URL(fileURLWithPath: "/System/Applications", isDirectory: true),
                URL(fileURLWithPath: "/System/Applications/Utilities", isDirectory: true),
                homeApps,
            ]
            // Exact filename match first.
            for dir in searchDirs {
                let direct = dir.appendingPathComponent("\(cleanName).app")
                if FileManager.default.fileExists(atPath: direct.path) {
                    return direct
                }
            }
            // Case-insensitive scan over bundle filename and Info.plist display/bundle name.
            for dir in searchDirs {
                guard
                    let items = try? FileManager.default.contentsOfDirectory(
                        at: dir, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles])
                else { continue }
                for item in items where item.pathExtension.caseInsensitiveCompare("app") == .orderedSame {
                    let stem = item.deletingPathExtension().lastPathComponent
                    if stem.caseInsensitiveCompare(cleanName) == .orderedSame { return item }
                    if let bundle = Bundle(url: item) {
                        if let display = bundle.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String,
                            display.caseInsensitiveCompare(cleanName) == .orderedSame
                        {
                            return item
                        }
                        if let name = bundle.object(forInfoDictionaryKey: "CFBundleName") as? String,
                            name.caseInsensitiveCompare(cleanName) == .orderedSame
                        {
                            return item
                        }
                    }
                }
            }
            return nil
        }.value
    }

    @MainActor
    private static func openAppInBackground(at url: URL) async throws -> RunningAppInfo {
        let config = NSWorkspace.OpenConfiguration()
        config.activates = false
        config.hides = false
        let launched = try await NSWorkspace.shared.openApplication(at: url, configuration: config)
        for _ in 0..<30 {
            if launched.isFinishedLaunching || launched.isTerminated { break }
            try? await Task.sleep(nanoseconds: 100_000_000)
        }
        return RunningAppInfo(
            pid: launched.processIdentifier,
            bundleId: launched.bundleIdentifier ?? "",
            name: launched.localizedName ?? url.deletingPathExtension().lastPathComponent,
            active: launched.isActive,
            hidden: launched.isHidden,
            isRegular: launched.activationPolicy == .regular)
    }

    // MARK: Target Resolution

    private nonisolated static func parseWindowId(_ raw: Any?) -> CGWindowID? {
        guard let num = raw as? NSNumber else { return nil }
        let val = num.int64Value
        guard val > 0, let wid = CGWindowID(exactly: val) else { return nil }
        return wid
    }

    private func resolveTargetApp(params: [String: Any]) async throws -> RunningAppInfo {
        let apps = await Self.fetchRegularApps()
        if let pidNum = params["pid"] as? NSNumber {
            let pid = pid_t(pidNum.int32Value)
            if let found = apps.first(where: { $0.pid == pid }) { return found }
            let running = await MainActor.run {
                NSRunningApplication(processIdentifier: pid).map {
                    RunningAppInfo(
                        pid: pid, bundleId: $0.bundleIdentifier ?? "", name: $0.localizedName ?? "PID \(pid)",
                        active: $0.isActive, hidden: $0.isHidden, isRegular: $0.activationPolicy == .regular)
                }
            }
            if let running { return running }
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

    private struct ResolvedInputTarget: Sendable {
        let windowId: CGWindowID
        let effectiveWindowId: CGWindowID
        let windowFrame: CGRect
        let effectiveWindowFrame: CGRect
        let windowTitle: String
        let point: CGPoint
        let ownerPid: pid_t
        let isRemoteSheet: Bool
        let refEntry: RefTarget?
    }

    private func resolveInputTarget(
        params: [String: Any], app: RunningAppInfo, requireExplicitPoint: Bool = false
    ) throws -> ResolvedInputTarget {
        if let rawRef = (params["ref"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !rawRef.isEmpty {
            let normalized = rawRef.hasPrefix("@") ? rawRef : "@\(rawRef)"
            guard let entry = refsByPid[app.pid]?[normalized] else {
                throw CuaError.targetNotFound(
                    "Element ref \(normalized) not found for \(app.name). Run cua_snapshot first to refresh element refs."
                )
            }
            let center = CGPoint(x: entry.frame.midX, y: entry.frame.midY)
            return ResolvedInputTarget(
                windowId: entry.windowId,
                effectiveWindowId: entry.elementWindowId != 0 ? entry.elementWindowId : entry.windowId,
                windowFrame: entry.windowFrame,
                effectiveWindowFrame: entry.elementWindowFrame.isEmpty ? entry.windowFrame : entry.elementWindowFrame,
                windowTitle: entry.windowTitle,
                point: center,
                ownerPid: entry.ownerPid,
                isRemoteSheet: entry.isRemoteSheet,
                refEntry: entry)
        }

        let xNum = (params["x"] as? NSNumber)?.doubleValue
        let yNum = (params["y"] as? NSNumber)?.doubleValue
        if requireExplicitPoint, xNum == nil || yNum == nil {
            throw CuaError.invalidArgument("drag requires start coordinates (x, y) or a start ref.")
        }

        let allWindows = Self.fetchOnScreenWindows()
        let requestedWindowId = Self.parseWindowId(params["windowId"])
        let chosenWindow: WindowRecord
        var isRemote = false

        if let requestedWindowId {
            if let ownWin = allWindows.first(where: { $0.windowId == requestedWindowId && $0.pid == app.pid }) {
                chosenWindow = ownWin
            } else if let remoteWin = allWindows.first(where: { $0.windowId == requestedWindowId }),
                Self.isPowerboxProcess(remoteWin.pid)
            {
                try Self.validatePidAllowed(remoteWin.pid)
                guard
                    Self.powerboxBelongsToHost(
                        pbWindow: remoteWin, allWindows: allWindows, hostPid: app.pid, hostName: app.name)
                else {
                    throw CuaError.targetNotFound(
                        "Window \(requestedWindowId) does not belong to \(app.name) (pid \(app.pid)).")
                }
                chosenWindow = remoteWin
                isRemote = true
            } else {
                throw CuaError.targetNotFound(
                    "No visible window \(requestedWindowId) found for \(app.name) (pid \(app.pid)).")
            }
        } else if let firstOwnIdx = allWindows.firstIndex(where: { $0.pid == app.pid }) {
            let firstOwn = allWindows[firstOwnIdx]
            if let pbAbove = allWindows[..<firstOwnIdx].first(where: {
                Self.isPowerboxProcess($0.pid)
                    && Self.powerboxBelongsToHost(
                        pbWindow: $0, allWindows: allWindows, hostPid: app.pid, hostName: app.name)
            }) {
                if xNum == nil && yNum == nil {
                    // No explicit coordinates (e.g. `key` / `type`): target the topmost attached Powerbox sheet.
                    chosenWindow = pbAbove
                    isRemote = true
                } else if let xNum, let yNum, pbAbove.frame.contains(CGPoint(x: xNum, y: yNum)) {
                    chosenWindow = pbAbove
                    isRemote = true
                } else {
                    chosenWindow = firstOwn
                }
            } else {
                chosenWindow = firstOwn
            }
        } else if let pbWin = allWindows.first(where: {
            Self.isPowerboxProcess($0.pid)
                && Self.powerboxBelongsToHost(
                    pbWindow: $0, allWindows: allWindows, hostPid: app.pid, hostName: app.name)
        }) {
            chosenWindow = pbWin
            isRemote = true
        } else {
            throw CuaError.targetNotFound("No visible on-screen window found for \(app.name) (pid \(app.pid)).")
        }

        let point: CGPoint
        if let xNum, let yNum {
            point = CGPoint(x: xNum, y: yNum)
        } else {
            point = CGPoint(x: chosenWindow.frame.midX, y: chosenWindow.frame.midY)
        }

        // If acting by coordinates without explicit windowId and point hits a host-owned Powerbox sheet on this app,
        // flag it as remote so foreground HID delivery engages automatically.
        var ownerPid = chosenWindow.pid
        var effectiveWindowId = chosenWindow.windowId
        var effectiveWindowFrame = chosenWindow.frame
        if !isRemote, xNum != nil, yNum != nil {
            if let pbHit = allWindows.first(where: {
                Self.isPowerboxProcess($0.pid) && $0.frame.contains(point)
                    && Self.powerboxBelongsToHost(
                        pbWindow: $0, allWindows: allWindows, hostPid: app.pid, hostName: app.name)
            }) {
                isRemote = true
                ownerPid = pbHit.pid
                effectiveWindowId = pbHit.windowId
                effectiveWindowFrame = pbHit.frame
            }
        }

        return ResolvedInputTarget(
            windowId: chosenWindow.windowId,
            effectiveWindowId: effectiveWindowId,
            windowFrame: chosenWindow.frame,
            effectiveWindowFrame: effectiveWindowFrame,
            windowTitle: chosenWindow.title,
            point: point,
            ownerPid: ownerPid,
            isRemoteSheet: isRemote || Self.isPowerboxProcess(ownerPid),
            refEntry: nil)
    }

    private func resolveDragEndTarget(params: [String: Any], app: RunningAppInfo) throws -> (
        point: CGPoint, refEntry: RefTarget?, ownerPid: pid_t, isRemoteSheet: Bool
    ) {
        if let rawToRef = (params["toRef"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
            !rawToRef.isEmpty
        {
            let normalized = rawToRef.hasPrefix("@") ? rawToRef : "@\(rawToRef)"
            guard let entry = refsByPid[app.pid]?[normalized] else {
                throw CuaError.targetNotFound(
                    "Destination ref \(normalized) not found for \(app.name). Run cua_snapshot first to refresh element refs."
                )
            }
            return (CGPoint(x: entry.frame.midX, y: entry.frame.midY), entry, entry.ownerPid, entry.isRemoteSheet)
        }
        guard let toX = (params["toX"] as? NSNumber)?.doubleValue,
            let toY = (params["toY"] as? NSNumber)?.doubleValue
        else {
            throw CuaError.invalidArgument("drag requires destination coordinates (toX, toY) or toRef.")
        }
        let point = CGPoint(x: toX, y: toY)
        let allWindows = Self.fetchOnScreenWindows()
        if let pbHit = allWindows.first(where: {
            Self.isPowerboxProcess($0.pid) && $0.frame.contains(point)
                && Self.powerboxBelongsToHost(
                    pbWindow: $0, allWindows: allWindows, hostPid: app.pid, hostName: app.name)
        }) {
            return (point, nil, pbHit.pid, true)
        }
        return (point, nil, app.pid, false)
    }

    // MARK: Process Identity & Powerbox Helpers

    fileprivate nonisolated static func actualPid(of element: AXUIElement, fallback: pid_t) -> pid_t {
        if let getActualPid = BackgroundSymbols.shared.axGetActualPid {
            var pid: pid_t = 0
            if getActualPid(element, &pid) == .success, pid > 0 { return pid }
        }
        var pid: pid_t = 0
        if AXUIElementGetPid(element, &pid) == .success, pid > 0 { return pid }
        return fallback
    }

    private nonisolated static func processIdentity(for pid: pid_t) -> (bundleId: String?, name: String?) {
        let running = NSRunningApplication(processIdentifier: pid)
        if let bundleId = running?.bundleIdentifier, !bundleId.isEmpty {
            return (bundleId, running?.localizedName)
        }
        var pathBuffer = [CChar](repeating: 0, count: Int(MAXPATHLEN) * 4)
        let len = proc_pidpath(pid, &pathBuffer, UInt32(pathBuffer.count))
        if len > 0 {
            let exePath = String(
                decoding: pathBuffer.prefix(Int(len)).map { UInt8(bitPattern: $0) }, as: UTF8.self)
            let exeURL = URL(fileURLWithPath: exePath)
            var current = exeURL
            var bundleId: String?
            for _ in 0..<8 {
                current.deleteLastPathComponent()
                let ext = current.pathExtension.lowercased()
                if ext == "app" || ext == "xpc" || ext == "bundle" || ext == "appex" {
                    if let id = Bundle(url: current)?.bundleIdentifier, !id.isEmpty {
                        bundleId = id
                        break
                    }
                }
            }
            return (bundleId ?? running?.bundleIdentifier, running?.localizedName ?? exeURL.lastPathComponent)
        }
        return (running?.bundleIdentifier, running?.localizedName)
    }

    fileprivate nonisolated static func isPowerboxProcess(_ pid: pid_t) -> Bool {
        guard pid > 0 else { return false }
        let bundleId =
            NSRunningApplication(processIdentifier: pid)?.bundleIdentifier?.lowercased()
            ?? processIdentity(for: pid).bundleId?.lowercased()
        guard let bundleId else { return false }
        return bundleId == "com.apple.appkit.xpc.openandsavepanelservice"
            || bundleId.contains("openandsavepanelservice")
    }

    /// Extracts `<HostAppName>` from macOS's per-app Powerbox name `"Open and Save Panel Service (<HostAppName>)"`
    /// (supporting both ASCII `()` and full-width CJK `（）` parentheses).
    private nonisolated static func powerboxHostName(for pid: pid_t) -> String? {
        guard isPowerboxProcess(pid) else { return nil }
        guard let name = NSRunningApplication(processIdentifier: pid)?.localizedName else { return nil }
        let pairs: [(Character, Character)] = [("(", ")"), ("\u{FF08}", "\u{FF09}")]
        for (openChar, closeChar) in pairs {
            if let openIdx = name.firstIndex(of: openChar), let closeIdx = name.lastIndex(of: closeChar),
                openIdx < closeIdx
            {
                let host = name[name.index(after: openIdx)..<closeIdx].trimmingCharacters(in: .whitespacesAndNewlines)
                if !host.isEmpty { return host }
            }
        }
        return nil
    }

    /// Returns a refusal reason if `pid` is a Powerbox process whose host app cannot be verified (fail-closed) or is on
    /// `CuaDenyList` / matches the name of any currently running denied app (e.g. Poly, PolyTest, Keychain Access,
    /// 1Password, System Settings).
    private nonisolated static func powerboxDeniedHostReason(
        for pid: pid_t, runningApps: [RunningAppInfo]? = nil
    ) -> String? {
        guard let hostName = powerboxHostName(for: pid) else {
            return "Refused: file panel host app could not be verified, so computer use blocks it by default."
        }
        let message =
            "Refused: file panel belongs to \(hostName), which is protected by Poly's default security deny-list."
        if CuaDenyList.refusalReason(bundleId: nil, name: hostName, pid: 0) != nil {
            return message
        }
        let candidates: [(pid: pid_t, bundleId: String?, name: String)] =
            runningApps?.map { ($0.pid, $0.bundleId, $0.name) }
            ?? NSWorkspace.shared.runningApplications.map {
                ($0.processIdentifier, $0.bundleIdentifier, $0.localizedName ?? "")
            }
        for app in candidates {
            if CuaDenyList.refusalReason(bundleId: app.bundleId, name: app.name, pid: app.pid) != nil,
                !app.name.isEmpty,
                app.name.caseInsensitiveCompare(hostName) == .orderedSame
            {
                return message
            }
        }
        return nil
    }

    /// Strict fail-closed Powerbox host-ownership check:
    /// Requires a verified non-denied `powerboxHostName` matching `hostName` case-insensitively. When one running
    /// regular app holds that name, requires `hostPid` to be that app (even when another app such as Poly sits
    /// frontmost between the background app and its floating/standalone `NSOpenPanel`). If multiple regular apps share
    /// that exact name, tie-breaks by checking whether `hostPid` is the nearest same-name PID below `pbWindow`
    /// (ignoring overlay layers `>= dockLayer`). Never falls back to unverified z-order attribution.
    private nonisolated static func powerboxBelongsToHost(
        pbWindow: WindowRecord,
        allWindows: [WindowRecord],
        hostPid: pid_t,
        hostName: String,
        runningApps: [RunningAppInfo]? = nil
    ) -> Bool {
        guard isPowerboxProcess(pbWindow.pid) else { return false }
        guard powerboxDeniedHostReason(for: pbWindow.pid, runningApps: runningApps) == nil else { return false }
        guard let pbHost = powerboxHostName(for: pbWindow.pid), !hostName.isEmpty,
            pbHost.caseInsensitiveCompare(hostName) == .orderedSame
        else { return false }
        let dockLayer = Int(CGWindowLevelForKey(.dockWindow))
        let sameNameRegularPids: Set<pid_t>
        if let runningApps {
            sameNameRegularPids = Set(
                runningApps.compactMap { app -> pid_t? in
                    guard app.isRegular, app.name.caseInsensitiveCompare(pbHost) == .orderedSame else {
                        return nil
                    }
                    return app.pid
                })
        } else {
            sameNameRegularPids = Set(
                NSWorkspace.shared.runningApplications.compactMap { app -> pid_t? in
                    guard app.activationPolicy == .regular,
                        let name = app.localizedName,
                        name.caseInsensitiveCompare(pbHost) == .orderedSame
                    else { return nil }
                    return app.processIdentifier
                })
        }
        if sameNameRegularPids.count == 1 {
            return sameNameRegularPids.contains(hostPid)
        }
        guard sameNameRegularPids.count > 1,
            let pbIdx = allWindows.firstIndex(where: { $0.windowId == pbWindow.windowId })
        else { return false }
        let nearestSameNameBelow = allWindows[(pbIdx + 1)...].first {
            $0.layer < dockLayer && !isPowerboxProcess($0.pid) && sameNameRegularPids.contains($0.pid)
        }
        return nearestSameNameBelow?.pid == hostPid
    }

    private nonisolated static func pidRefusalReason(
        for pid: pid_t, runningApps: [RunningAppInfo]? = nil
    ) -> String? {
        guard pid > 0 else { return nil }
        let identity = processIdentity(for: pid)
        if let reason = CuaDenyList.refusalReason(bundleId: identity.bundleId, name: identity.name, pid: pid) {
            return reason
        }
        if isPowerboxProcess(pid), let reason = powerboxDeniedHostReason(for: pid, runningApps: runningApps) {
            return reason
        }
        return nil
    }

    fileprivate nonisolated static func validatePidAllowed(_ pid: pid_t) throws {
        if let reason = pidRefusalReason(for: pid) {
            throw CuaError.deniedApp(reason)
        }
    }

    private nonisolated static func validateOwnerPid(_ ownerPid: pid_t, hostPid: pid_t) throws {
        guard ownerPid > 0, ownerPid != hostPid else { return }
        try validatePidAllowed(ownerPid)
    }

    private nonisolated static func resolveLiveOwnerPid(for entry: RefTarget, hostPid: pid_t) async throws -> pid_t {
        let livePid = await Task.detached(priority: .userInitiated) {
            actualPid(of: entry.element.element, fallback: entry.ownerPid)
        }.value
        try validateOwnerPid(entry.ownerPid, hostPid: hostPid)
        try validateOwnerPid(livePid, hostPid: hostPid)
        return (livePid == hostPid && isPowerboxProcess(entry.ownerPid)) ? entry.ownerPid : livePid
    }

    private nonisolated static func orderedAXWindows(of appElement: AXUIElement) throws -> [AXUIElement] {
        var ordered: [AXUIElement] = []
        var seen = Set<AXElementBox>()
        func add(_ el: AXUIElement) {
            if seen.insert(AXElementBox(el)).inserted { ordered.append(el) }
        }
        for attr in [kAXFocusedWindowAttribute, kAXMainWindowAttribute] {
            var ref: CFTypeRef?
            let err = AXUIElementCopyAttributeValue(appElement, attr as CFString, &ref)
            try checkAPIDisabled(err)
            if err == .success, let ref, CFGetTypeID(ref) == AXUIElementGetTypeID() {
                add(ref as! AXUIElement)
            }
        }
        var listRef: CFTypeRef?
        let listErr = AXUIElementCopyAttributeValue(appElement, kAXWindowsAttribute as CFString, &listRef)
        try checkAPIDisabled(listErr)
        if listErr == .success, let list = listRef as? [AXUIElement] {
            for win in list { add(win) }
        }
        return ordered
    }

    private nonisolated static func findAXWindow(
        appPid: pid_t, appName: String, windowId: CGWindowID, element: AXUIElement?
    ) -> AXElementBox? {
        if let element {
            var winRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(element, kAXWindowAttribute as CFString, &winRef) == .success,
                let winRef, CFGetTypeID(winRef) == AXUIElementGetTypeID()
            {
                return AXElementBox(winRef as! AXUIElement)
            }
        }
        let appElement = AXUIElementCreateApplication(appPid)
        AXUIElementSetMessagingTimeout(appElement, 1.0)
        let allWindows = fetchOnScreenWindows()
        if let selected = try? primaryAXWindow(
            of: appElement, hostPid: appPid, hostName: appName, requestedWindowId: windowId != 0 ? windowId : nil,
            allWindows: allWindows)
        {
            return AXElementBox(selected.element)
        }
        return nil
    }

    private nonisolated static func findWindowMatchingTitle(
        pid: pid_t, appName: String, needle: String, requestedWindowId: CGWindowID?
    ) throws -> (windowId: CGWindowID, frame: CGRect)? {
        let allWindows = fetchOnScreenWindows()
        let matchingWindows = allWindows.filter { win in
            win.pid == pid
                || (isPowerboxProcess(win.pid)
                    && powerboxBelongsToHost(pbWindow: win, allWindows: allWindows, hostPid: pid, hostName: appName))
        }
        for win in matchingWindows {
            if let requestedWindowId, win.windowId != requestedWindowId { continue }
            if win.title.lowercased().contains(needle) {
                return (win.windowId, win.frame)
            }
        }
        let appElement = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appElement, 1.5)
        var candidates: [AXUIElement] = []
        var seen = Set<AXElementBox>()
        for win in try orderedAXWindows(of: appElement) {
            for sheet in axSheets(of: win) where seen.insert(AXElementBox(sheet)).inserted {
                candidates.append(sheet)
            }
            if seen.insert(AXElementBox(win)).inserted {
                candidates.append(win)
            }
        }
        for candidate in candidates {
            let ownerPid = actualPid(of: candidate, fallback: pid)
            if ownerPid != pid, pidRefusalReason(for: ownerPid) != nil { continue }
            let wid = axWindowID(of: candidate) ?? 0
            if let requestedWindowId, wid != requestedWindowId { continue }
            if let title = axString(candidate, kAXTitleAttribute), title.lowercased().contains(needle) {
                let frame =
                    axFrame(of: candidate) ?? matchingWindows.first(where: { $0.windowId == wid })?.frame ?? .zero
                return (wid, frame)
            }
        }
        return nil
    }

    // MARK: AX Tree Collection (Off-Main-Thread)

    private struct CollectedSnapshot: Sendable {
        let windowId: CGWindowID
        let windowTitle: String
        let windowFrame: CGRect
        let isSheet: Bool
        let isRemoteSheet: Bool
        let truncated: Bool
        let omittedCount: Int
        let triedEnhancedUI: Bool
        let elements: [SnapshotElementData]
    }

    private struct PrimaryWindowSelection {
        let element: AXUIElement
        let isSheet: Bool
        let isRemoteSheet: Bool
        var fallbackWindowId: CGWindowID? = nil
    }

    private struct WalkState {
        var visited = 0
        var visitedElements = Set<AXElementBox>()
        var results: [SnapshotElementData] = []
        var alike: [String: Int] = [:]
        var pidDeniedCache: [pid_t: Bool]
        var pidPowerboxCache: [pid_t: Bool]
        var truncated = false
        var omittedCount = 0
        var sawPowerbox = false
        var firstPowerboxPid: pid_t?

        mutating func isPidDenied(_ checkPid: pid_t, hostPid: pid_t) -> Bool {
            guard checkPid > 0, checkPid != hostPid else { return false }
            if let cached = pidDeniedCache[checkPid] { return cached }
            let denied = CuaEngine.pidRefusalReason(for: checkPid) != nil
            pidDeniedCache[checkPid] = denied
            return denied
        }

        mutating func isPowerbox(_ checkPid: pid_t) -> Bool {
            if let cached = pidPowerboxCache[checkPid] { return cached }
            let value = CuaEngine.isPowerboxProcess(checkPid)
            pidPowerboxCache[checkPid] = value
            return value
        }
    }

    private nonisolated static func collectWindowSnapshot(
        pid: pid_t,
        appName: String,
        bundleId: String,
        maxElements: Int,
        secureInputActive: Bool,
        requestedWindowId: CGWindowID?,
        query: String?,
        rootTarget: RefTarget?,
        alreadyTriedEnhancedUI: Bool
    ) throws -> CollectedSnapshot {
        let appElement = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appElement, 2.0)

        // Enable manual accessibility for Chromium/Electron windows when supported.
        var manualSettable: DarwinBoolean = false
        let manualCheck = AXUIElementIsAttributeSettable(
            appElement, "AXManualAccessibility" as CFString, &manualSettable)
        try checkAPIDisabled(manualCheck)
        if manualCheck == .success, manualSettable.boolValue {
            let setErr = AXUIElementSetAttributeValue(
                appElement, "AXManualAccessibility" as CFString, kCFBooleanTrue)
            try checkAPIDisabled(setErr)
        }

        let allWindows = fetchOnScreenWindows()
        let allWindowsById = Dictionary(allWindows.map { ($0.windowId, $0) }, uniquingKeysWith: { a, _ in a })
        let appWindows = allWindows.filter { $0.pid == pid }

        let walkRoot: AXUIElement?
        let windowId: CGWindowID
        let windowTitle: String
        let windowFrame: CGRect
        let isSheet: Bool
        var isRemoteSheet: Bool

        if let rootTarget {
            let el = rootTarget.element.element
            let ownerPid = actualPid(of: el, fallback: pid)
            try validateOwnerPid(ownerPid, hostPid: pid)
            var roleCheckRef: CFTypeRef?
            let roleCheckErr = AXUIElementCopyAttributeValue(el, kAXRoleAttribute as CFString, &roleCheckRef)
            try checkAPIDisabled(roleCheckErr)
            guard roleCheckErr == .success else {
                throw CuaError.targetNotFound(
                    "rootRef is no longer valid in \(appName). Run cua_snapshot first to refresh element refs.")
            }
            let elWinId = axWindowID(of: el)
            if let elWinId, let winRec = allWindowsById[elWinId] {
                try validateOwnerPid(winRec.pid, hostPid: pid)
            }
            walkRoot = el
            windowId = rootTarget.windowId != 0 ? rootTarget.windowId : (elWinId ?? appWindows.first?.windowId ?? 0)
            if let winRec = allWindowsById[windowId] {
                try validateOwnerPid(winRec.pid, hostPid: pid)
            }
            windowTitle =
                !rootTarget.windowTitle.isEmpty
                ? rootTarget.windowTitle
                : (allWindowsById[windowId]?.title ?? appWindows.first?.title ?? "")
            windowFrame =
                !rootTarget.windowFrame.isEmpty
                ? rootTarget.windowFrame
                : (allWindowsById[windowId]?.frame ?? axFrame(of: el) ?? .zero)
            isSheet = rootTarget.isRemoteSheet
            isRemoteSheet = rootTarget.isRemoteSheet || isPowerboxProcess(ownerPid)
        } else {
            let selection = try primaryAXWindow(
                of: appElement, hostPid: pid, hostName: appName, requestedWindowId: requestedWindowId,
                allWindows: allWindows)
            if requestedWindowId != nil, selection == nil {
                throw CuaError.targetNotFound(
                    "Window \(requestedWindowId!) not found for \(appName) (pid \(pid)).")
            }
            if let selection {
                let rootOwnerPid = actualPid(of: selection.element, fallback: pid)
                try validateOwnerPid(rootOwnerPid, hostPid: pid)
                if let wid = axWindowID(of: selection.element), let winRec = allWindowsById[wid] {
                    try validateOwnerPid(winRec.pid, hostPid: pid)
                }
            }
            walkRoot = selection?.element
            let axWindowId = selection.flatMap { axWindowID(of: $0.element) ?? $0.fallbackWindowId }
            let matchedCGWindow =
                (requestedWindowId.flatMap { allWindowsById[$0] })
                ?? (axWindowId.flatMap { allWindowsById[$0] })
                ?? appWindows.first
            guard let resolvedWindowId = requestedWindowId ?? axWindowId ?? matchedCGWindow?.windowId else {
                throw CuaError.targetNotFound("No accessible window found for \(appName) (pid \(pid)).")
            }
            if let cgOwner = allWindowsById[resolvedWindowId]?.pid {
                try validateOwnerPid(cgOwner, hostPid: pid)
            }
            windowId = resolvedWindowId
            windowTitle =
                (selection.flatMap { axString($0.element, kAXTitleAttribute) })
                ?? matchedCGWindow?.title
                ?? ""
            windowFrame =
                (selection.flatMap { axFrame(of: $0.element) })
                ?? matchedCGWindow?.frame
                ?? .zero
            isSheet = selection?.isSheet ?? false
            isRemoteSheet =
                (selection?.isRemoteSheet ?? false)
                || (allWindowsById[resolvedWindowId].map { isPowerboxProcess($0.pid) } ?? false)
        }

        let isTerminal = CuaDenyList.isTerminalApp(bundleId: bundleId)
        if isTerminal {
            if let refusal = CuaDenyList.terminalPromptRefusal(
                windowTitle: windowTitle, textSample: nil, secureInputActive: secureInputActive)
            {
                throw CuaError.deniedApp(refusal)
            }
        }

        let queryLower = query?.lowercased()
        let hostIsPowerbox = isPowerboxProcess(pid)

        func runWalk() throws -> WalkState {
            var state = WalkState(pidDeniedCache: [pid: false], pidPowerboxCache: [pid: hostIsPowerbox])
            if let root = walkRoot {
                try walkAX(
                    element: root, depth: 0, hostPid: pid, defaultWindowId: windowId,
                    defaultWindowFrame: windowFrame, inRemoteSheet: isRemoteSheet, maxElements: maxElements,
                    queryLower: queryLower, allWindowsById: allWindowsById, state: &state)
            }
            return state
        }

        var walkState = try runWalk()

        // Orca's Electron/Chromium/Java fallback: only when an uninitialized full-window walk returned an empty or
        // chrome-only tree (<= 3 elements) and we haven't already tried `AXEnhancedUserInterface` for this PID.
        var triedEnhancedUI = alreadyTriedEnhancedUI
        if walkRoot != nil, queryLower == nil, rootTarget == nil, walkState.results.count <= 3, !alreadyTriedEnhancedUI
        {
            triedEnhancedUI = true
            var enhancedSettable: DarwinBoolean = false
            let enhancedCheck = AXUIElementIsAttributeSettable(
                appElement, "AXEnhancedUserInterface" as CFString, &enhancedSettable)
            try checkAPIDisabled(enhancedCheck)
            if enhancedCheck == .success, enhancedSettable.boolValue {
                let setErr = AXUIElementSetAttributeValue(
                    appElement, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
                try checkAPIDisabled(setErr)
                if setErr == .success {
                    walkState = try runWalk()
                }
            }
        }

        // If any walked element belonged to Powerbox (or a host-owned Powerbox CGWindow matches `windowFrame`,
        // including standalone `NSOpenPanel` `AXStandardWindow`s), propagate `isRemoteSheet` across all elements so
        // accessory/wrapper buttons escalate cleanly to foreground HID delivery.
        var matchingPowerboxPid: pid_t? = walkState.firstPowerboxPid
        if !isRemoteSheet {
            if walkState.sawPowerbox {
                isRemoteSheet = true
            } else if !windowFrame.isEmpty,
                let matchingPB = allWindows.first(where: { win in
                    isPowerboxProcess(win.pid)
                        && powerboxBelongsToHost(
                            pbWindow: win, allWindows: allWindows, hostPid: pid, hostName: appName)
                        && win.frame.intersects(windowFrame)
                        && abs(win.frame.midX - windowFrame.midX) < 40
                        && abs(win.frame.midY - windowFrame.midY) < 40
                })
            {
                isRemoteSheet = true
                matchingPowerboxPid = matchingPB.pid
            }
        } else if matchingPowerboxPid == nil,
            let winRec = allWindowsById[windowId], isPowerboxProcess(winRec.pid)
        {
            matchingPowerboxPid = winRec.pid
        }

        var collected = walkState.results
        if isRemoteSheet {
            for idx in collected.indices {
                collected[idx].isRemoteSheet = true
                if collected[idx].ownerPid == pid, let pbPid = matchingPowerboxPid {
                    collected[idx].ownerPid = pbPid
                }
            }
        }

        if isTerminal {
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
            windowId: windowId,
            windowTitle: windowTitle,
            windowFrame: windowFrame,
            isSheet: isSheet,
            isRemoteSheet: isRemoteSheet,
            truncated: walkState.truncated,
            omittedCount: walkState.omittedCount,
            triedEnhancedUI: triedEnhancedUI,
            elements: collected)
    }

    private nonisolated static func walkAX(
        element: AXUIElement,
        depth: Int,
        hostPid: pid_t,
        defaultWindowId: CGWindowID,
        defaultWindowFrame: CGRect,
        inRemoteSheet: Bool,
        maxElements: Int,
        queryLower: String?,
        allWindowsById: [CGWindowID: WindowRecord],
        state: inout WalkState
    ) throws {
        if depth > maxDepth {
            state.truncated = true
            return
        }
        if state.visited >= maxVisitedNodes {
            state.truncated = true
            return
        }
        let box = AXElementBox(element)
        guard state.visitedElements.insert(box).inserted else { return }

        // CRITICAL SECURITY CHECK: validate element & window owner PIDs against CuaDenyList BEFORE reading attributes.
        var ownerPid = actualPid(of: element, fallback: hostPid)
        if state.isPidDenied(ownerPid, hostPid: hostPid) { return }

        let elemWindowId = axWindowID(of: element) ?? defaultWindowId
        if let winOwnerPid = allWindowsById[elemWindowId]?.pid, winOwnerPid != hostPid {
            if state.isPidDenied(winOwnerPid, hostPid: hostPid) { return }
            if ownerPid == hostPid, state.isPowerbox(winOwnerPid) {
                ownerPid = winOwnerPid
            }
        }

        state.visited += 1

        var roleRef: CFTypeRef?
        let roleErr = AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &roleRef)
        try checkAPIDisabled(roleErr)
        let role = (roleErr == .success ? roleRef as? String : nil) ?? ""

        let isPowerbox = state.isPowerbox(ownerPid)
        if isPowerbox {
            state.sawPowerbox = true
            if state.firstPowerboxPid == nil { state.firstPowerboxPid = ownerPid }
        }
        let isElementRemote = inRemoteSheet || isPowerbox || (ownerPid != hostPid)
        let elemWindowFrame = allWindowsById[elemWindowId]?.frame ?? defaultWindowFrame

        if interactiveRoles.contains(role) {
            let atElementCap = state.results.count >= maxElements
            let title =
                cleanText(axString(element, kAXTitleAttribute))
                ?? cleanText(axString(element, kAXDescriptionAttribute))
                ?? ""
            if let frame = axFrame(of: element), frame.width >= 2, frame.height >= 2 {
                if atElementCap, queryLower == nil {
                    if role != "AXStaticText" || !title.isEmpty || cleanText(axValueString(element)) != nil {
                        state.truncated = true
                        state.omittedCount += 1
                    }
                } else {
                    let subrole = axString(element, kAXSubroleAttribute) ?? ""
                    let isSecure = role == "AXSecureTextField" || subrole == "AXSecureTextField"
                    let rawValue = isSecure ? "[redacted]" : (cleanText(axValueString(element)) ?? "")
                    let placeholder = cleanText(axString(element, kAXPlaceholderValueAttribute)) ?? ""
                    if role != "AXStaticText" || !title.isEmpty || !rawValue.isEmpty || !placeholder.isEmpty {
                        let baseKey = "\(role)|\(subrole)|\(title.prefix(60))"
                        let place = state.alike[baseKey, default: 0]
                        state.alike[baseKey] = place + 1
                        let stableKey = "\(baseKey)#\(place)"

                        let matchesQuery: Bool
                        if let queryLower {
                            matchesQuery =
                                role.lowercased().contains(queryLower)
                                || title.lowercased().contains(queryLower)
                                || rawValue.lowercased().contains(queryLower)
                                || placeholder.lowercased().contains(queryLower)
                        } else {
                            matchesQuery = true
                        }

                        if matchesQuery {
                            if !atElementCap {
                                let enabled = axBool(element, kAXEnabledAttribute) ?? true
                                let focused = axBool(element, kAXFocusedAttribute) ?? false
                                state.results.append(
                                    SnapshotElementData(
                                        key: baseKey, stableKey: stableKey, role: role,
                                        title: String(title.prefix(120)), value: String(rawValue.prefix(160)),
                                        placeholder: String(placeholder.prefix(80)), enabled: enabled,
                                        focused: focused, frame: frame, isSecure: isSecure, ownerPid: ownerPid,
                                        elementWindowId: elemWindowId, elementWindowFrame: elemWindowFrame,
                                        isRemoteSheet: isElementRemote, element: box))
                            } else {
                                state.truncated = true
                                state.omittedCount += 1
                            }
                        }
                    }
                }
            }
            // Compact controls with labels don't need redundant child text traversal.
            if role == "AXButton" || role == "AXMenuItem" || role == "AXCheckBox" || role == "AXTab", !title.isEmpty {
                return
            }
        }

        var nextChildren: [AXUIElement] = []
        // Probe and walk attached sheets BEFORE regular children so nested sheets (e.g. Go to Folder inside
        // NSOpenPanel) are never truncated behind long file lists.
        if depth == 0 || role == "AXWindow" || role == "AXSheet" || role == "AXPopover" {
            let sheets = axSheetsAttribute(of: element)
            if !sheets.isEmpty {
                nextChildren.append(contentsOf: sheets)
            }
        }
        var childrenRef: CFTypeRef?
        let childrenErr = AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &childrenRef)
        try checkAPIDisabled(childrenErr)
        if childrenErr == .success, let children = childrenRef as? [AXUIElement] {
            nextChildren.append(contentsOf: children)
        }

        for child in nextChildren {
            if state.visited >= maxVisitedNodes {
                state.truncated = true
                break
            }
            try walkAX(
                element: child, depth: depth + 1, hostPid: hostPid, defaultWindowId: elemWindowId,
                defaultWindowFrame: elemWindowFrame, inRemoteSheet: isElementRemote,
                maxElements: maxElements, queryLower: queryLower, allWindowsById: allWindowsById, state: &state)
        }
    }

    private nonisolated static func axSheetsAttribute(of element: AXUIElement) -> [AXUIElement] {
        var ref: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, "AXSheets" as CFString, &ref) == .success,
            let list = ref as? [AXUIElement]
        else { return [] }
        return list
    }

    private nonisolated static func axSheets(of window: AXUIElement) -> [AXUIElement] {
        var out: [AXUIElement] = []
        var seen = Set<AXElementBox>()
        for sheet in axSheetsAttribute(of: window) where seen.insert(AXElementBox(sheet)).inserted {
            out.append(sheet)
        }
        // Some apps (e.g. Chromium/Electron/AppKit panels) expose attached sheets as direct `AXSheet` children
        // of the window rather than under `AXSheets`.
        var childrenRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(window, kAXChildrenAttribute as CFString, &childrenRef) == .success,
            let children = childrenRef as? [AXUIElement]
        {
            for child in children where axString(child, kAXRoleAttribute) == kAXSheetRole {
                if seen.insert(AXElementBox(child)).inserted {
                    out.append(child)
                }
            }
        }
        return out
    }

    private nonisolated static func standalonePowerboxAXWindow(for winRec: WindowRecord) throws -> AXUIElement? {
        try validatePidAllowed(winRec.pid)
        let pbApp = AXUIElementCreateApplication(winRec.pid)
        AXUIElementSetMessagingTimeout(pbApp, 2.0)
        var pbListRef: CFTypeRef?
        let pbErr = AXUIElementCopyAttributeValue(pbApp, kAXWindowsAttribute as CFString, &pbListRef)
        try checkAPIDisabled(pbErr)
        guard pbErr == .success, let pbList = pbListRef as? [AXUIElement] else { return nil }
        return pbList.first(where: { axWindowID(of: $0) == winRec.windowId }) ?? pbList.first
    }

    private nonisolated static func primaryAXWindow(
        of appElement: AXUIElement,
        hostPid: pid_t,
        hostName: String,
        requestedWindowId: CGWindowID?,
        allWindows: [WindowRecord]
    ) throws -> PrimaryWindowSelection? {
        let allWindowsById = Dictionary(allWindows.map { ($0.windowId, $0) }, uniquingKeysWith: { a, _ in a })

        func classify(_ el: AXUIElement, forcedSheet: Bool = false) throws -> PrimaryWindowSelection {
            let ownerPid = actualPid(of: el, fallback: hostPid)
            try validateOwnerPid(ownerPid, hostPid: hostPid)
            let wid = axWindowID(of: el)
            let winOwnerPid = wid.flatMap { allWindowsById[$0]?.pid }
            if let winOwnerPid {
                try validateOwnerPid(winOwnerPid, hostPid: hostPid)
            }
            let role = axString(el, kAXRoleAttribute) ?? ""
            let subrole = axString(el, kAXSubroleAttribute) ?? ""
            let isSheet =
                forcedSheet || role == "AXSheet" || subrole == "AXSheet" || subrole == "AXDialog"
                || subrole == "AXSystemDialog"
            let isRemote =
                isPowerboxProcess(ownerPid)
                || (winOwnerPid.map(isPowerboxProcess) ?? false)
                || (ownerPid != hostPid)
            return PrimaryWindowSelection(element: el, isSheet: isSheet, isRemoteSheet: isRemote)
        }

        let orderedWindows = try orderedAXWindows(of: appElement)

        if let requestedWindowId {
            // Check attached sheets on every window first, then the windows themselves.
            for win in orderedWindows {
                for sheet in axSheets(of: win) {
                    if axWindowID(of: sheet) == requestedWindowId {
                        return try classify(sheet, forcedSheet: true)
                    }
                }
            }
            for win in orderedWindows {
                if axWindowID(of: win) == requestedWindowId {
                    return try classify(win)
                }
            }
            // Fallback for host-owned standalone Powerbox windowIds discovered via `cua_apps`.
            if let winRec = allWindowsById[requestedWindowId], isPowerboxProcess(winRec.pid) {
                try validatePidAllowed(winRec.pid)
                if powerboxBelongsToHost(
                    pbWindow: winRec, allWindows: allWindows, hostPid: hostPid, hostName: hostName),
                    let axWin = try standalonePowerboxAXWindow(for: winRec)
                {
                    return PrimaryWindowSelection(
                        element: axWin, isSheet: true, isRemoteSheet: true, fallbackWindowId: winRec.windowId)
                }
            }
            return nil
        }

        func firstHostPowerboxSelection() throws -> PrimaryWindowSelection? {
            guard
                let pbWin = allWindows.first(where: {
                    isPowerboxProcess($0.pid)
                        && powerboxBelongsToHost(
                            pbWindow: $0, allWindows: allWindows, hostPid: hostPid, hostName: hostName)
                }),
                let axWin = try standalonePowerboxAXWindow(for: pbWin)
            else { return nil }
            return PrimaryWindowSelection(
                element: axWin, isSheet: true, isRemoteSheet: true, fallbackWindowId: pbWin.windowId)
        }

        guard let primary = orderedWindows.first else {
            // Windowless host app (e.g. TextEdit's launch Open dialog with 0 document windows).
            return try firstHostPowerboxSelection()
        }
        // If the primary window has an active attached sheet, surface the topmost sheet immediately so modal file
        // open/save/upload sheets are snapshotted cleanly instead of being buried under parent-window controls.
        let sheets = axSheets(of: primary)
        if let topmostSheet = sheets.last {
            return try classify(topmostSheet, forcedSheet: true)
        }
        // Also surface a verified host-owned standalone Powerbox dialog positioned above `primary` (or when `primary`
        // is not on-screen, e.g. minimized). `powerboxBelongsToHost` fails closed on missing/denied host names.
        let primaryWid = axWindowID(of: primary)
        let primaryIdx =
            primaryWid.flatMap { wid in allWindows.firstIndex(where: { $0.windowId == wid }) }
            ?? allWindows.firstIndex(where: { $0.pid == hostPid })
        if let primaryIdx {
            for pbIdx in 0..<primaryIdx {
                let candidate = allWindows[pbIdx]
                guard isPowerboxProcess(candidate.pid),
                    powerboxBelongsToHost(
                        pbWindow: candidate, allWindows: allWindows, hostPid: hostPid, hostName: hostName)
                else { continue }
                if let axWin = try standalonePowerboxAXWindow(for: candidate) {
                    return PrimaryWindowSelection(
                        element: axWin, isSheet: true, isRemoteSheet: true, fallbackWindowId: candidate.windowId)
                }
            }
        } else if let pbSelection = try firstHostPowerboxSelection() {
            return pbSelection
        }
        return try classify(primary)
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

    fileprivate nonisolated static func axString(_ element: AXUIElement, _ attribute: String) -> String? {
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

    fileprivate nonisolated static func axFrame(of element: AXUIElement) -> CGRect? {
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
            if let owningApp = scWindow.owningApplication {
                guard (try? validatePidAllowed(owningApp.processID)) != nil else { return nil }
                if CuaDenyList.refusalReason(
                    bundleId: owningApp.bundleIdentifier, name: owningApp.applicationName,
                    pid: owningApp.processID) != nil
                {
                    return nil
                }
            }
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

    private static func fetchRunningApps() async -> (regular: [RunningAppInfo], all: [RunningAppInfo]) {
        await MainActor.run {
            var regular: [RunningAppInfo] = []
            var all: [RunningAppInfo] = []
            for app in NSWorkspace.shared.runningApplications {
                let isRegular = app.activationPolicy == .regular
                let info = RunningAppInfo(
                    pid: app.processIdentifier,
                    bundleId: app.bundleIdentifier ?? "",
                    name: app.localizedName ?? "App \(app.processIdentifier)",
                    active: app.isActive,
                    hidden: app.isHidden,
                    isRegular: isRegular)
                all.append(info)
                if isRegular {
                    regular.append(info)
                }
            }
            return (regular, all)
        }
    }

    private static func fetchRegularApps() async -> [RunningAppInfo] {
        await fetchRunningApps().regular
    }

    fileprivate nonisolated static func fetchOnScreenWindows(maxLayer: Int = 25) -> [WindowRecord] {
        let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
        guard let list = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] else { return [] }
        let dockLayer = Int(CGWindowLevelForKey(.dockWindow))
        var out: [WindowRecord] = []
        for entry in list {
            let layer = (entry[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
            guard layer >= 0, layer <= maxLayer else { continue }
            // Skip macOS Dock's full-screen transparent backdrop window at layer 20 and fully transparent overlays.
            if layer == dockLayer, (entry[kCGWindowOwnerName as String] as? String) == "Dock" { continue }
            let alpha = (entry[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
            guard alpha > 0.01 else { continue }
            guard let wid = (entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
                let pid = (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                let boundsDict = entry[kCGWindowBounds as String] as? NSDictionary,
                let rect = CGRect(dictionaryRepresentation: boundsDict),
                rect.width >= 20, rect.height >= 20
            else { continue }
            let title = (entry[kCGWindowName as String] as? String) ?? ""
            out.append(WindowRecord(windowId: wid, pid: pid, title: title, frame: rect, layer: layer))
        }
        return out
    }

    /// `AXPress` where the element offers it (Orca's `performAction`); an app slow to answer is not pressed twice.
    private nonisolated static func pressAX(_ element: AXUIElement) throws {
        AXUIElementSetMessagingTimeout(element, 2.0)
        var names: CFArray?
        let namesErr = AXUIElementCopyActionNames(element, &names)
        try checkAPIDisabled(namesErr)
        guard namesErr == .success, let list = names as? [String], list.contains(kAXPressAction as String) else {
            let detail = namesErr == .success ? "offers no AXPress" : "AXError \(namesErr.rawValue)"
            throw CuaError.actionFailed("AXPress failed (\(detail)); try click or retry with foreground: true.")
        }
        let result = AXUIElementPerformAction(element, kAXPressAction as CFString)
        try checkAPIDisabled(result)
        guard result == .success else {
            throw CuaError.actionFailed(
                "AXPress failed (AXError \(result.rawValue)); try click or retry with foreground: true.")
        }
    }

    /// The element's value set as Orca's `set-value` sets it: only where settable, never a file-name field (Finder shows
    /// the new name but keeps the old), a number or a switch's state as the value already held is, else the text.
    private nonisolated static func setAXValue(_ element: AXUIElement, _ text: String) throws {
        AXUIElementSetMessagingTimeout(element, 2.0)
        var settable: DarwinBoolean = false
        let settableErr = AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable)
        try checkAPIDisabled(settableErr)
        guard settableErr == .success, settable.boolValue else {
            throw CuaError.actionFailed("This element's value cannot be set; type into it instead.")
        }
        var filename: CFTypeRef?
        let filenameErr = AXUIElementCopyAttributeValue(element, "AXFilename" as CFString, &filename)
        try checkAPIDisabled(filenameErr)
        if filenameErr == .success, filename != nil {
            throw CuaError.actionFailed("A file name is not changed by setting its value; type into it instead.")
        }
        var current: CFTypeRef?
        let currentErr = AXUIElementCopyAttributeValue(element, kAXValueAttribute as CFString, &current)
        try checkAPIDisabled(currentErr)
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
        try checkAPIDisabled(result)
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
        case "drag":
            let fromDesc = refEntry.map { "\($0.ref)" } ?? "coordinates"
            let toDesc = (params["toRef"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "coordinates"
            return "Drag \(fromDesc) to \(toDesc)"
        case "wait":
            var parts: [String] = []
            if let text = params["text"] as? String, !text.isEmpty { parts.append("\"\(text.prefix(40))\"") }
            if let title = params["windowTitle"] as? String, !title.isEmpty {
                parts.append("window \"\(title.prefix(40))\"")
            }
            if let refEntry {
                if let enabled = params["enabled"] as? Bool {
                    parts.append("\(refEntry.ref) \(enabled ? "enabled" : "disabled")")
                } else {
                    parts.append(refEntry.ref)
                }
            }
            return parts.isEmpty ? "Wait" : "Wait for \(parts.joined(separator: ", "))"
        case "launchApp":
            let name = (params["appName"] as? String) ?? (params["bundleId"] as? String) ?? "app"
            return "Launch \(name)"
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
