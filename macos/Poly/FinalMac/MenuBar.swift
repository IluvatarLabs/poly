// Poly's macOS menu bar item: a monochrome template P glyph with live Needs You / Running / Computer Use indicators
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
        var id: String?
        var kind: String?
        var app: String?
        var detail: String?
    }

    private struct ChatPayload: Decodable {
        var id: String
        var project: String
        var title: String
        var pinned: Bool?
        var archived: Bool?
        var empty: Bool?
        var background: Int?
        var subagents: Int?
        var status: String?
        var agent: String?
        var waiting: Int?
        var waitingFor: String?
        var terminalWaiting: TerminalWaitingPayload?
        var updatedAt: String?
        var sideParent: String?
    }

    private struct SummaryEvent: Decodable {
        var summary: ChatPayload
    }

    private struct CuaEvent: Decodable {
        var status: CuaStatus?
    }

    private struct CuaStatus: Decodable {
        var active: Bool?
        var paused: Bool?
    }

    private struct ChatEntry {
        var id: String
        var project: String
        var title: String
        var pinned: Bool
        var empty: Bool
        var background: Int
        var subagents: Int
        var status: String
        var agent: String?
        var waiting: Int
        var waitingFor: String?
        var terminalWaiting: TerminalWaitingPayload?
        var updatedAt: String
        var sideParent: String?

        init(from payload: ChatPayload) {
            id = payload.id
            project = payload.project
            title = payload.title
            pinned = payload.pinned == true
            empty = payload.empty == true
            background = payload.background ?? 0
            subagents = payload.subagents ?? 0
            status = payload.status ?? "idle"
            agent = payload.agent
            waiting = payload.waiting ?? 0
            waitingFor = payload.waitingFor
            terminalWaiting = payload.terminalWaiting
            updatedAt = payload.updatedAt ?? ""
            sideParent = payload.sideParent
        }

        var isSide: Bool { sideParent != nil }
        var isRunning: Bool { status == "running" || subagents > 0 }
        var isWaiting: Bool { waiting > 0 || terminalWaiting != nil }
    }

    private weak var app: AppDelegate?
    private let engine: Engine
    private let statusItem: NSStatusItem
    private let menu = NSMenu()
    private let followerID = UUID()
    private let glyph: NSImage

    private var projects: [String: (name: String, standalone: Bool)] = [:]
    private var chats: [String: ChatEntry] = [:]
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
                chats[payload.id] = ChatEntry(from: payload)
            }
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
                let list = try? JSONDecoder().decode([ProjectPayload].self, from: reply.body)
            else { return }
            guard self.refreshGeneration == generation, !Task.isCancelled else { return }
            var nextProjects: [String: (name: String, standalone: Bool)] = [:]
            var nextChats: [String: ChatEntry] = [:]
            for project in list {
                nextProjects[project.id] = (project.name, project.standalone == true)
                for chat in project.chats ?? []
                where chat.archived != true && chat.sideParent?.hasPrefix("session:") != true {
                    nextChats[chat.id] = ChatEntry(from: chat)
                }
            }
            self.projects = nextProjects
            self.chats = nextChats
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

    /// Groups side chats under their parent chat so MenuBar counts match the sidebar and status bar (each parent counts
    /// at most once, waiting takes priority over running; orphan side chats whose parent is absent still surface).
    private func rolledUpGroups() -> (waiting: [ChatEntry], running: [ChatEntry]) {
        var sidesByParent: [String: [ChatEntry]] = [:]
        var roots: [ChatEntry] = []
        for chat in chats.values {
            if let parent = chat.sideParent, chats[parent] != nil {
                sidesByParent[parent, default: []].append(chat)
            } else {
                roots.append(chat)
            }
        }
        var waiting: [ChatEntry] = []
        var running: [ChatEntry] = []
        for root in roots {
            let sides = sidesByParent[root.id] ?? []
            let waitingSides = sides.filter(\.isWaiting).sorted { $0.updatedAt > $1.updatedAt }
            if root.isWaiting {
                var entry = root
                if let latest = waitingSides.first, latest.updatedAt > entry.updatedAt {
                    entry.updatedAt = latest.updatedAt
                }
                waiting.append(entry)
            } else if let topSide = waitingSides.first {
                waiting.append(topSide)
            } else if root.isRunning || sides.contains(where: \.isRunning) {
                var entry = root
                if let latest = sides.filter(\.isRunning).max(by: { $0.updatedAt < $1.updatedAt }),
                    latest.updatedAt > entry.updatedAt
                {
                    entry.updatedAt = latest.updatedAt
                }
                running.append(entry)
            }
        }
        waiting.sort { $0.updatedAt > $1.updatedAt }
        running.sort { $0.updatedAt > $1.updatedAt }
        return (waiting, running)
    }

    private var waitingChats: [ChatEntry] {
        rolledUpGroups().waiting
    }

    private var runningChats: [ChatEntry] {
        rolledUpGroups().running
    }

    private var recentChats: [ChatEntry] {
        chats.values.filter {
            (!$0.isSide || $0.pinned || $0.isRunning || $0.isWaiting)
                && (!$0.empty || $0.pinned || $0.isRunning || $0.isWaiting)
        }.sorted { $0.updatedAt > $1.updatedAt }
    }

    private func updateButton() {
        guard let button = statusItem.button else { return }
        let groups = rolledUpGroups()
        let waiting = groups.waiting.count
        let running = groups.running.count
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
            var parts = ["\(waiting) needs you"]
            if running > 0 { parts.append("\(running) running") }
            button.toolTip = "Poly — \(parts.joined(separator: ", "))"
        } else if running > 0 {
            button.attributedTitle = NSAttributedString(string: " \(running)", attributes: [.font: font])
            button.toolTip = "Poly — \(running) running"
        } else {
            button.attributedTitle = NSAttributedString()
            button.toolTip = "Poly"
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

        let groups = rolledUpGroups()
        let waiting = groups.waiting
        let running = groups.running
        let activeIds = Set(waiting.map(\.id)).union(running.map(\.id))
        let recent = recentChats
        let otherRecent = recent.filter { !activeIds.contains($0.id) }

        // Status header
        let summaryItem = NSMenuItem(
            title: statusLine(waiting: waiting.count, running: running.count), action: nil, keyEquivalent: "")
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

        // Needs You chats (highest priority)
        if !waiting.isEmpty {
            menu.addItem(.separator())
            menu.addItem(.sectionHeader(title: "Needs You"))
            for chat in waiting.prefix(6) {
                menu.addItem(makeChatItem(chat, detail: waitingDetail(for: chat)))
            }
            if waiting.count > 6 {
                let more = NSMenuItem(
                    title: "+\(waiting.count - 6) more waiting…", action: #selector(openApp), keyEquivalent: "")
                more.target = self
                menu.addItem(more)
            }
        }

        // Running chats
        if !running.isEmpty {
            menu.addItem(.separator())
            menu.addItem(.sectionHeader(title: "Running"))
            for chat in running.prefix(6) {
                menu.addItem(makeChatItem(chat, detail: agentLabel(chat.agent)))
            }
            if running.count > 6 {
                let more = NSMenuItem(
                    title: "+\(running.count - 6) more running…", action: #selector(openApp), keyEquivalent: "")
                more.target = self
                menu.addItem(more)
            }
        }

        // Recent chats: inline when idle, compact submenu of non-active recents when busy
        if waiting.isEmpty && running.isEmpty {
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

    private func statusLine(waiting: Int, running: Int) -> String {
        switch engine.state {
        case .starting: return "Poly · Starting…"
        case .failed: return "Poly · Not running"
        case .ready:
            var parts: [String] = []
            if cuaActive { parts.append(cuaPaused ? "Computer Use paused" : "Computer Use active") }
            if waiting > 0 { parts.append("\(waiting) needs you") }
            if running > 0 { parts.append("\(running) running") }
            return parts.isEmpty ? "Poly · Idle" : parts.joined(separator: " · ")
        }
    }

    private func makeActionItem(title: String, action: Selector) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
        item.target = self
        return item
    }

    private func makeChatItem(_ chat: ChatEntry, detail: String?) -> NSMenuItem {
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

    private func waitingDetail(for chat: ChatEntry) -> String {
        if chat.waiting > 0 || chat.waitingFor != nil {
            return waitingReason(chat.waitingFor)
        }
        if let term = chat.terminalWaiting {
            let reason: String =
                switch term.kind {
                case "permission": "Needs approval"
                case "question": "Question"
                case "auth": "Sign-in required"
                case "error": "Terminal error"
                default: "Needs input"
                }
            if let app = agentLabel(term.app) {
                return "\(app) in terminal — \(reason)"
            }
            return "Terminal — \(reason)"
        }
        return waitingReason(nil)
    }

    private func waitingReason(_ reason: String?) -> String {
        switch reason {
        case "approval": "Needs approval"
        case "question": "Question"
        case "limit": "Usage limit"
        case "setup": "Setup failed"
        default: "Needs you"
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
