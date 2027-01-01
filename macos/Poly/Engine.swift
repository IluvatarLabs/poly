// The engine, as this app's child process: `node server/stdio.ts` of a snapshot of the checkout taken at launch
// (`EngineSnapshot`), the same engine that `npm start` runs behind its HTTP server. Here it is reached over its
// standard input and output, one JSON object per line (`server/stdio.ts`), so no port is open. The app starts it with
// the login shell's environment (`Launch.swift`); the page in the window reaches it through `Bridge.swift`. It ends
// when the app goes, however the app goes: this process holds its stdin, and the engine ends when that closes. Its
// stderr, its log, is also written to `~/Library/Logs/<the app's name>/engine.log`, which Help › Show Logs reveals.
import Foundation
import Observation

@MainActor @Observable
final class Engine {
    enum State: Equatable {
        case starting
        case ready
        case failed(EngineFailure)
    }

    /// The engine's answer to one request: what `server/main.ts` would send over HTTP. Its body is text, or bytes (an
    /// image, a file's raw bytes), which the engine sends in base64 as `body64` (`server/stdio.ts`).
    struct Reply {
        var status: Int
        var headers: [String: String]
        var body: Data
    }

    /// One part of an answer as it comes (`stream`): its head, its body in one piece or many (a large body comes in
    /// pieces, `server/stdio.ts`, so no side ever holds it as one string), then its end: whole (`nil`), or broken off,
    /// with why.
    enum Part {
        case head(status: Int, headers: [String: String])
        case piece(Data)
        case end(failure: String?)
    }

    /// The log's folder under `~/Library`, named as the app is: a test copy (`PolyTest`) keeps its own log, apart
    /// from Poly's.
    private static let logFolder =
        "Logs/\(Bundle.main.object(forInfoDictionaryKey: "CFBundleName") as? String ?? "Poly")"
    /// Where the engine's log is kept, under `~/Library/Logs`.
    static let logFile = URL.libraryDirectory.appending(path: "\(logFolder)/engine.log")
    /// One rotated backup beside `logFile`, replaced whenever `logFile` reaches `maxLogBytes`.
    private static let rotatedLogFile = URL.libraryDirectory.appending(path: "\(logFolder)/engine.1.log")
    /// Size cap for `logFile` (10 MiB) before rotating to `engine.1.log`.
    private static let maxLogBytes: UInt64 = 10 * 1024 * 1024

    private(set) var state: State = .starting
    /// Told each of the engine's events, by name with its JSON text, and `nil` once when the engine has gone.
    @ObservationIgnored private var followers: [UUID: ((name: String, data: String)?) -> Void] = [:]

    func follow(_ id: UUID, _ receive: @escaping ((name: String, data: String)?) -> Void) { followers[id] = receive }

    func unfollow(_ id: UUID) { followers.removeValue(forKey: id) }

    private func publish(_ event: (name: String, data: String)?) {
        for receive in followers.values { receive(event) }
    }

    /// One line from the engine: an answer, which has an `id`, or an event. An answer is one line (`status` with `body`
    /// or `body64`), or a head (`status` with `more`), then `piece64` lines, then `end`, with `error` where it broke off.
    private struct Line: Decodable {
        var id: Int?
        var status: Int?
        var headers: [String: String]?
        var body: String?
        var body64: String?
        var more: Bool?
        var piece64: String?
        var end: Bool?
        var error: String?
        var event: String?
        var data: String?
    }
    /// One request; `range` the page's `Range` header where it sent one (a movie's player asks a part at a time).
    private struct Request: Encodable {
        var id: Int
        var method: String
        var path: String
        var body: String?
        var range: String?
    }
    /// What the engine's pipes and its end deliver, each pipe in its own order. Empty data is a pipe's end.
    private enum Input: Sendable {
        case output(Data)
        case errors(Data)
        case exited(String)
    }

