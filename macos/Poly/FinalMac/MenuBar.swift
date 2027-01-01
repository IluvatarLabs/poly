// Poly's macOS menu bar item: a monochrome template P glyph with live Needs You / Working / Computer Use indicators
// and a dynamic native NSMenu rebuilt on open from the engine's live event stream (zero polling, zero extra ports).
import AppKit

@MainActor
final class MenuBar: NSObject, NSMenuDelegate {
    private struct ProjectPayload: Decodable {
        var id: String
        var name: String
        var standalone: Bool?
        var chats: [ChatPayload]?
    }

    private struct TerminalWaitingPayload: Decodable {
        var kind: String?
        var app: String?
    }

    /// Where a chat is listed and counted, the most urgent first, as the sidebar's Activity (`sidebar.js` `KINDS`).
    private enum Group: Int, CaseIterable, Comparable {
        case needsYou, problems, working

        var title: String {
            switch self {
            case .needsYou: "Needs You"
            case .problems: "Problems"
            case .working: "Working"
            }
        }
        func count(_ chats: Int) -> String {
            switch self {
            case .needsYou: chats == 1 ? "1 needs you" : "\(chats) need you"
            case .problems: chats == 1 ? "1 problem" : "\(chats) problems"
            case .working: "\(chats) working"
            }
        }
        static func < (one: Group, other: Group) -> Bool { one.rawValue < other.rawValue }
    }

    private struct ChatPayload: Decodable {
        var id: String
        var project: String
        var title: String
        var pinned: Bool?
        var archived: Bool?
        var empty: Bool?
        var state: String?
        var last: String?
        var agent: String?
        var waitingFor: String?
        var waitingSince: String?
        var since: String?
        var terminalWaiting: TerminalWaitingPayload?
        var updatedAt: String
        var sideParent: String?

        /// None while idle. A failed chat opened since is as if it had not.
        func group(unread: Set<String>) -> Group? {
            switch state {
            case "needs-you": .needsYou
            case "failed": unread.contains(id) ? .problems : since == nil ? nil : .working
            case "stuck": .problems
            case "working": .working
            default: nil
            }
        }
        var waitsFrom: String { waitingSince ?? updatedAt }
    }

    private struct SummaryEvent: Decodable {
        var summary: ChatPayload
    }

    private struct UnreadPayload: Decodable {
        var ids: [String]
    }

    private struct CuaEvent: Decodable {
        var status: CuaStatus?
    }

    private struct CuaStatus: Decodable {
        var active: Bool?
        var paused: Bool?
    }

    private weak var app: AppDelegate?
    private let engine: Engine
    private let statusItem: NSStatusItem
    private let menu = NSMenu()
    private let followerID = UUID()
    private let glyph: NSImage

    private var projects: [String: (name: String, standalone: Bool)] = [:]
    private var chats: [String: ChatPayload] = [:]
    private var unread: Set<String> = []
    private var loaded = false
    private var refreshGeneration = 0
    private var cuaActive = false
    private var cuaPaused = false
    private var refreshTask: Task<Void, Never>?
    private var cuaTask: Task<Void, Never>?

    init(app: AppDelegate) {
        self.app = app
        self.engine = app.engine
        self.statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        self.glyph = Self.makeGlyph()
        super.init()

        menu.delegate = self
        menu.autoenablesItems = false
        statusItem.menu = menu
        if let button = statusItem.button {
            button.image = glyph
            button.imagePosition = .imageLeading
            button.setAccessibilityLabel("Poly")
        }

        engine.follow(followerID) { [weak self] event in
            self?.handleEvent(event)
        }
        updateButton()
        if engine.state == .ready {
            scheduleRefresh(immediate: true)
            refreshCua()
        }
    }

    func teardown() {
        refreshTask?.cancel()
        cuaTask?.cancel()
        engine.unfollow(followerID)
        NSStatusBar.system.removeStatusItem(statusItem)
    }

    // MARK: Engine Sync

