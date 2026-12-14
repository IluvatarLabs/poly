// PolyCUA's Unix domain socket: the one place Poly's computer use listens, and only while computer use is on. The engine
// has macOS start this helper (`open -g -n`, `src/services/cua-stream.ts`), names the socket and token it listens on
// (one pair per data folder, `cuaSocketPaths` in `src/final-machines/cua-mcp.ts`) and its own process, and sends `quit` when
// computer use is turned off; the helper also ends with that process (`PolyCUA.swift`). No TCP port, no HTTP: the socket is
// `0600`, and each request carries the 32-byte random hex token of the `0600` file beside it, made at each start. It never
// takes over a socket another host still listens on, and at its end removes only the socket and token it made. Safe socket
// path checks are modeled on Orca's `UnixSocketPathSafety.swift`.
import Darwin
import Foundation
import Security
import os

/// Path-safety helpers preventing accidental deletion or replacement of non-socket files.
enum CuaSocketPathSafety {
    static func isSocketMode(_ mode: mode_t) -> Bool {
        (mode & mode_t(S_IFMT)) == mode_t(S_IFSOCK)
    }

    static func existingPathMode(_ path: String) -> mode_t? {
        var st = stat()
        guard lstat(path, &st) == 0 else { return nil }
        return st.st_mode
    }

    static func shouldRejectExistingPathAfterBindFailure(bindErrno: Int32, existingMode: mode_t?) -> Bool {
        bindErrno == EADDRINUSE && existingMode.map { !isSocketMode($0) } == true
    }
}

/// Manages authenticated Unix-socket status push subscribers (`method: "subscribe"`).
private final class CuaSubscriberHub: @unchecked Sendable {
    private let queue = DispatchQueue(label: "dev.poly.cua.subscribers")
    private var sources: [Int32: DispatchSourceRead] = [:]

    func add(fd: Int32, initialPayload: [String: Any]) {
        let initialData = Self.encodeLine(initialPayload)
        queue.async { [weak self] in
            guard let self else {
                close(fd)
                return
            }
            _ = fcntl(fd, F_SETNOSIGPIPE, 1)
            let flags = fcntl(fd, F_GETFL, 0)
            if flags >= 0 { _ = fcntl(fd, F_SETFL, flags | O_NONBLOCK) }
            if let initialData, !Self.writeAll(fd: fd, data: initialData) {
                close(fd)
                return
            }
            let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: self.queue)
            source.setEventHandler { [weak self] in
                var scratch = [UInt8](repeating: 0, count: 256)
                let count = read(fd, &scratch, scratch.count)
                if count == 0 || (count < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
                    self?.removeLocked(fd: fd)
                }
            }
            source.setCancelHandler {
                close(fd)
            }
            self.sources[fd] = source
            source.resume()
        }
    }

    func broadcast(status: CuaStatusSnapshot) {
        guard let data = Self.encodeLine(["event": "cua", "status": status.dictionary]) else { return }
        queue.async { [weak self] in
            guard let self else { return }
            var dead: [Int32] = []
            for fd in self.sources.keys where !Self.writeAll(fd: fd, data: data) {
                dead.append(fd)
            }
            for fd in dead {
                self.removeLocked(fd: fd)
            }
        }
    }

    func closeAll() {
        queue.async { [weak self] in
            guard let self else { return }
            let active = Array(self.sources.values)
            self.sources.removeAll()
            for source in active {
                source.cancel()
            }
        }
    }

    private func removeLocked(fd: Int32) {
        if let source = sources.removeValue(forKey: fd) {
            source.cancel()
        }
    }

    private static func encodeLine(_ payload: [String: Any]) -> Data? {
        guard var data = try? JSONSerialization.data(withJSONObject: payload) else { return nil }
        data.append(0x0A)
        return data
    }

    private static func writeAll(fd: Int32, data: Data) -> Bool {
        data.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return false }
            var offset = 0
            while offset < raw.count {
                let written = write(fd, base.advanced(by: offset), raw.count - offset)
                if written < 0 {
                    if errno == EINTR { continue }
                    return false
                }
                if written == 0 { return false }
                offset += written
            }
            return true
        }
    }
}