    @ObservationIgnored private var process: Process?
    /// The engine's stdin.
    @ObservationIgnored private var input: FileHandle?
    /// The engine's stdout and stderr read handles, kept so `restart` and `finish` can drop them if a detached child
    /// inherits the pipe.
    @ObservationIgnored private var output: FileHandle?
    @ObservationIgnored private var errors: FileHandle?
    /// Writes go out in order and off the main thread: a pipe that is full waits for the engine to read.
    @ObservationIgnored private let writer = DispatchQueue(label: "dev.poly.engine.stdin")
    @ObservationIgnored private var feed: AsyncStream<Input>.Continuation?
    /// `start()` is under way, so a second call does nothing.
    @ObservationIgnored private var starting = false
    /// Force restart is under way (`restart`): the window keeps its page meanwhile.
    private(set) var restarting = false
    /// What the engine was last started with, for `restart`, which waits for no shell.
    @ObservationIgnored private var launched: (node: String, environment: [String: String])?
    /// The app asked it to stop: its end is then not a failure.
    @ObservationIgnored private var stopping = false
    @ObservationIgnored private var lastId = 0
    /// Who takes each answer's parts as they come, by the request's id; gone once its end has come or it was cancelled.
    @ObservationIgnored private var streams: [Int: (Part) -> Void] = [:]
    /// What stdout has sent since its last newline.
    @ObservationIgnored private var partial = Data()
    /// The last 16 KB of stderr, the engine's log: its own last words, should it stop.
    @ObservationIgnored private var lastWords = Data()
    /// `logFile`, open to append, while an engine runs, and its tracked byte size for rotation.
    @ObservationIgnored private var log: FileHandle?
    @ObservationIgnored private var logBytes: UInt64 = 0
    /// Monotonic timestamp when the current `start()` attempt began, for elapsed-ms startup stage logs.
    @ObservationIgnored private var launchStart: SuspendingClock.Instant?
    @ObservationIgnored private var openPipes = 0
    @ObservationIgnored private var exit: String?
    /// The data folder the engine is started on, as `server/stdio.ts` reads it (`POLY_DATA`, else `~/.poly` in the
    /// engine's own `HOME`), made absolute from the engine's working folder, as `path.resolve` makes it. Set before the
    /// engine starts, so it is there once the engine is ready.
    @ObservationIgnored private(set) var dataFolder: URL?
    /// The snapshot the engine runs from, held while it does (`EngineSnapshot.Hold`).
    @ObservationIgnored private var snapshotHold: EngineSnapshot.Hold?
    /// Why the engine runs from its checkout, not a snapshot, for the window to say once; nil once said.
    var notice: String?
    private static let fallbackKey = "engineSnapshotFallback"

    /// A snapshot failure's words with the names `EngineSnapshot` gives each attempt (`.staging-`, `.current-`,
    /// `.removing-`, each with a new UUID) made one, and every 12-hex name too: a snapshot's, the hash of what it holds,
    /// which each change of the files makes anew (the folder a hold locks in, the link's target), and the checkout's
    /// folder above them, which stays; so the same cause reads the same at every launch.
    static func cause(of words: String) -> String {
        let made = #"\.(staging|current|removing)-[0-9A-Fa-f]{8}(-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}"#
        let named = #"\b[0-9a-f]{12}\b"#
        return words.replacingOccurrences(of: made, with: ".$1", options: .regularExpression)
            .replacingOccurrences(of: named, with: "<snapshot>", options: .regularExpression)
    }