    private func handleEvent(_ event: (name: String, data: String)?) {
        guard let event else {
            refreshGeneration += 1
            refreshTask?.cancel()
            refreshTask = nil
            cuaTask?.cancel()
            loaded = false
            chats.removeAll()
            projects.removeAll()
            cuaActive = false
            cuaPaused = false
            updateButton()
            return
        }
        switch event.name {
        case "ready":
            scheduleRefresh(immediate: true)
            refreshCua()
        case "index", "connection":
            scheduleRefresh(immediate: false)
        case "summary":
            guard let payload = try? JSONDecoder().decode(SummaryEvent.self, from: Data(event.data.utf8)).summary
            else { return }
            // History session tabs are not sidebar chats; skip them to keep the menu focused.
            if payload.sideParent?.hasPrefix("session:") == true { return }
            if payload.archived == true {
                chats.removeValue(forKey: payload.id)
            } else {
                chats[payload.id] = payload
            }
            updateButton()
        case "unread":
            guard let ids = try? JSONDecoder().decode(UnreadPayload.self, from: Data(event.data.utf8)).ids else {
                return
            }
            unread = Set(ids)
            updateButton()
        case "cua":
            guard let status = try? JSONDecoder().decode(CuaEvent.self, from: Data(event.data.utf8)).status else {
                return
            }
            cuaActive = status.active == true
            cuaPaused = status.paused == true
            updateButton()
        default:
            break
        }
    }

    private func scheduleRefresh(immediate: Bool) {
        refreshGeneration += 1
        let generation = refreshGeneration
        refreshTask?.cancel()
        refreshTask = Task { @MainActor [weak self] in
            defer {
                if let self, self.refreshGeneration == generation { self.refreshTask = nil }
            }
            if !immediate { try? await Task.sleep(for: .milliseconds(250)) }
            guard let self, self.refreshGeneration == generation, !Task.isCancelled, self.engine.state == .ready else {
                return
            }
            guard let reply = await self.engine.request(method: "GET", path: "/api/projects", within: .seconds(10)),
                reply.status == 200,
                let list = try? JSONDecoder().decode([ProjectPayload].self, from: reply.body),
                let marks = await self.engine.request(method: "GET", path: "/api/unread", within: .seconds(10)),
                let unread = try? JSONDecoder().decode(UnreadPayload.self, from: marks.body)
            else { return }
            guard self.refreshGeneration == generation, !Task.isCancelled else { return }
            var nextProjects: [String: (name: String, standalone: Bool)] = [:]
            var nextChats: [String: ChatPayload] = [:]
            for project in list {
                nextProjects[project.id] = (project.name, project.standalone == true)
                for chat in project.chats ?? []
                where chat.archived != true && chat.sideParent?.hasPrefix("session:") != true {
                    nextChats[chat.id] = chat
                }
            }
            self.projects = nextProjects
            self.chats = nextChats
            self.unread = Set(unread.ids)
            self.loaded = true
            self.updateButton()
        }
    }

    private func refreshCua() {
        cuaTask?.cancel()
        cuaTask = Task { @MainActor [weak self] in
            guard let self, self.engine.state == .ready else { return }
            guard let reply = await self.engine.request(method: "GET", path: "/api/cua/status", within: .seconds(2)),
                reply.status == 200,
                let status = try? JSONDecoder().decode(CuaStatus.self, from: reply.body)
            else { return }
            guard !Task.isCancelled else { return }
            self.cuaActive = status.active == true
            self.cuaPaused = status.paused == true
            self.updateButton()
        }
    }

    // MARK: Status Item Appearance

