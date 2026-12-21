// Background (`CGEvent.postToPid`) and guarded foreground (`.cghidEventTap`) input delivery for PolyCUA.
import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Darwin
import Foundation

/// Unified input delivery over window-stamped background `CGEvent.postToPid` (non-focus-stealing default) or
/// foreground `.cghidEventTap` (with activation verification, z-order point guard, keyboard focus guard, and
/// pointer/focus restoration). Uses cooperative `Task.sleep` pauses so Swift's cooperative thread pool never stalls.
enum InputTransport {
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