    /// Reads the login shell's environment, finds Node and starts the engine. Called at launch, and by Try Again and
    /// Restart.
    func start() async {
        guard !starting, process == nil else { return }
        starting = true
        defer { starting = false }
        if state != .starting { state = .starting }
        launchStart = SuspendingClock.now
        // Opened first, so that Show Logs finds the file whatever happens next.
        let opened = Self.openLog()
        log = opened.handle
        logBytes = opened.size
        logStage("shell-env")
        let launch: (node: String, environment: [String: String])
        do throws(EngineFailure) {
            if restarting, let launched { launch = launched } else { launch = try await EngineLaunch.prepare() }
        } catch {
            logStage("failed (\(error.kind))")
            closeLog()
            launchStart = nil
            state = .failed(error)
            return
        }
        launched = launch
        // Its files as they are now, which no later change of the checkout reaches (`EngineSnapshot`). The engine that
        // ran before has ended (`process` is nil), so its snapshot is let go first. Where none can be made (a checkout on
        // another volume, or on one that is not APFS), it runs from the checkout, as before snapshots, and says why. A
        // release build's own engine needs none: its bundle never changes while it runs (an update replaces it only
        // after Quit).
        snapshotHold = nil
        let root = EngineSnapshot.root(for: EngineLaunch.folder)
        var engineFolder = EngineLaunch.folder
        logStage(EngineLaunch.bundled == nil ? "snapshot" : "snapshot (bundled)")
        if EngineLaunch.bundled == nil {
            do {
                let taken = try await Task.detached { try EngineSnapshot.take(of: EngineLaunch.folder, in: root) }.value
                snapshotHold = taken.hold
                engineFolder = taken.snapshot
            } catch {
                let checkout = EngineLaunch.folder.path(percentEncoded: false)
                let why =
                    "Poly could not make a snapshot of its engine (\(error.localizedDescription)), so it runs from "
                    + "\(checkout) itself. A change to those files while Poly runs reaches what the engine starts next; "
                    + "restart Poly after one."
                writeLog(Data("\(why)\n".utf8))
                // Once for each reason, not at every start: the reason without the names a launch makes anew (a staging
                // folder's, a link's), which the words of the failure carry and which differ each time.
                let cause = Self.cause(of: why)
                if UserDefaults.standard.string(forKey: Self.fallbackKey) != cause {
                    UserDefaults.standard.set(cause, forKey: Self.fallbackKey)
                    notice = why
                }
            }
        }
        // An empty value is none, as `||` reads it there.
        let given = { (name: String) in launch.environment[name].flatMap { $0.isEmpty ? nil : $0 } }
        let data = given("POLY_DATA") ?? "\(given("HOME") ?? NSHomeDirectory())/.poly"
        dataFolder = URL(filePath: data, relativeTo: EngineLaunch.folder).standardizedFileURL
        let process = Process()
        let input = Pipe()
        let output = Pipe()
        let errors = Pipe()
        process.executableURL = URL(filePath: launch.node)
        process.arguments = [engineFolder.appending(path: "server/stdio.ts").path(percentEncoded: false)]
        // The checkout stays its working folder, from which a relative `POLY_DATA` is read, as before.
        process.currentDirectoryURL = EngineLaunch.folder
        // Where computer use's helper app is, for the engine to have macOS start it while computer use is on
        // (`src/services/cua-stream.ts`); the engine keeps it from its own children.
        var environment = launch.environment
        let helper = Bundle.main.bundleURL.appending(path: "Contents/Helpers/PolyCUA.app")
        if FileManager.default.fileExists(atPath: helper.path(percentEncoded: false)) {
            environment["POLY_CUA_APP"] = helper.path(percentEncoded: false)
        }
        process.environment = environment
        process.standardInput = input
        process.standardOutput = output
        process.standardError = errors
        let (inputs, feed) = AsyncStream.makeStream(of: Input.self)
        process.terminationHandler = { ended in
            feed.yield(
                .exited(
                    ended.terminationReason == .uncaughtSignal
                        ? "It was ended by signal \(ended.terminationStatus)."
                        : "It exited with status \(ended.terminationStatus)."))
        }
        logStage("spawn")
        do {
            try process.run()
        } catch {
            logStage("failed (notStarted)")
            closeLog()
            launchStart = nil
            state = .failed(
                EngineFailure(kind: .notStarted, summary: "Poly did not start.", detail: error.localizedDescription))
            return
        }
        // A write to an engine that has gone is then an error, never a signal that would end the app.
        _ = fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
        // Read as bytes and never as lines: Foundation's line readers also cut at U+2028 and U+2029, which JSON
        // carries raw. No other process holds these pipes (`server/stdio.ts`), so both end when the engine does.
        output.fileHandleForReading.readabilityHandler = { handle in
            let data = handle.availableData
            if data.isEmpty { handle.readabilityHandler = nil }
            feed.yield(.output(data))
        }
        errors.fileHandleForReading.readabilityHandler = { handle in
            let data = handle.availableData
            if data.isEmpty { handle.readabilityHandler = nil }
            feed.yield(.errors(data))
        }
        self.process = process
        self.input = input.fileHandleForWriting
        self.output = output.fileHandleForReading
        self.errors = errors.fileHandleForReading
        self.feed = feed
        stopping = false
        partial = Data()
        lastWords = Data()
        openPipes = 2
        exit = nil
        Task {
            for await item in inputs {
                guard self.process === process else { break }
                receive(item)
            }
        }
        // Started: the checkout's snapshots that no app holds go, and the disk they pin with them.
        if engineFolder != EngineLaunch.folder {
            let kept = engineFolder.lastPathComponent
            Task.detached { EngineSnapshot.prune(root, keeping: kept) }
        }
    }

