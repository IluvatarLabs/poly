// What Poly is started with: the login shell's environment, read once, and Node.js 26.7 or later. Release builds place
// Node and the engine inside the app bundle (`bundled`); any other build finds Node on the login shell's PATH and runs
// the checkout it was built from. An app opened from the Dock gets PATH=/usr/bin:/bin:/usr/sbin:/sbin, on which
// neither Node nor the agents' CLIs are found, and the agents must inherit what a terminal gives them. The shell is
// read as VS Code reads it. Nothing here falls back: not to the app's own environment, not to another Node.
import Foundation
import os

/// Why Poly is not running, in words for the window.
struct EngineFailure: Equatable, Error, Sendable {
    enum Kind: Equatable, Sendable {
        /// The login shell's environment could not be read.
        case shell
        /// No `node` on the shell's PATH (or at `POLY_NODE`).
        case nodeMissing
        /// A `node` older than 26.7.
        case nodeTooOld
        /// The engine could not be run, or ended before it was ready: `detail` holds its own last words.
        case notStarted
        /// The engine ended after it was ready: `detail` holds its own last words.
        case stopped
    }
    var kind: Kind
    /// One line that says what is wrong, for example "Poly needs Node.js 26.7 or later."
    var summary: String
    /// The facts: what was found where, or what Poly wrote before it stopped.
    var detail: String
}

enum EngineLaunch {
    /// A release build's own engine and Node.js: `Contents/Resources/engine` and `Contents/Helpers/node`, placed
    /// inside the app bundle at release time. Nil in any other build, which runs its checkout on the PATH's Node.
    static let bundled: (engine: URL, node: URL)? = {
        let contents = Bundle.main.bundleURL.appending(path: "Contents")
        let engine = contents.appending(path: "Resources/engine")
        let node = contents.appending(path: "Helpers/node")
        let manager = FileManager.default
        guard manager.fileExists(atPath: engine.appending(path: "server/stdio.ts").path(percentEncoded: false)),
            manager.isExecutableFile(atPath: node.path(percentEncoded: false))
        else { return nil }
        return (engine, node)
    }()

