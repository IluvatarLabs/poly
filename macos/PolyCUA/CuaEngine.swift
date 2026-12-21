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
import ScreenCaptureKit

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

/// Core macOS CUA state and executor behind `CuaHost`'s Unix domain socket, in PolyCUA.
actor CuaEngine {
    private static let maxCachedWindows = 64
    private static let autoIdleNanoseconds: UInt64 = 45_000_000_000
    private static let frameMinIntervalSeconds: TimeInterval = 0.45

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

    // MARK: Formatting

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

    private nonisolated static func isoNow() -> String {
        ISO8601DateFormatter().string(from: Date())
    }
}