    /// Asks the engine as the page does over HTTP (a method, a path with its query, a POST's JSON text, the page's
    /// `Range`) and hands each part of the answer to `receive` as it comes, on the main actor. The request's id, for
    /// `cancel`; `nil` when the engine is not running, and `receive` is then never called.
    func stream(
        method: String, path: String, body: String? = nil, range: String? = nil,
        _ receive: @escaping (Part) -> Void
    ) -> Int? {
        guard state == .ready, let input else { return nil }
        lastId += 1
        let id = lastId
        let request = Request(id: id, method: method, path: path, body: body, range: range)
        guard let encoded = try? JSONEncoder().encode(request) else { return nil }
        streams[id] = receive
        let line = encoded + Data([0x0A])
        // A write fails only when the engine's stdin has closed: it is going, and its end ends this answer.
        writer.async { try? input.write(contentsOf: line) }
        return id
    }

    /// The asker no longer waits: the rest of that answer is dropped as it comes, and the engine is told, so that it
    /// stops reading what no one will take (`{"cancel": <id>}`, `server/stdio.ts`).
    func cancel(_ id: Int) {
        guard streams.removeValue(forKey: id) != nil, let input else { return }
        let line = Data("{\"cancel\":\(id)}\n".utf8)
        writer.async { try? input.write(contentsOf: line) }
    }

    /// Asks the engine and gathers the whole answer: for a small one (`running`). `nil` when the engine is not running,
    /// goes before it answers, breaks the answer off, or, with `limit`, has not answered by then.
    func request(method: String, path: String, body: String? = nil, within limit: Duration? = nil) async -> Reply? {
        let gathering = Gathering()
        return await withCheckedContinuation { call in
            gathering.call = call
            guard
                let id = stream(method: method, path: path, body: body, { part in gathering.take(part) })
            else {
                gathering.finish(nil)
                return
            }
            if let limit {
                Task {
                    try? await Task.sleep(for: limit)
                    self.cancel(id)
                    gathering.finish(nil)
                }
            }
        }
    }

    /// One answer's parts gathered whole, for `request`.
    @MainActor private final class Gathering {
        var call: CheckedContinuation<Reply?, Never>?
        private var head: (status: Int, headers: [String: String])?
        private var body = Data()

        func take(_ part: Part) {
            switch part {
            case .head(let status, let headers): head = (status, headers)
            case .piece(let piece): body.append(piece)
            case .end(let failure):
                finish(failure == nil ? head.map { Reply(status: $0.status, headers: $0.headers, body: body) } : nil)
            }
        }

        func finish(_ reply: Reply?) {
            call?.resume(returning: reply)
            call = nil
        }
    }

    /// What Quit asks about (`GET /api/running`): the chats that run a turn together with those whose agent left work
    /// running after its turn, since Quit ends both, the terminals that run a command, and how many actively working
    /// chats can be auto-resumed on reopen. None with no engine: nothing runs then. `nil` when a running engine has not
    /// said within two seconds.
    func running() async -> (chats: Int, terminals: Int, resumable: Int)? {
        struct Running: Decodable {
            var chats: Int
            var background: Int
            var terminals: Int
            var resumable: Int?
        }
        guard state == .ready else { return (0, 0, 0) }
        guard let reply = await request(method: "GET", path: "/api/running", within: .seconds(2)),
            let running = try? JSONDecoder().decode(Running.self, from: reply.body)
        else { return process == nil ? (0, 0, 0) : nil }
        return (running.chats + running.background, running.terminals, running.resumable ?? 0)
    }

    /// Reads whether planned restarts resume actively working chats (`GET /api/settings`), defaulting to true.
    func resumeOnRestart() async -> Bool {
        struct Resumable: Decodable { var resumeOnRestart: Bool? }
        guard state == .ready,
            let reply = await request(method: "GET", path: "/api/settings", within: .seconds(2)),
            let decoded = try? JSONDecoder().decode(Resumable.self, from: reply.body)
        else { return true }
        return decoded.resumeOnRestart ?? true
    }

    /// Saves the Quit checkbox choice locally before `stop()`, without stalling Quit on remote SSH sync.
    func setResumeOnRestart(_ on: Bool) async {
        guard state == .ready else { return }
        _ = await request(
            method: "POST", path: "/api/settings",
            body: "{\"resumeOnRestart\":\(on ? "true" : "false"),\"_localOnly\":true}",
            within: .seconds(5))
    }

