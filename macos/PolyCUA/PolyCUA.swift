// PolyCUA, Poly's computer-use helper app. While computer use is on, the engine has macOS start it (`/usr/bin/open -g -n
// PolyCUA.app --args --socket <path> --token <path> --engine <pid> [--ask]`, `src/services/cua-stream.ts`), so it is no
// process's child and macOS holds it, not Poly, responsible for its Accessibility (listed as PolyCUA); its Screen
// Recording macOS still gives to the app it is inside (listed as Poly). `--ask` comes only with the person's turning
// computer use on, never with the engine's start. It has no Dock
// icon, menu or window (`LSUIElement`), listens on one Unix socket (`CuaHost`), and quits on `quit`, when the engine that
// started it ends (Poly's Quit, or a crash of the app or the engine), or when it cannot listen. Orca runs its own
// computer use the same way, in `Orca Computer Use.app` (`native/computer-use-macos`, `AgentRuntime`).
import AppKit
import os

@main
@MainActor
enum PolyCUA {
    static func main() {
        // An agent's MCP server, run by its CLI: computer use's (`CuaMcp`) or Message other chats' (`ChatsMcp`). No app,
        // window or permission of its own.
        if CommandLine.arguments.dropFirst().first == "--mcp" { CuaMcp.run() }
        if CommandLine.arguments.dropFirst().first == "--chats-mcp" { ChatsMcp.run() }
        guard let options = HelperOptions(Array(CommandLine.arguments.dropFirst())) else {
            FileHandle.standardError.write(
                Data(
                    "usage: PolyCUA --socket <path> --token <path> --engine <pid> [--ask] | PolyCUA --mcp | PolyCUA --chats-mcp\n"
                        .utf8))
            exit(64)
        }
        let app = NSApplication.shared
        let helper = Helper(options)
        app.delegate = helper
        app.setActivationPolicy(.accessory)
        // The application holds its delegate weakly.
        withExtendedLifetime(helper) { app.run() }
    }
}

/// What the engine starts the helper with.
struct HelperOptions {
    /// The socket and token of the engine's data folder (`cuaSocketPaths`).
    let socket: String
    let token: String
    /// The engine's process: the one peer whose `resume` is honoured, and the helper ends with it.
    let engine: pid_t
    /// Asks macOS for the permissions PolyCUA lacks, as the person has just turned computer use on.
    let ask: Bool

    init?(_ arguments: [String]) {
        func value(_ flag: String) -> String? {
            guard let at = arguments.firstIndex(of: flag), at + 1 < arguments.count else { return nil }
            let given = arguments[at + 1]
            return given.isEmpty || given.hasPrefix("--") ? nil : given
        }
        guard let socket = value("--socket"), socket.hasPrefix("/"), let token = value("--token"), token.hasPrefix("/"),
            let engine = value("--engine").flatMap({ pid_t($0) }), engine > 1
        else { return nil }
        self.socket = socket
        self.token = token
        self.engine = engine
        ask = arguments.contains("--ask")
    }
}

@MainActor
final class Helper: NSObject, NSApplicationDelegate {
    private static let log = Logger(subsystem: "dev.poly.cua", category: "helper")
    private let options: HelperOptions
    private var host: CuaHost?
    private var engineWatch: DispatchSourceProcess?

    init(_ options: HelperOptions) {
        self.options = options
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let engine = options.engine
        // Watched before it is checked, so an engine that ends between the two is still seen to end.
        let watch = DispatchSource.makeProcessSource(identifier: engine, eventMask: .exit, queue: .main)
        // `@Sendable` and on the main queue: the handler is not taken for main-actor code that may run elsewhere (the
        // launch crash of 0.2.0/0.2.1, `CuaHost.start`).
        watch.setEventHandler { @Sendable in
            MainActor.assumeIsolated { NSApp.terminate(nil) }
        }
        watch.resume()
        engineWatch = watch
        guard kill(engine, 0) == 0 || errno == EPERM else {
            Self.log.error("The engine \(engine, privacy: .public) has already ended.")
            NSApp.terminate(nil)
            return
        }
        let host = CuaHost(
            socketPath: options.socket, tokenPath: options.token, enginePid: engine,
            onQuit: { @Sendable in
                Task { @MainActor in NSApp.terminate(nil) }
            })
        do {
            try host.start()
        } catch {
            // Its reason is in the log (`CuaHost.start`); another helper may be listening there.
            NSApp.terminate(nil)
            return
        }
        self.host = host
        let cuaEngine = host.engine
        if options.ask {
            CuaEngine.askForPermissions()
            Task { await cuaEngine.watchPermissions(screenAsked: true) }
        }
        if !AXIsProcessTrusted() {
            Task { await cuaEngine.settleAccessibilityTrust() }
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        engineWatch?.cancel()
        engineWatch = nil
        host?.stop()
        host = nil
    }
}