/// The lifecycle of PolyCUA's Unix domain socket and bearer token.
@MainActor
final class CuaHost {
    private static let log = Logger(subsystem: "dev.poly.cua", category: "cua")
    private nonisolated static let maxLineBytes = 2 * 1024 * 1024

    let engine = CuaEngine()
    private let socketPath: String
    private let tokenPath: String
    /// The engine that started this helper (`--engine`): the one peer whose `resume` is honoured, since only Poly's page
    /// reaches it.
    private let enginePid: pid_t
    /// What `quit` does, once its answer has been written: the helper's end.
    private let onQuit: @Sendable () -> Void

    private let acceptQueue = DispatchQueue(label: "dev.poly.cua.accept")
    private let clientQueue = DispatchQueue(label: "dev.poly.cua.client", attributes: .concurrent)
    private let subscribers = CuaSubscriberHub()
    private var acceptSource: DispatchSourceRead?
    private var listenFd: Int32 = -1
    /// The socket and token this process made, as the kernel knows them, for `stop`.
    private var socketFile: (path: String, identity: FileIdentity)?
    private var tokenFile: (path: String, identity: FileIdentity)?
    private var started = false
    /// The socket's lock, held while this helper runs (`holdLock`).
    private var lockFd: Int32 = -1

    init(socketPath: String, tokenPath: String, enginePid: pid_t, onQuit: @escaping @Sendable () -> Void) {
        self.socketPath = socketPath
        self.tokenPath = tokenPath
        self.enginePid = enginePid
        self.onQuit = onQuit
    }