    /// Ends the engine and returns when it has gone. Closing its stdin makes it stop its running turns and exit
    /// (`server/stdio.ts`, `shutdown`), which takes about 11 s at worst (`src/engine.ts:30-34`); past 15 s it is
    /// killed, and its workers then end their own process groups (`src/provider-worker.ts:64-70`). Called when the app
    /// quits, and by `restart`, with a shorter wait.
    func stop(within wait: Duration = .seconds(15)) async {
        guard let process else { return }
        stopping = true
        try? input?.close()
        let limit = SuspendingClock.now + wait
        while process.isRunning {
            if SuspendingClock.now > limit {
                kill(process.processIdentifier, SIGKILL)
                break
            }
            try? await Task.sleep(for: .milliseconds(50))
        }
    }

    /// Force restart, where the engine does not answer (`macAction`, `restartEngine`): ends it, by force where it has not
    /// ended by itself in 3 s, and starts it again. Its workers end their agents as it goes (`src/provider-worker.ts`);
    /// what still runs of all that was under it 2 s later is killed, so that no agent of this engine writes in a session
    /// the next one resumes. Returns once the new one is ready, or has failed.
    func restart() async {
        guard let process, !stopping, !restarting else { return }
        restarting = true
        defer { restarting = false }
        state = .starting
        let under = Self.under(process.processIdentifier)
        await stop(within: .seconds(3))
        let limit = SuspendingClock.now + .seconds(2)
        while SuspendingClock.now < limit, under.contains(where: { kill($0, 0) == 0 }) {
            try? await Task.sleep(for: .milliseconds(50))
        }
        for one in under { kill(one, SIGKILL) }
        let drainLimit = SuspendingClock.now + .seconds(2)
        while self.process != nil, SuspendingClock.now < drainLimit {
            try? await Task.sleep(for: .milliseconds(20))
        }
        if self.process != nil {
            if process.isRunning { kill(process.processIdentifier, SIGKILL) }
            output?.readabilityHandler = nil
            errors?.readabilityHandler = nil
            openPipes = 0
            finish(exit ?? "It was stopped for restart.")
        }
        await start()
        while state == .starting, !stopping { try? await Task.sleep(for: .milliseconds(20)) }
    }

    /// Every process under `pid`.
    private static func under(_ pid: pid_t) -> [pid_t] {
        var found = [pid_t](repeating: 0, count: 1024)
        let count = proc_listchildpids(pid, &found, Int32(found.count * MemoryLayout<pid_t>.size))
        return found.prefix(Int(max(0, count))).flatMap { [$0] + under($0) }
    }

    private func receive(_ item: Input) {
        switch item {
        case .output(let data):
            if data.isEmpty { openPipes -= 1 } else { cut(data) }
        case .errors(let data):
            if data.isEmpty {
                openPipes -= 1
            } else {
                lastWords = (lastWords + data).suffix(16_384)
                writeLog(data)
            }
        case .exited(let how):
            exit = how
        }
        // Over only when both pipes have been read to their ends, so that every line and the last words are in.
        if openPipes == 0, let exit { finish(exit) }
    }

    /// Cuts stdout at byte 0x0A and nowhere else (`server/stdio.ts`).
    private func cut(_ data: Data) {
        var rest = data[...]
        while let newline = rest.firstIndex(of: 0x0A) {
            partial.append(rest[..<newline])
            line(partial)
            partial = Data()
            rest = rest[rest.index(after: newline)...]
        }
        partial.append(rest)
    }

    /// One line of stdout: the answer to a waiting request, or an event.
    private func line(_ text: Data) {
        guard let line = try? JSONDecoder().decode(Line.self, from: text) else {
            // Not a line of the protocol, so nothing after it can be trusted: the engine is ended, and the window
            // shows the line.
            lastWords.append(Data("\nThe engine wrote a line the app cannot read: ".utf8) + text.prefix(2048))
            process?.terminate()
            return
        }
        if let id = line.id {
            // No one takes an answer that came after its limit or its asker went; a part that is not base64 breaks the
            // answer off, as when the engine goes.
            guard let receive = streams[id] else { return }
            if let status = line.status {
                receive(.head(status: status, headers: line.headers ?? [:]))
                if line.more == true { return }
                let body: Data? =
                    if let body64 = line.body64 { Data(base64Encoded: body64) } else { Data((line.body ?? "").utf8) }
                streams[id] = nil
                if let body {
                    if !body.isEmpty { receive(.piece(body)) }
                    receive(.end(failure: nil))
                } else {
                    receive(.end(failure: "The engine sent an answer the app cannot read."))
                }
            } else if let piece64 = line.piece64 {
                if let piece = Data(base64Encoded: piece64) {
                    receive(.piece(piece))
                } else {
                    streams[id] = nil
                    receive(.end(failure: "The engine sent a part the app cannot read."))
                }
            } else if line.end == true {
                streams[id] = nil
                receive(.end(failure: line.error))
            }
        } else if line.event == "ready" {
            // The engine holds its lock and is open (`server/stdio.ts`): the window shows the page from here on.
            if state == .starting {
                logStage("ready")
                launchStart = nil
                state = .ready
            }
            publish(("ready", "{}"))
        } else if let event = line.event {
            publish((event, line.data ?? "{}"))
        }
    }