    /// The engine's folder: the release build's own, else the checkout a Debug build was made from (this file is
    /// `<checkout>/macos/Poly/Launch.swift`). A release build names no path of the Mac that built it.
    #if DEBUG
        static let folder =
            bundled?.engine
            ?? URL(filePath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    #else
        static let folder = Bundle.main.bundleURL.appending(path: "Contents/Resources/engine")
    #endif

    /// Node runs the engine's TypeScript directly from 26.7 on.
    private static let lowestNode = [26, 7, 0]
    private static let needsNode = "Poly needs Node.js 26.7 or later."

    /// The Node program and the environment the engine is started with: the login shell's, with every `POLY_*` variable
    /// of the app's own laid over it (the acceptance tests pass `POLY_DATA` and `POLY_NODE` that way). The Node is
    /// `POLY_NODE`, else the release build's own, else the first on the shell's PATH.
    static func prepare() async throws(EngineFailure) -> (node: String, environment: [String: String]) {
        let own = ProcessInfo.processInfo.environment
        let (shell, login) = try await loginEnvironment()
        let environment = login.merging(own.filter { $0.key.hasPrefix("POLY_") }) { _, own in own }
        let node: String
        // An empty POLY_NODE is the same as none.
        if let chosen = environment["POLY_NODE"], !chosen.isEmpty {
            guard FileManager.default.isExecutableFile(atPath: chosen) else {
                throw EngineFailure(
                    kind: .nodeMissing, summary: needsNode, detail: "POLY_NODE is \(chosen), which is not a program.")
            }
            node = chosen
        } else if let bundled {
            node = bundled.node.path(percentEncoded: false)
        } else {
            // Absolute folders only, as the engine finds the agents' CLIs (`src/binaries.ts:1-2`).
            let path = environment["PATH"] ?? ""
            let found = path.split(separator: ":").filter { $0.hasPrefix("/") }.map { "\($0)/node" }
                .first { FileManager.default.isExecutableFile(atPath: $0) }
            guard let found else {
                throw EngineFailure(
                    kind: .nodeMissing, summary: needsNode, detail: "There is no node on the PATH of \(shell): \(path)")
            }
            node = found
        }
        let answer = await run(node, ["--version"], environment: environment)
        let version = String(decoding: answer.output, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        let numbers = version.drop { $0 == "v" }.split(separator: ".").prefix(3)
            .compactMap { Int($0.prefix { $0.isNumber }) }
        guard answer.status == 0, numbers.count == 3, !numbers.lexicographicallyPrecedes(lowestNode) else {
            let found = version.isEmpty ? "a Node that gave no version" : "Node \(version)"
            throw EngineFailure(kind: .nodeTooOld, summary: needsNode, detail: "Found \(found) at \(node).")
        }
        return (node, environment)
    }

    /// The login shell's environment: the shell of the account record, run as a terminal runs it (`-l -i`, starting
    /// from the app's own environment as a terminal's shell starts from its terminal's), printing its environment
    /// between two marks with `/usr/bin/env -0`, so that nothing its startup files print is taken for it.
    private static func loginEnvironment() async throws(EngineFailure) -> (shell: String, environment: [String: String])
    {
        let summary = "Poly could not read your login shell's environment."
        guard let account = getpwuid(getuid()), let field = account.pointee.pw_shell else {
            throw EngineFailure(kind: .shell, summary: summary, detail: "Your account record names no shell.")
        }
        let shell = String(cString: field)
        let opening = UUID().uuidString
        let closing = UUID().uuidString
        let answer = await run(
            shell, ["-l", "-i", "-c", "printf %s \(opening); /usr/bin/env -0; printf %s \(closing)"], environment: nil)
        guard answer.status != nil, let start = answer.output.range(of: Data(opening.utf8)),
            let end = answer.output.range(of: Data(closing.utf8), options: .backwards),
            start.upperBound <= end.lowerBound
        else {
            let what =
                answer.timedOut
                ? "did not finish within 10 seconds"
                : answer.status.map { "exited with status \($0) and printed no environment" } ?? "could not be started"
            let said = String(
                decoding: (answer.errors.isEmpty ? answer.output : answer.errors).suffix(2_000), as: UTF8.self)
            throw EngineFailure(
                kind: .shell, summary: summary, detail: "\(shell) -l -i -c \(what).\(said.isEmpty ? "" : "\n\(said)")")
        }
        var environment: [String: String] = [:]
        for pair in answer.output[start.upperBound..<end.lowerBound].split(separator: 0) {
            let text = String(decoding: pair, as: UTF8.self)
            if let equals = text.firstIndex(of: "=") {
                environment[String(text[..<equals])] = String(text[text.index(after: equals)...])
            }
        }
        return (shell, environment)
    }

    /// What a program wrote, and its exit status.
    private struct Finished: Sendable {
        /// Nil when it did not finish in time (`timedOut`) or could not be started (`errors` says why).
        var status: Int32?
        var timedOut = false
        var output = Data()
        var errors = Data()
    }

    /// Runs a program with no input, reading what it writes, for at most 10 s. Its waits run on a dispatch thread,
    /// never on the main thread or in Swift's cooperative pool.
    private static func run(_ program: String, _ arguments: [String], environment: [String: String]?) async -> Finished
    {
        await withCheckedContinuation { continuation in
            DispatchQueue.global().async {
                continuation.resume(returning: runWaiting(program, arguments, environment, seconds: 10))
            }
        }
    }

    private static func runWaiting(
        _ program: String, _ arguments: [String], _ environment: [String: String]?, seconds: Double
    ) -> Finished {
        let process = Process()
        process.executableURL = URL(filePath: program)
        process.arguments = arguments
        // Assigned only when given. A nil assigned here starts the program with no environment at all, not with the
        // app's: the login shell then has no USER, and Claude Code cannot find its sign-in without it.
        if let environment { process.environment = environment }
        process.standardInput = FileHandle.nullDevice
        let output = Pipe()
        let errors = Pipe()
        process.standardOutput = output
        process.standardError = errors
        let exited = DispatchSemaphore(value: 0)
        process.terminationHandler = { _ in exited.signal() }
        do { try process.run() } catch {
            return Finished(status: nil, errors: Data(error.localizedDescription.utf8))
        }
        // Both pipes are read to their end at once, so a program that writes much never waits on a full pipe.
        let readers = DispatchGroup()
        let written = [output, errors].map { pipe in
            let read = OSAllocatedUnfairLock(initialState: Data())
            DispatchQueue.global().async(group: readers) {
                let data = pipe.fileHandleForReading.readDataToEndOfFile()
                read.withLock { $0 = data }
            }
            return read
        }
        let finished = exited.wait(timeout: .now() + seconds) == .success
        // Ended at once: it has nothing to finish.
        if !finished { kill(process.processIdentifier, SIGKILL) }
        // Something it left running may hold its pipes open; that is not waited for long.
        _ = readers.wait(timeout: .now() + 2)
        return Finished(
            status: finished ? process.terminationStatus : nil, timedOut: !finished, output: written[0].withLock { $0 },
            errors: written[1].withLock { $0 })
    }
}