    /// The chats that need the person (the longest wait first), have a problem, and work: each once with its side chats,
    /// by the first group any of them is in, as the sidebar and the status bar count them. A side chat whose parent is
    /// not here stands for itself.
    private func groups() -> [Group: [ChatPayload]] {
        var families: [String: [ChatPayload]] = [:]
        for chat in chats.values {
            let root = chat.sideParent.flatMap { chats[$0] == nil ? nil : $0 } ?? chat.id
            families[root, default: []].append(chat)
        }
        var found: [Group: [ChatPayload]] = [:]
        for (root, family) in families {
            let placed = family.compactMap { chat in chat.group(unread: unread).map { ($0, chat) } }
            guard let first = placed.map(\.0).min() else { continue }
            let these = placed.filter { $0.0 == first }.map(\.1)
            let newest = these.max { $0.updatedAt < $1.updatedAt }
            let own = these.first { $0.id == root }
            let shown = first == .needsYou ? these.min { $0.waitsFrom < $1.waitsFrom } : own ?? newest
            if let shown { found[first, default: []].append(shown) }
        }
        found[.needsYou]?.sort { $0.waitsFrom < $1.waitsFrom }
        found[.problems]?.sort { $0.updatedAt > $1.updatedAt }
        found[.working]?.sort { $0.updatedAt > $1.updatedAt }
        return found
    }

    private var recentChats: [ChatPayload] {
        chats.values.filter {
            ($0.sideParent == nil && $0.empty != true) || $0.pinned == true || $0.group(unread: unread) != nil
        }
        .sorted { $0.updatedAt > $1.updatedAt }
    }

    private func updateButton() {
        guard let button = statusItem.button else { return }
        let groups = groups()
        let waiting = groups[.needsYou]?.count ?? 0
        let working = groups[.working]?.count ?? 0
        let font = NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .medium)