    /// The process and both its pipes have ended: every waiting request is answered with `nil`, the page's open
    /// requests end, and, unless the app asked for it, the window says why.
    private func finish(_ how: String) {
        let started = state == .ready
        if !started, !stopping { logStage("failed (notStarted)") }
        launchStart = nil
        process = nil
        input = nil
        output?.readabilityHandler = nil
        try? output?.close()
        output = nil
        errors?.readabilityHandler = nil
        try? errors?.close()
        errors = nil
        closeLog()
        feed?.finish()
        feed = nil
        let broken = streams
        streams = [:]
        for receive in broken.values { receive(.end(failure: "Poly stopped before it answered.")) }
        publish(nil)
        guard !stopping else { return }
        let words = String(decoding: lastWords, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        state = .failed(
            EngineFailure(
                kind: started ? .stopped : .notStarted, summary: started ? "Poly stopped." : "Poly did not start.",
                detail: words.isEmpty ? how : "\(words)\n\(how)"))
    }

    private func logStage(_ stage: String) {
        let timestamp = Date.now.ISO8601Format(
            .iso8601.year().month().day().time(includingFractionalSeconds: true).timeZone(separator: .omitted))
        let elapsed: String
        if let launchStart {
            let duration = launchStart.duration(to: .now)
            let ms = duration.components.seconds * 1000 + duration.components.attoseconds / 1_000_000_000_000_000
            elapsed = " (\(max(0, ms))ms)"
        } else {
            elapsed = ""
        }
        writeLog(Data("[\(timestamp)] launch: \(stage)\(elapsed)\n".utf8))
    }

    /// Appends `data` to `logFile`, rotating to `engine.1.log` once the file would reach `maxLogBytes`.
    private func writeLog(_ data: Data) {
        guard !data.isEmpty, log != nil else { return }
        if logBytes > 0, logBytes + UInt64(data.count) >= Self.maxLogBytes {
            rotateLog()
        }
        guard let active = log else { return }
        do {
            try active.write(contentsOf: data)
            logBytes += UInt64(data.count)
        } catch {
            // A write that fails costs the file a line; the window still shows the last words.
        }
    }

    private func rotateLog() {
        closeLog()
        let path = Self.logFile.path(percentEncoded: false)
        let rotatedPath = Self.rotatedLogFile.path(percentEncoded: false)
        _ = rename(path, rotatedPath)
        let descriptor = open(path, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0o644)
        if descriptor >= 0 {
            log = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        }
    }

    private func closeLog() {
        try? log?.close()
        log = nil
        logBytes = 0
    }

    /// `logFile`, opened to append (after rotating to `engine.1.log` if already at or above `maxLogBytes`): what an
    /// earlier run wrote stays, for a run that ended badly, and a second copy of the app, refused by the engine's lock,
    /// adds its refusal whole. The engine's child processes do not inherit it. `nil` when it cannot be opened: the
    /// engine runs without the file.
    private static func openLog() -> (handle: FileHandle?, size: UInt64) {
        try? FileManager.default.createDirectory(
            at: logFile.deletingLastPathComponent(), withIntermediateDirectories: true)
        let path = logFile.path(percentEncoded: false)
        let rotatedPath = rotatedLogFile.path(percentEncoded: false)
        if let attrs = try? FileManager.default.attributesOfItem(atPath: path),
            let size = (attrs[.size] as? NSNumber)?.uint64Value, size >= maxLogBytes
        {
            _ = rename(path, rotatedPath)
        }
        let descriptor = open(path, O_WRONLY | O_APPEND | O_CREAT | O_CLOEXEC, 0o644)
        guard descriptor >= 0 else { return (nil, 0) }
        var info = stat()
        let currentSize: UInt64 = fstat(descriptor, &info) == 0 && info.st_size > 0 ? UInt64(info.st_size) : 0
        return (FileHandle(fileDescriptor: descriptor, closeOnDealloc: true), currentSize)
    }
}