    /// Binds the socket and writes the token; throws, having left nothing behind, when either cannot be made.
    func start() throws {
        guard !started else { return }
        var bound: (fd: Int32, identity: FileIdentity)?
        do {
            // The socket first: when another helper still listens there, this one stops before it writes a token over
            // that helper's.
            try Self.ensurePrivateDirectory(
                URL(filePath: socketPath).deletingLastPathComponent().path(percentEncoded: false))
            if lockFd < 0 { lockFd = try Self.holdLock(at: socketPath + ".lock") }
            let socket = try Self.bindUnixSocket(at: socketPath)
            bound = socket
            let token = try Self.generateBearerToken()
            let tokenIdentity = try Self.writePrivateToken(token, to: tokenPath)
            let fd = socket.fd

            started = true
            listenFd = fd
            socketFile = (socketPath, socket.identity)
            tokenFile = (tokenPath, tokenIdentity)

            let capturedEngine = engine
            let capturedQueue = clientQueue
            let capturedHub = subscribers
            let capturedEnginePid = enginePid
            let capturedQuit = onQuit
            Task {
                // Held strongly: the hub lives as long as this host, and `stop` clears the handler.
                await capturedEngine.setOnStatusChange { @Sendable snapshot in
                    capturedHub.broadcast(status: snapshot)
                }
            }

            let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: acceptQueue)
            // `@Sendable`: both handlers run on `acceptQueue`. Without it, Swift 6 makes a closure written in this
            // main-actor class main-actor-isolated and traps when it runs anywhere else (the launch crash of 0.2.0/0.2.1).
            source.setEventHandler { @Sendable in
                Self.acceptPendingClients(
                    listenFd: fd,
                    context: ClientContext(
                        expectedToken: token, engine: capturedEngine, enginePid: capturedEnginePid,
                        subscribers: capturedHub, onQuit: capturedQuit),
                    queue: capturedQueue)
            }
            source.setCancelHandler { @Sendable in
                close(fd)
            }
            acceptSource = source
            source.resume()
            Self.log.info("CUA Unix socket listening at \(self.socketPath, privacy: .public)")
        } catch {
            Self.log.error("Failed to start CUA Unix socket: \(error.localizedDescription, privacy: .public)")
            if let bound {
                close(bound.fd)
                Self.unlinkIfSame(socketPath, bound.identity)
            }
            if lockFd >= 0 {
                close(lockFd)
                lockFd = -1
            }
            throw error
        }
    }

    /// One helper per socket: an exclusive `flock` on `<socket>.lock`, held for the helper's life and freed by the kernel
    /// at its end, a crash included. Without it, two helpers started at once over a stale socket could each find no one
    /// listening there, and the second's `unlink` and `bind` would orphan the first, listening on a path no longer its.
    /// A helper that is quitting frees it within moments, so it is waited for up to 3 s.
    private static func holdLock(at path: String) throws -> Int32 {
        let fd = open(path, O_RDWR | O_CREAT | O_CLOEXEC | O_NOFOLLOW, 0o600)
        guard fd >= 0 else {
            throw CuaError.actionFailed("Could not open \(path): \(String(cString: strerror(errno)))")
        }
        for _ in 0..<30 {
            if flock(fd, LOCK_EX | LOCK_NB) == 0 { return fd }
            guard errno == EWOULDBLOCK || errno == EINTR else { break }
            usleep(100_000)
        }
        close(fd)
        throw CuaError.actionFailed("Another PolyCUA holds \(path); it is left in place.")
    }

    /// Idempotent cleanup, at the helper's end (`PolyCUA.swift`, `applicationWillTerminate`).
    func stop() {
        let oldSocket = socketFile
        let oldToken = tokenFile
        started = false
        socketFile = nil
        tokenFile = nil

        if let source = acceptSource {
            acceptSource = nil
            listenFd = -1
            source.cancel()
        } else if listenFd >= 0 {
            close(listenFd)
            listenFd = -1
        }
        subscribers.closeAll()
        // Only what this process made: a host started since on the same paths keeps its socket and token.
        if let oldSocket { Self.unlinkIfSame(oldSocket.path, oldSocket.identity) }
        if let oldToken { Self.unlinkIfSame(oldToken.path, oldToken.identity) }
        // Freed last, so a helper that takes it next finds this one's socket and token gone.
        if lockFd >= 0 {
            close(lockFd)
            lockFd = -1
        }
        let capturedEngine = engine
        Task {
            await capturedEngine.setOnStatusChange(nil)
            await capturedEngine.shutdown()
        }
    }

    // MARK: Socket & Token Setup

    /// Creates `directory` private (0700) when it is not there. One that is there is left as it is: it may be any folder
    /// `POLY_CUA_SOCK` names, `$HOME` among them, and the socket and token are 0600 themselves.
    private static func ensurePrivateDirectory(_ directory: String) throws {
        guard !FileManager.default.fileExists(atPath: directory) else { return }
        try FileManager.default.createDirectory(
            atPath: directory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    }

    private static func generateBearerToken() throws -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        guard status == errSecSuccess else {
            throw CuaError.actionFailed("Failed to generate random CUA bearer token (\(status)).")
        }
        return bytes.map { String(format: "%02x", $0) }.joined()
    }

    private static func writePrivateToken(_ token: String, to path: String) throws -> FileIdentity {
        let dir = URL(filePath: path).deletingLastPathComponent().path(percentEncoded: false)
        try ensurePrivateDirectory(dir)
        let tmp = "\(path).tmp.\(ProcessInfo.processInfo.processIdentifier).\(UUID().uuidString)"
        let fd = open(tmp, O_WRONLY | O_CREAT | O_EXCL, S_IRUSR | S_IWUSR)
        guard fd >= 0 else {
            throw CuaError.actionFailed("Could not create private CUA token file: \(String(cString: strerror(errno)))")
        }
        let data = Array((token + "\n").utf8)
        let written = data.withUnsafeBytes { raw -> Int in
            guard let base = raw.baseAddress else { return -1 }
            return write(fd, base, raw.count)
        }
        _ = fchmod(fd, 0o600)
        // The file's identity, which the rename below keeps, so that `stop` removes this token and no later one.
        var st = stat()
        let statted = fstat(fd, &st) == 0
        close(fd)
        guard written == data.count, statted else {
            unlink(tmp)
            throw CuaError.actionFailed("Failed to write CUA bearer token.")
        }
        guard rename(tmp, path) == 0 else {
            let err = errno
            unlink(tmp)
            throw CuaError.actionFailed("Could not place CUA token file: \(String(cString: strerror(err)))")
        }
        return FileIdentity(device: st.st_dev, inode: st.st_ino)
    }

    private static func bindUnixSocket(at path: String) throws -> (fd: Int32, identity: FileIdentity) {
        let address = try socketAddress(path)
        if let existingMode = CuaSocketPathSafety.existingPathMode(path) {
            guard CuaSocketPathSafety.isSocketMode(existingMode) else {
                throw CuaError.invalidArgument("Refusing to replace non-socket file at \(path).")
            }
            // Only a socket that no one listens on, left by a host that ended without removing it, is replaced.
            guard !someoneListens(at: address) else {
                throw CuaError.actionFailed("Another Poly's CUA host is listening at \(path); it is left in place.")
            }
            unlink(path)
        }

        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else {
            throw CuaError.actionFailed("Could not create Unix socket: \(String(cString: strerror(errno)))")
        }
        _ = fcntl(fd, F_SETFL, O_NONBLOCK)
        _ = fcntl(fd, F_SETNOSIGPIPE, 1)

        let bindResult = withSocketAddress(address) { bind(fd, $0, $1) }
        guard bindResult == 0 else {
            let err = errno
            close(fd)
            if CuaSocketPathSafety.shouldRejectExistingPathAfterBindFailure(
                bindErrno: err, existingMode: CuaSocketPathSafety.existingPathMode(path))
            {
                throw CuaError.invalidArgument("Refusing to replace non-socket file at \(path).")
            }
            throw CuaError.actionFailed("Failed to bind CUA Unix socket: \(String(cString: strerror(err)))")
        }

        guard chmod(path, 0o600) == 0, let identity = identity(path) else {
            let err = errno
            close(fd)
            unlink(path)
            throw CuaError.actionFailed("Failed to chmod 0600 on CUA Unix socket: \(String(cString: strerror(err)))")
        }
        guard listen(fd, 16) == 0 else {
            let err = errno
            close(fd)
            unlink(path)
            throw CuaError.actionFailed("Failed to listen on CUA Unix socket: \(String(cString: strerror(err)))")
        }
        return (fd, identity)
    }

    private static func socketAddress(_ path: String) throws -> sockaddr_un {
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let maxPathLength = MemoryLayout.size(ofValue: addr.sun_path)
        guard path.utf8.count < maxPathLength else {
            throw CuaError.invalidArgument("CUA Unix socket path exceeds \(maxPathLength - 1) bytes.")
        }
        _ = withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
            path.withCString { src in
                strncpy(UnsafeMutableRawPointer(ptr).assumingMemoryBound(to: CChar.self), src, maxPathLength)
            }
        }
        return addr
    }

    private static func withSocketAddress(
        _ address: sockaddr_un, _ body: (UnsafePointer<sockaddr>, socklen_t) -> Int32
    ) -> Int32 {
        var addr = address
        return withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                body($0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
    }

    /// Whether a process listens on the socket: a connection is taken, or refused for any reason but that no one
    /// listens (`ECONNREFUSED`), which is what a socket left by a host that crashed answers.
    private static func someoneListens(at address: sockaddr_un) -> Bool {
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { return true }
        defer { close(fd) }
        _ = fcntl(fd, F_SETNOSIGPIPE, 1)
        if withSocketAddress(address, { connect(fd, $0, $1) }) == 0 { return true }
        return errno != ECONNREFUSED && errno != ENOENT
    }

    /// A file as the kernel knows it: the same path may later hold another host's socket or token.
    private struct FileIdentity: Equatable {
        let device: dev_t
        let inode: ino_t
    }

    private static func identity(_ path: String) -> FileIdentity? {
        var st = stat()
        guard lstat(path, &st) == 0 else { return nil }
        return FileIdentity(device: st.st_dev, inode: st.st_ino)
    }

    private static func unlinkIfSame(_ path: String, _ identity: FileIdentity) {
        if Self.identity(path) == identity { unlink(path) }
    }

    // MARK: Client Handling

    /// What every connection is served with.
    private struct ClientContext: Sendable {
        let expectedToken: String
        let engine: CuaEngine
        let enginePid: pid_t
        let subscribers: CuaSubscriberHub
        let onQuit: @Sendable () -> Void
    }

    private nonisolated static func acceptPendingClients(
        listenFd: Int32, context: ClientContext, queue: DispatchQueue
    ) {
        while true {
            let clientFd = accept(listenFd, nil, nil)
            if clientFd < 0 { break }
            queue.async {
                serveClient(fd: clientFd, context: context)
            }
        }
    }

    private nonisolated static func serveClient(fd: Int32, context: ClientContext) {
        let peer = peerProcess(fd)
        let caller = peer.map(ancestry) ?? []
        var transferredToHub = false
        defer {
            if !transferredToHub { close(fd) }
        }
        _ = fcntl(fd, F_SETNOSIGPIPE, 1)
        // Clear non-blocking inherited flag if any and install bounded read/write timeouts.
        let currentFlags = fcntl(fd, F_GETFL, 0)
        if currentFlags >= 0 { _ = fcntl(fd, F_SETFL, currentFlags & ~O_NONBLOCK) }
        var timeout = timeval(tv_sec: 40, tv_usec: 0)
        _ = setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        _ = setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))

        var buffer = Data()
        var chunk = [UInt8](repeating: 0, count: 8192)
        while true {
            let count = read(fd, &chunk, chunk.count)
            if count <= 0 { break }
            buffer.append(chunk, count: count)
            if buffer.count > maxLineBytes {
                writeResponse(
                    fd: fd,
                    payload: ["id": NSNull(), "error": ["code": -32600, "message": "Request exceeds 2 MB limit."]])
                break
            }
            while let newlineIndex = buffer.firstIndex(of: 0x0A) {
                let lineData = buffer.subdata(in: buffer.startIndex..<newlineIndex)
                buffer.removeSubrange(buffer.startIndex...newlineIndex)
                if lineData.isEmpty { continue }
                switch handleRequestLine(lineData, context: context, peer: peer, caller: caller) {
                case .reply(let payload, let shouldClose):
                    writeResponse(fd: fd, payload: payload)
                    if shouldClose { return }
                case .quit(let payload):
                    // Answered first, so the engine knows it was heard; the helper then ends, its socket and token with it.
                    writeResponse(fd: fd, payload: payload)
                    context.onQuit()
                    return
                case .subscribe(let initialStatus):
                    transferredToHub = true
                    context.subscribers.add(
                        fd: fd, initialPayload: ["event": "cua", "status": initialStatus.dictionary])
                    return
                }
            }
        }
    }

    private enum RequestOutcome {
        case reply([String: Any], Bool)
        case quit([String: Any])
        case subscribe(CuaStatusSnapshot)
    }

    /// The process at the other end of an accepted connection, as the kernel recorded it when that process connected.
    private nonisolated static func peerProcess(_ fd: Int32) -> pid_t? {
        var pid: pid_t = 0
        var size = socklen_t(MemoryLayout<pid_t>.size)
        return getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &pid, &size) == 0 ? pid : nil
    }

    /// The process and each of its parents up to `launchd`, as the kernel holds them while it is connected: the agent's
    /// bridge, its CLI, and the engine's worker for the chat, so that the engine can say which chat's agent is acting
    /// (`src/services/cua-stream.ts`). The bridge may be a short-lived `--cli` call, so this is read at once, not later.
    private nonisolated static func ancestry(_ pid: pid_t) -> [Int] {
        var chain: [Int] = []
        var current = pid
        while current > 1, chain.count < 32 {
            chain.append(Int(current))
            var info = kinfo_proc()
            var size = MemoryLayout<kinfo_proc>.stride
            var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, current]
            guard sysctl(&mib, u_int(mib.count), &info, &size, nil, 0) == 0, size > 0 else { break }
            current = info.kp_eproc.e_ppid
        }
        return chain
    }

    private nonisolated static func handleRequestLine(
        _ data: Data, context: ClientContext, peer: pid_t?, caller: [Int]
    ) -> RequestOutcome {
        let engine = context.engine
        guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            return .reply(["id": NSNull(), "error": ["code": -32700, "message": "Invalid JSON request."]], true)
        }
        let idValue: Any = json["id"] ?? NSNull()
        guard let providedToken = json["token"] as? String, constantTimeEquals(providedToken, context.expectedToken)
        else {
            return .reply(
                [
                    "id": idValue,
                    "error": ["code": -32001, "message": "Unauthorized: invalid or missing CUA bearer token."],
                ], true
            )
        }
        guard let method = json["method"] as? String, !method.isEmpty else {
            return .reply(["id": idValue, "error": ["code": -32600, "message": "Missing method name."]], false)
        }
        // Stopping computer use is open to every peer, as Kill is (`CuaEngine.control`): the engine sends it when the person
        // turns computer use off.
        if method == "quit" {
            return .quit(["id": idValue, "result": ["ok": true]])
        }
        // Which engine this helper answers to, so that one engine never takes another's helper for its own.
        if method == "hello" {
            return .reply(["id": idValue, "result": ["engine": Int(context.enginePid)]], false)
        }
        if method == "subscribe" {
            final class StatusBox: @unchecked Sendable {
                var value: CuaStatusSnapshot?
            }
            let box = StatusBox()
            let semaphore = DispatchSemaphore(value: 0)
            Task {
                box.value = await engine.statusSnapshot()
                semaphore.signal()
            }
            let waitResult = semaphore.wait(timeout: .now() + .seconds(5))
            if waitResult == .timedOut {
                return .reply(["id": idValue, "error": ["code": -32000, "message": "CUA subscribe timed out."]], true)
            }
            if let snapshot = box.value {
                return .subscribe(snapshot)
            }
            return .reply(
                ["id": idValue, "error": ["code": -32603, "message": "No response from CUA engine."]], true)
        }
        let params = (json["params"] as? [String: Any]) ?? [:]
        // `resume` undoes the person's pause, takeover or stop, so it is honoured only from the engine that started this
        // helper, which only Poly's page reaches: any process of the user can read the token, the agents the engine runs
        // among them, and each of those is another peer. The helper ends with that engine, so no later process can
        // hold its number while the helper runs.
        let fromApp = peer != nil && peer == context.enginePid
        // Bridge synchronously from this client worker thread into the `CuaEngine` actor.
        final class ReplyBox: @unchecked Sendable {
            var value: Result<CuaPayload, Error>?
        }
        let box = ReplyBox()
        let semaphore = DispatchSemaphore(value: 0)
        let payload = CuaPayload(value: params)
        let task = Task {
            // Held while a request runs, so App Nap never slows a windowless helper between an agent's keystrokes.
            let activity = ProcessInfo.processInfo.beginActivity(
                options: .userInitiated, reason: "PolyCUA is acting for an agent")
            defer { ProcessInfo.processInfo.endActivity(activity) }
            do {
                box.value = .success(
                    try await engine.call(method: method, params: payload, fromApp: fromApp, caller: caller))
            } catch {
                box.value = .failure(error)
            }
            semaphore.signal()
        }
        let timeoutSeconds = method == "act" ? 40 : 20
        let waitResult = semaphore.wait(timeout: .now() + .seconds(timeoutSeconds))
        if waitResult == .timedOut {
            // The caller is told it timed out, so the request does not go on acting unseen: input stops at its next
            // character or gesture (`CuaEngine.ensureRunning`).
            task.cancel()
            return .reply(["id": idValue, "error": ["code": -32000, "message": "CUA request timed out."]], false)
        }
        switch box.value {
        case .success(let result):
            return .reply(["id": idValue, "result": result.value], false)
        case .failure(let error):
            return .reply(["id": idValue, "error": ["code": -32000, "message": error.localizedDescription]], false)
        case nil:
            return .reply(
                ["id": idValue, "error": ["code": -32603, "message": "No response from CUA engine."]], false)
        }
    }

    private nonisolated static func writeResponse(fd: Int32, payload: [String: Any]) {
        guard var data = try? JSONSerialization.data(withJSONObject: payload) else { return }
        data.append(0x0A)
        data.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return }
            var offset = 0
            while offset < raw.count {
                let written = write(fd, base.advanced(by: offset), raw.count - offset)
                if written <= 0 { break }
                offset += written
            }
        }
    }

    private nonisolated static func constantTimeEquals(_ lhs: String, _ rhs: String) -> Bool {
        let a = Array(lhs.utf8)
        let b = Array(rhs.utf8)
        guard a.count == b.count else { return false }
        var diff: UInt8 = 0
        for idx in a.indices { diff |= a[idx] ^ b[idx] }
        return diff == 0
    }
}
