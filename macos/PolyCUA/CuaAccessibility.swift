// Accessibility tree walking, element matching, Powerbox ownership checks, and window/screen capture helpers for PolyCUA.
import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Darwin
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

/// Thread-safe box wrapping a CoreFoundation `AXUIElement` reference for storage inside actor-isolated ref maps. Two boxes
/// are equal when they hold the same element of the app (`CFEqual`), so an element keeps its `@eN` across snapshots
/// while the app keeps it, wherever it moves, as Playwright keeps an element's `ref` (`aria-ref`) for its node.
final class AXElementBox: @unchecked Sendable, Hashable {
    let element: AXUIElement
    init(_ element: AXUIElement) { self.element = element }

    static func == (lhs: AXElementBox, rhs: AXElementBox) -> Bool { CFEqual(lhs.element, rhs.element) }
    func hash(into hasher: inout Hasher) { hasher.combine(CFHash(element)) }
}

struct RefTarget: Sendable {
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

struct RunningAppInfo: Sendable {
    let pid: pid_t
    let bundleId: String
    let name: String
    let active: Bool
    let hidden: Bool
    let isRegular: Bool
}

struct WindowRecord: Sendable {
    let windowId: CGWindowID
    let pid: pid_t
    let title: String
    let frame: CGRect
    let layer: Int
}

struct SnapshotElementData: Sendable {
    /// Its role, subrole, title and place among those alike.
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

struct WindowSnapshotCache: Sendable {
    /// Each element's index by the element itself, and, for one the app made anew, by its role, title and place among
    /// those alike (`SnapshotElementData.stableKey`), never by its position, which a scroll changes.
    var indexByElement: [AXElementBox: Int]
    var indexByKey: [String: Int]
    var nextIndex: Int
    var linesByRef: [String: String]
    var lastTouched: UInt64
}

extension CuaEngine {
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
    private static let staleAccessibilityMessage =
        "Accessibility permission is stale or disabled (AXError .apiDisabled). Toggle PolyCUA off and back on in "
        + "System Settings > Privacy & Security > Accessibility."

    nonisolated static func checkAPIDisabled(_ error: AXError) throws {
        if error == .apiDisabled {
            throw CuaError.permissionDenied(staleAccessibilityMessage)
        }
    }

    // MARK: Process Identity & Powerbox Helpers

    nonisolated static func actualPid(of element: AXUIElement, fallback: pid_t) -> pid_t {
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

    nonisolated static func isPowerboxProcess(_ pid: pid_t) -> Bool {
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
    nonisolated static func powerboxDeniedHostReason(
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
    nonisolated static func powerboxBelongsToHost(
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

    nonisolated static func validatePidAllowed(_ pid: pid_t) throws {
        if let reason = pidRefusalReason(for: pid) {
            throw CuaError.deniedApp(reason)
        }
    }

    /// Refused while any process holds Secure Event Input: a password or authentication prompt is focused.
    nonisolated static func refuseSecureInput() async throws {
        guard await MainActor.run(body: { IsSecureEventInputEnabled() }) else { return }
        throw CuaError.deniedApp(
            "Refused: macOS Secure Event Input is active (a password or authentication prompt is focused), "
                + "so computer use synthetic input is blocked.")
    }

    nonisolated static func validateOwnerPid(_ ownerPid: pid_t, hostPid: pid_t) throws {
        guard ownerPid > 0, ownerPid != hostPid else { return }
        try validatePidAllowed(ownerPid)
    }

    nonisolated static func resolveLiveOwnerPid(for entry: RefTarget, hostPid: pid_t) async throws -> pid_t {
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

    nonisolated static func findAXWindow(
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

    nonisolated static func findWindowMatchingTitle(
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

    struct CollectedSnapshot: Sendable {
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

    nonisolated static func collectWindowSnapshot(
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
                                        stableKey: stableKey, role: role,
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

    nonisolated static func isNonChromiumWebKit(_ element: AXUIElement) -> Bool {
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

    nonisolated static func axString(_ element: AXUIElement, _ attribute: String) -> String? {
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

    nonisolated static func axFrame(of element: AXUIElement) -> CGRect? {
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

    struct EncodedPreview: Sendable {
        let base64: String
        let width: Int
        let height: Int
    }

    nonisolated static func captureWindowJPEG(windowId: CGWindowID, bounds: CGRect) async -> EncodedPreview? {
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

    static func fetchRunningApps() async -> (regular: [RunningAppInfo], all: [RunningAppInfo]) {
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

    static func fetchRegularApps() async -> [RunningAppInfo] {
        await fetchRunningApps().regular
    }

    nonisolated static func fetchOnScreenWindows(maxLayer: Int = 25) -> [WindowRecord] {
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
    nonisolated static func pressAX(_ element: AXUIElement) throws {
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
    nonisolated static func setAXValue(_ element: AXUIElement, _ text: String) throws {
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

    nonisolated static func formatElementLine(ref: String, item: SnapshotElementData) -> String {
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
    nonisolated static func boxText(_ rect: CGRect) -> String {
        "(\(Int(rect.minX.rounded())),\(Int(rect.minY.rounded())) \(Int(rect.width.rounded()))x\(Int(rect.height.rounded())))"
    }

    private nonisolated static func cleanText(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let collapsed = raw.replacingOccurrences(of: "\r", with: " ")
            .replacingOccurrences(of: "\n", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return collapsed.isEmpty ? nil : collapsed
    }

    nonisolated static func rectDictionary(_ rect: CGRect) -> [String: Int] {
        [
            "x": Int(rect.minX.rounded()),
            "y": Int(rect.minY.rounded()),
            "width": Int(rect.width.rounded()),
            "height": Int(rect.height.rounded()),
        ]
    }
}