        if cuaActive {
            let dot = NSAttributedString(
                string: " ●",
                attributes: [
                    .font: NSFont.systemFont(ofSize: 9),
                    .foregroundColor: cuaPaused ? NSColor.systemOrange : NSColor.systemRed,
                    .baselineOffset: 1,
                ]
            )
            let label = NSAttributedString(string: " CUA", attributes: [.font: font])
            let combined = NSMutableAttributedString(attributedString: dot)
            combined.append(label)
            button.attributedTitle = combined
            button.toolTip = cuaPaused ? "Poly — Computer Use paused" : "Poly — Computer Use active"
        } else if waiting > 0 {
            let combined = NSMutableAttributedString(
                string: " ●",
                attributes: [
                    .font: NSFont.systemFont(ofSize: 9),
                    .foregroundColor: NSColor.systemOrange,
                    .baselineOffset: 1,
                ]
            )
            combined.append(NSAttributedString(string: " \(waiting)", attributes: [.font: font]))
            button.attributedTitle = combined
            button.toolTip = "Poly — \(Self.counts(groups).joined(separator: ", "))"
        } else {
            button.attributedTitle =
                working > 0
                ? NSAttributedString(string: " \(working)", attributes: [.font: font]) : NSAttributedString()
            button.toolTip = (["Poly"] + Self.counts(groups)).joined(separator: " — ")
        }
    }

    // MARK: Dynamic Menu

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        guard let app else { return }
        if !loaded && engine.state == .ready && refreshTask == nil {
            scheduleRefresh(immediate: true)
            refreshCua()
        }

        let groups = groups()
        let activeIds = Set(groups.values.joined().map(\.id))
        let recent = recentChats
        let otherRecent = recent.filter { !activeIds.contains($0.id) }

        // Status header
        let summaryItem = NSMenuItem(
            title: statusLine(groups), action: nil, keyEquivalent: "")
        summaryItem.isEnabled = false
        menu.addItem(summaryItem)

        // Computer Use quick kill switch when active
        if cuaActive {
            menu.addItem(.separator())
            let stopCua = makeActionItem(
                title: cuaPaused ? "Stop Computer Use (Paused)" : "Stop Computer Use",
                action: #selector(stopComputerUse)
            )
            menu.addItem(stopCua)
        }

        for group in Group.allCases {
            guard let chats = groups[group] else { continue }
            menu.addItem(.separator())
            menu.addItem(.sectionHeader(title: group.title))
            for chat in chats.prefix(6) { menu.addItem(makeChatItem(chat, detail: detail(of: chat, in: group))) }
            if chats.count > 6 {
                menu.addItem(makeActionItem(title: "+\(chats.count - 6) more…", action: #selector(openApp)))
            }
        }

        // Recent chats: inline when idle, compact submenu of non-active recents when busy
        if groups.isEmpty {
            if !recent.isEmpty {
                menu.addItem(.separator())
                menu.addItem(.sectionHeader(title: "Recent"))
                for chat in recent.prefix(5) {
                    menu.addItem(makeChatItem(chat, detail: nil))
                }
            }
        } else if !otherRecent.isEmpty {
            menu.addItem(.separator())
            let sub = NSMenu()
            sub.autoenablesItems = false
            for chat in otherRecent.prefix(8) {
                sub.addItem(makeChatItem(chat, detail: nil))
            }
            let recentMenu = NSMenuItem(title: "Recent Chats", action: nil, keyEquivalent: "")
            recentMenu.submenu = sub
            menu.addItem(recentMenu)
        }

        // Primary actions
        menu.addItem(.separator())
        menu.addItem(makeActionItem(title: "Open Poly", action: #selector(openApp)))
        menu.addItem(makeActionItem(title: "New Chat", action: #selector(newChat)))
        menu.addItem(makeActionItem(title: "Quick Search…", action: #selector(openSearch)))
        menu.addItem(makeActionItem(title: "Usage", action: #selector(openUsage)))

        // App footer
        menu.addItem(.separator())
        menu.addItem(makeActionItem(title: "Settings…", action: #selector(openSettings)))
        if app.updates.controller != nil {
            if let pending = app.updates.pendingUpdate {
                let title =
                    pending.version.isEmpty ? "Restart to Update" : "Restart to Update (\(pending.version))"
                menu.addItem(makeActionItem(title: title, action: #selector(restartToUpdate)))
            } else {
                let check = makeActionItem(title: "Check for Updates…", action: #selector(checkForUpdates))
                check.isEnabled = app.updates.canCheck
                menu.addItem(check)
            }
        }
        menu.addItem(makeActionItem(title: "Report a Problem…", action: #selector(reportProblem)))
        menu.addItem(makeActionItem(title: "Quit Poly", action: #selector(quitApp)))
    }

    private static func counts(_ groups: [Group: [ChatPayload]]) -> [String] {
        Group.allCases.compactMap { group in groups[group].map { group.count($0.count) } }
    }

    private func statusLine(_ groups: [Group: [ChatPayload]]) -> String {
        switch engine.state {
        case .starting: return "Poly · Starting…"
        case .failed: return "Poly · Not running"
        case .ready:
            var parts: [String] = []
            if cuaActive { parts.append(cuaPaused ? "Computer Use paused" : "Computer Use active") }
            parts += Self.counts(groups)
            return parts.isEmpty ? "Poly · Idle" : parts.joined(separator: " · ")
        }
    }

    private func makeActionItem(title: String, action: Selector) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
        item.target = self
        return item
    }

    private func makeChatItem(_ chat: ChatPayload, detail: String?) -> NSMenuItem {
        let rawTitle = chat.title.trimmingCharacters(in: .whitespacesAndNewlines)
        let title = clip(rawTitle.isEmpty ? "Untitled chat" : rawTitle, to: 42)
        let item = NSMenuItem(title: title, action: #selector(openChatItem(_:)), keyEquivalent: "")
        item.target = self
        item.representedObject = chat.id
        var subtitleParts: [String] = []
        if let project = projects[chat.project], !project.standalone, !project.name.isEmpty {
            subtitleParts.append(project.name)
        }
        if let detail, !detail.isEmpty { subtitleParts.append(detail) }
        if !subtitleParts.isEmpty { item.subtitle = subtitleParts.joined(separator: " · ") }
        return item
    }

    /// What the chat's row in the sidebar says (`sidebar.js` `stateNode`); the agent of a working one.
    private func detail(of chat: ChatPayload, in group: Group) -> String? {
        switch group {
        case .working: return agentLabel(chat.agent)
        case .problems: return chat.state == "stuck" ? "Stuck" : chat.last == "limit" ? "Limited" : "Failed"
        case .needsYou:
            switch chat.waitingFor {
            case "approval": return "Approval"
            case "question": return "Question"
            case "limit": return "Limited"
            case "setup": return "Setup failed"
            default: break
            }
            let reason =
                switch chat.terminalWaiting?.kind {
                case "permission": "Needs approval"
                case "question": "Question"
                case "auth": "Sign-in required"
                case "error": "Terminal error"
                default: "Needs input"
                }
            return "\(agentLabel(chat.terminalWaiting?.app).map { "\($0) in terminal" } ?? "Terminal") — \(reason)"
        }
    }

    private func agentLabel(_ agent: String?) -> String? {
        switch agent {
        case "claude", "claude-code": "Claude"
        case "codex": "Codex"
        case "antigravity", "agy": "Antigravity"
        case "opencode": "OpenCode"
        case "kilo": "Kilo"
        case "cursor", "cursor-agent": "Cursor"
        case "kiro", "kiro-cli": "Kiro"
        case "github-copilot-cli", "copilot": "Copilot"
        case "hermes": "Hermes"
        case "grok": "Grok"
        case "kimi-code", "kimi": "Kimi"
        case "qoder", "qodercli", "qoder-cn": "Qoder"
        case "qwen-code", "qwen": "Qwen"
        case let other? where !other.isEmpty: other
        default: nil
        }
    }

    private func clip(_ text: String, to limit: Int) -> String {
        guard text.count > limit else { return text }
        return "\(text.prefix(limit - 1))…"
    }

    // MARK: Actions

    @objc private func openApp() { app?.show() }
    @objc private func newChat() {
        app?.show()
        app?.commandBridge.send("chat.new", "")
    }
    @objc private func openSearch() {
        app?.show()
        app?.commandBridge.send("mac.search", "")
    }
    @objc private func openUsage() {
        app?.show()
        app?.commandBridge.send("mac.usage", "")
    }
    @objc private func openSettings() { app?.openSettings() }
    @objc private func checkForUpdates() {
        app?.activateApp()
        app?.updates.check()
    }
    @objc private func restartToUpdate() {
        app?.activateApp()
        app?.updates.restartToUpdate()
    }
    @objc private func reportProblem() { app?.reportProblem() }
    @objc private func quitApp() { NSApp.terminate(nil) }

    @objc private func openChatItem(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String else { return }
        app?.openChat(id)
    }

    @objc private func stopComputerUse() {
        Task { @MainActor [weak self] in
            guard let self else { return }
            _ = await self.engine.request(
                method: "POST", path: "/api/cua/control", body: "{\"action\":\"kill\"}", within: .seconds(3))
            self.refreshCua()
        }
    }

    // MARK: Template Glyph

    /// Monochrome 18x18 template P mark matching public/icon.svg, letting macOS adapt contrast to any menu bar.
    private static func makeGlyph() -> NSImage {
        let image = NSImage(size: NSSize(width: 18, height: 18), flipped: false) { _ in
            let mark = NSBezierPath()
            mark.move(to: NSPoint(x: 5.5, y: 3.0))
            mark.line(to: NSPoint(x: 5.5, y: 15.0))
            mark.line(to: NSPoint(x: 9.8, y: 15.0))
            mark.curve(
                to: NSPoint(x: 13.5, y: 11.4),
                controlPoint1: NSPoint(x: 11.9, y: 15.0),
                controlPoint2: NSPoint(x: 13.5, y: 13.4)
            )
            mark.curve(
                to: NSPoint(x: 9.8, y: 7.8),
                controlPoint1: NSPoint(x: 13.5, y: 9.4),
                controlPoint2: NSPoint(x: 11.9, y: 7.8)
            )
            mark.line(to: NSPoint(x: 5.5, y: 7.8))
            mark.lineWidth = 2.4
            mark.lineCapStyle = .round
            mark.lineJoinStyle = .round
            NSColor.black.setStroke()
            mark.stroke()
            return true
        }
        image.isTemplate = true
        return image
    }
}
