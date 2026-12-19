// `PolyCUA --chats-mcp`: Message other chats' MCP server on stdio, served by the helper's own binary as `--mcp` serves
// computer use's, in place of the Node server it ports (`src/final-machines/chats-mcp.ts`): a CLI runs one for each of its
// sessions from its user-level MCP settings, its terminal sessions too, so it must be light. Its tools, its replies and
// every word of them are the Node server's, byte for byte; change both together. It holds no permission, starts
// nothing and opens no port: each tool call is one request file in the mailbox of Poly's data folder, written whole (a
// `.part` renamed), and one answer file read back from beside it (`src/services/mailbox-service.ts`). Which mailbox, and
// which chat it speaks for, it knows from the environment the engine gives a chat's process (`POLY_MAILBOX`;
// `POLY_CHAT`, `<chat>.<token>`); started without them it offers no tool. Its strings are kept as JavaScript keeps
// them, UTF-16 code units, and its JSON read and written as `JSON.parse` and `JSON.stringify` do, so that what it
// counts, trims and sends is what the Node server counts, trims and sends.
import Darwin
import Foundation

enum ChatsMcp {
    /// A JavaScript string: its UTF-16 code units, a lone surrogate kept.
    typealias Units = [UInt16]

    /// The longest message, in UTF-16 code units (`MAILBOX_TEXT_LIMIT`).
    private static let textLimit = 65_536
    /// How long a tool waits for the engine's answer (`ANSWER_MS`).
    private static let answerNanoseconds: UInt64 = 60_000_000_000

    private static let toolsJSON = #"""
        [
          {"name": "list_chats",
           "description": "Lists the chats open in Poly across this machine and connected remote machines: each chat's id, title, agent, project, machine (when on another machine), whether it is working now, and the chat a side chat belongs to. The chat you are in is marked \"you\".",
           "inputSchema": {"type": "object", "properties": {}, "additionalProperties": false},
           "annotations": {"readOnlyHint": true, "openWorldHint": false}},
          {"name": "read_chat",
           "description": "Reads the last messages of a Poly chat on this machine or a connected remote machine, as its person and its agent wrote them.",
           "inputSchema": {"type": "object", "properties": {
             "chat": {"type": "string", "description": "The chat's id, from list_chats."},
             "limit": {"type": "number", "description": "How many of its last messages, 1 to 50 (40 if left out)."}},
             "required": ["chat"], "additionalProperties": false},
           "annotations": {"readOnlyHint": true, "openWorldHint": false}},
          {"name": "send_to_chat",
           "description": "Sends a message to another Poly chat on this machine or a connected remote machine. Its agent gets it as a message from this chat: at once if it is idle, else when its current turn ends, or when its person sends it. Its person sees it in that chat. To answer a message from another chat, send to the chat id its first line names.",
           "inputSchema": {"type": "object", "properties": {
             "chat": {"type": "string", "description": "The chat's id, from list_chats or from the message being answered."},
             "text": {"type": "string", "description": "The message."}},
             "required": ["chat", "text"], "additionalProperties": false},
           "annotations": {"readOnlyHint": false, "destructiveHint": false, "openWorldHint": false}},
          {"name": "move_chat",
           "description": "Moves this chat to another folder of its project on this machine, such as another worktree of its repository (make one first with git worktree add if you need a new one). The move is made when your current turn ends: your next turn goes on in that folder with this conversation, and the chat's files, changes and terminals follow it.",
           "inputSchema": {"type": "object", "properties": {
             "folder": {"type": "string", "description": "The folder's absolute path on this machine: a worktree or checkout of this chat's project, or one of its folders."}},
             "required": ["folder"], "additionalProperties": false},
           "annotations": {"readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false}},
          {"name": "start_chat",
           "description": "Starts a new worker chat in Poly under this chat's project and sends it an initial task. It runs with the CLI's own normal permissions (never auto-approved). By default (notify: true), this chat is notified when the worker finishes its turn or waits on the user.",
           "inputSchema": {"type": "object", "properties": {
             "text": {"type": "string", "description": "The initial task or prompt for the new chat."},
             "agent": {"type": "string", "description": "Optional agent id to run (for example claude, codex, antigravity, opencode). Defaults to this chat's agent."},
             "title": {"type": "string", "description": "Optional short title for the new chat."},
             "folder": {"type": "string", "description": "Optional absolute path of a folder or worktree in this chat's project, if different from this chat's folder."},
             "notify": {"type": "boolean", "description": "Whether to notify this chat when the worker finishes its turn or waits on the user (default true)."}},
             "required": ["text"], "additionalProperties": false},
           "annotations": {"readOnlyHint": false, "destructiveHint": false, "openWorldHint": false}}
        ]
        """#

    /// The tools as the Node server sends them: the list above without the spaces and line breaks between its tokens.
    private static let tools: [UInt8] = {
        var out: [UInt8] = []
        var inString = false
        var escaped = false
        for byte in toolsJSON.utf8 {
            if inString {
                if escaped {
                    escaped = false
                } else if byte == 0x5C {
                    escaped = true
                } else if byte == 0x22 {
                    inString = false
                }
                out.append(byte)
            } else if byte == 0x22 {
                inString = true
                out.append(byte)
            } else if byte != 0x20 && byte != 0x0A && byte != 0x0D && byte != 0x09 {
                out.append(byte)
            }
        }
        return out
    }()

    private static let output = NSLock()

    // MARK: Lines in, answers out

    /// Answers JSON-RPC lines on stdin until it closes, as the Node server's `readline` gives them (a line ends at a
    /// line feed, a carriage return, or both together); a tool call on its own thread, as Node answered each as it came;
    /// then waits for the calls still out, as Node's process stayed for its timers.
    static func run() -> Never {
        // A write to a client that has gone fails and is dropped, as Node's did, rather than ending the process mid-call.
        signal(SIGPIPE, SIG_IGN)
        let pending = DispatchGroup()
        var line: [UInt8] = []
        var afterReturn = false
        var chunk = [UInt8](repeating: 0, count: 65_536)
        while true {
            let count = chunk.withUnsafeMutableBytes { read(STDIN_FILENO, $0.baseAddress, $0.count) }
            if count < 0 && errno == EINTR { continue }
            if count <= 0 { break }
            for byte in chunk[0..<count] {
                if byte == 0x0A {
                    if afterReturn {
                        afterReturn = false
                        continue
                    }
                    take(line, pending)
                    line.removeAll(keepingCapacity: true)
                } else if byte == 0x0D {
                    afterReturn = true
                    take(line, pending)
                    line.removeAll(keepingCapacity: true)
                } else {
                    afterReturn = false
                    line.append(byte)
                }
            }
        }
        if !line.isEmpty { take(line, pending) }
        pending.wait()
        exit(0)
    }

    private static func take(_ bytes: [UInt8], _ pending: DispatchGroup) {
        let units = Units(String(decoding: bytes, as: UTF8.self).utf16)
        if trim(units).isEmpty { return }
        guard let parsed = JSON.parse(units) else {
            write(id: .null, error: -32_700, Units("Parse error".utf16))
            return
        }
        // Anything but an object has no `id` or `method`, and gets no answer.
        guard case .object(let message) = parsed else { return }
        guard let id = message["id"], let method = message["method"], method.truthy else { return }
        let params: JSONObject
        if case .object(let given) = message["params"] { params = given } else { params = JSONObject() }
        switch method.stringValue.map(String.init(units:)) {
        case "initialize":
            var asked = Units("2024-11-05".utf16)
            if case .string(let given) = params["protocolVersion"], !given.isEmpty { asked = given }
            // The helper's bundle version, which `scripts/version.mjs` sets to package.json's (`POLY_VERSION`, the Node
            // server's) and the release refuses otherwise. Run outside its bundle it has none, and says so.
            let version =
                Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "unknown"
            write(
                id: id,
                result: .fields([
                    ("protocolVersion", .string(asked)),
                    ("capabilities", .fields([("tools", .fields([]))])),
                    ("serverInfo", .fields([("name", .text("poly-chats")), ("version", .text(version))])),
                ]))
        case "ping":
            write(id: id, result: .fields([]))
        case "tools/list":
            // No chat to speak for, no tool: nothing that would only fail, and nothing a model is given each turn for it.
            var result = Array(#"{"tools":"#.utf8)
            result += identity() != nil ? tools : Array("[]".utf8)
            result.append(0x7D)
            write(id: id, resultBytes: result)
        case "tools/call":
            var name = Units()
            if case .string(let given) = params["name"] { name = given }
            var arguments = JSONObject()
            if case .object(let given) = params["arguments"] { arguments = given }
            let call = Call(id: id, name: name, arguments: arguments)
            DispatchQueue.global(qos: .userInitiated).async(group: pending) {
                write(id: call.id, result: answer(call.name, call.arguments))
            }
        default:
            write(id: id, error: -32_601, Units("Method not found: ".utf16) + method.jsString)
        }
    }

    private struct Call: Sendable {
        let id: JSON
        let name: Units
        let arguments: JSONObject
    }

    private static func write(id: JSON, result: JSON) {
        var bytes: [UInt8] = []
        result.encode(into: &bytes)
        write(id: id, resultBytes: bytes)
    }

    private static func write(id: JSON, resultBytes: [UInt8]) {
        var line = Array(#"{"jsonrpc":"2.0","id":"#.utf8)
        id.encode(into: &line)
        line += Array(#","result":"#.utf8)
        line += resultBytes
        line += [0x7D, 0x0A]
        send(line)
    }

    private static func write(id: JSON, error code: Int, _ message: Units) {
        var line = Array(#"{"jsonrpc":"2.0","id":"#.utf8)
        id.encode(into: &line)
        line += Array(#","error":"#.utf8)
        JSON.fields([("code", .number(Double(code))), ("message", .string(message))]).encode(into: &line)
        line += [0x7D, 0x0A]
        send(line)
    }

    private static func send(_ line: [UInt8]) {
        output.withLock {
            var offset = 0
            while offset < line.count {
                let written = line.withUnsafeBytes { bytes in
                    Darwin.write(STDOUT_FILENO, bytes.baseAddress.map { $0 + offset }, line.count - offset)
                }
                if written < 0 && errno == EINTR { continue }
                if written <= 0 { return }
                offset += written
            }
        }
    }

    // MARK: The tools

    private static func reply(_ words: Units, isError: Bool = false) -> JSON {
        let content: JSON = .array([.fields([("type", .text("text")), ("text", .string(words))])])
        return .fields(isError ? [("isError", .bool(true)), ("content", content)] : [("content", content)])
    }

    private static func reply(_ words: String, isError: Bool = false) -> JSON {
        reply(Units(words.utf16), isError: isError)
    }

    private static func asked(_ request: [(String, JSON)]) -> JSON {
        let answer = ask(request)
        return reply(answer.text, isError: !answer.ok)
    }

    /// `1,234`, as `toLocaleString('en-US')` writes a count.
    private static func grouped(_ count: Int) -> String {
        let digits = Array(String(count))
        var out = ""
        for (index, digit) in digits.enumerated() {
            if index > 0 && (digits.count - index) % 3 == 0 { out.append(",") }
            out.append(digit)
        }
        return out
    }

    private static func answer(_ name: Units, _ arguments: JSONObject) -> JSON {
        switch String(units: name) {
        case "list_chats":
            return asked([("op", .text("list"))])
        case "move_chat":
            var folder = Units()
            if case .string(let given) = arguments["folder"] { folder = trim(given) }
            if folder.isEmpty { return reply("Name the folder by its absolute path.", isError: true) }
            return asked([("op", .text("move")), ("folder", .string(folder))])
        case "start_chat":
            var words = Units()
            if case .string(let given) = arguments["text"] { words = given }
            if trim(words).isEmpty { return reply("Write the task for the new chat.", isError: true) }
            if words.count > textLimit {
                return reply(
                    "The task is \(grouped(words.count)) characters, over the \(grouped(textLimit)) a message may hold. "
                        + "Shorten it, or put the bulk in a file the new chat can read and send its path.",
                    isError: true)
            }
            func given(_ key: String) -> JSON? { arguments[key] }
            if let agent = given("agent"), agent.stringValue == nil {
                return reply("Name the agent by its id.", isError: true)
            }
            if let title = given("title"), title.stringValue == nil {
                return reply("Give the title as text.", isError: true)
            }
            if let folder = given("folder"), folder.stringValue == nil {
                return reply("Name the folder by its absolute path.", isError: true)
            }
            if let notify = given("notify"), notify.boolValue == nil {
                return reply("notify must be true or false.", isError: true)
            }
            var request: [(String, JSON)] = [("op", .text("start")), ("text", .string(words))]
            for key in ["agent", "title", "folder"] {
                if let value = given(key)?.stringValue.map(trim), !value.isEmpty {
                    request.append((key, .string(value)))
                }
            }
            request.append(("notify", .bool(given("notify")?.boolValue ?? true)))
            return asked(request)
        default:
            break
        }
        var chat = Units()
        if case .string(let given) = arguments["chat"] { chat = trim(given) }
        if chat.isEmpty { return reply("Name the chat by its id, from list_chats.", isError: true) }
        switch String(units: name) {
        case "read_chat":
            var request: [(String, JSON)] = [("op", .text("read")), ("target", .string(chat))]
            if case .number(let limit) = arguments["limit"], limit.isFinite {
                request.append(("limit", .number(limit.rounded(.down))))
            }
            return asked(request)
        case "send_to_chat":
            var words = Units()
            if case .string(let given) = arguments["text"] { words = given }
            if trim(words).isEmpty { return reply("Write the message.", isError: true) }
            if words.count > textLimit {
                return reply(
                    "The message is \(grouped(words.count)) characters, over the \(grouped(textLimit)) a message may hold. "
                        + "Shorten it, or put the bulk in a file the other chat can read and send its path.",
                    isError: true)
            }
            return asked([("op", .text("send")), ("target", .string(chat)), ("text", .string(words))])
        default:
            return reply(Units("Unknown tool: ".utf16) + name, isError: true)
        }
    }

    // MARK: The mailbox

    /// The chat this process speaks for and its mailbox (`chatsIdentity`): `POLY_CHAT` a chat id of 36 of `0-9a-f-`, a
    /// dot and a token of 32 to 128 of `A-Za-z0-9_-`; `POLY_MAILBOX` an absolute path. Nil where either is not so.
    private static func identity() -> (chat: Units, token: Units, mailbox: String)? {
        guard let mailbox = getenv("POLY_MAILBOX").map({ String(cString: $0) }), mailbox.hasPrefix("/") else {
            return nil
        }
        let given = getenv("POLY_CHAT").map { Units(String(cString: $0).utf16) } ?? []
        func among(_ unit: UInt16, _ ranges: [ClosedRange<UInt16>], or extra: [UInt16]) -> Bool {
            extra.contains(unit) || ranges.contains { $0.contains(unit) }
        }
        let tokenCount = given.count - 37
        guard tokenCount >= 32, tokenCount <= 128, given[36] == 0x2E else { return nil }
        let chat = Array(given[0..<36])
        let token = Array(given[37...])
        guard chat.allSatisfy({ among($0, [0x30...0x39, 0x61...0x66], or: [0x2D]) }),
            token.allSatisfy({ among($0, [0x30...0x39, 0x41...0x5A, 0x61...0x7A], or: [0x2D, 0x5F]) })
        else { return nil }
        return (chat, token, mailbox)
    }

    /// `path.join`: the parts joined by `/` and the whole made normal, `.` and `..` resolved by name alone.
    private static func joined(_ parts: String...) -> String {
        var kept: [Substring] = []
        for part in parts.joined(separator: "/").split(separator: "/", omittingEmptySubsequences: true) {
            if part == "." { continue }
            if part == ".." {
                _ = kept.popLast()
            } else {
                kept.append(part)
            }
        }
        return "/" + kept.joined(separator: "/")
    }

    /// A failed file call, worded as Node words it: libuv's code and message, the call, its path and its destination.
    private struct FileFailure: Error {
        let message: String
        init(_ number: Int32, _ call: String, _ path: String? = nil, _ destination: String? = nil) {
            let (code, words) =
                libuvError[number] ?? ("Unknown system error -\(number)", "Unknown system error -\(number)")
            var message = "\(code): \(words), \(call)"
            if let path { message += " '\(path)'" }
            if let destination { message += " -> '\(destination)'" }
            self.message = message
        }
    }

    /// One request to the engine (`ask`): written whole, a temporary name then renamed, answered in `out/` under the same
    /// id within a minute; the request taken back if it was not.
    private static func ask(_ request: [(String, JSON)]) -> (ok: Bool, text: Units) {
        guard let identity = identity() else {
            return (
                false, Units("This session was not started by a Poly chat, so it has no other chats to reach.".utf16)
            )
        }
        let id = UUID().uuidString.lowercased()
        let inbox = joined(identity.mailbox, "in")
        let answer = joined(identity.mailbox, "out", "\(id).json")
        let part = joined(inbox, "\(id).part")
        let entries: [(String, JSON)] = [
            ("v", .number(2)), ("id", .text(id)), ("chat", .string(identity.chat)), ("token", .string(identity.token)),
        ]
        var body: [UInt8] = []
        JSON.fields(entries + request).encode(into: &body)
        do {
            try writeNew(part, body)
            let named = joined(inbox, "\(id).json")
            if rename(part, named) != 0 { throw FileFailure(errno, "rename", part, named) }
        } catch {
            unlink(part)
            let message = (error as? FileFailure)?.message ?? "\(error)"
            return (false, Units("Poly's mailbox could not be written (\(message)). Is Poly running?".utf16))
        }
        let until = DispatchTime.now().uptimeNanoseconds + answerNanoseconds
        while DispatchTime.now().uptimeNanoseconds < until {
            if let raw = readWhole(answer) {
                unlink(answer)
                // `JSON.parse` and the reading of `ok` and `text`: null, which has no fields, cannot be read.
                guard let parsed = JSON.parse(Units(String(decoding: raw, as: UTF8.self).utf16)), parsed != .null else {
                    return (false, Units("Poly's answer could not be read.".utf16))
                }
                guard case .object(let fields) = parsed else { return (false, []) }
                var text = Units()
                if case .string(let given) = fields["text"] { text = given }
                return (fields["ok"] == .bool(true), text)
            }
            usleep(100_000)
        }
        unlink(joined(inbox, "\(id).json"))
        return (false, Units("Poly did not answer within a minute. Is Poly running?".utf16))
    }

    /// Writes a new file of the user's alone (`writeFileSync` with `wx` and mode `0600`).
    private static func writeNew(_ path: String, _ bytes: [UInt8]) throws {
        var fd: Int32
        repeat {
            fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_TRUNC | O_CLOEXEC, 0o600)
        } while fd < 0 && errno == EINTR
        if fd < 0 { throw FileFailure(errno, "open", path) }
        var offset = 0
        while offset < bytes.count {
            let written = bytes.withUnsafeBytes { all in
                Darwin.write(fd, all.baseAddress.map { $0 + offset }, bytes.count - offset)
            }
            if written < 0 && errno == EINTR { continue }
            if written < 0 {
                let failure = FileFailure(errno, "write")
                close(fd)
                throw failure
            }
            offset += written
        }
        if close(fd) != 0 && errno != EINTR { throw FileFailure(errno, "close") }
    }

    /// The whole file, or nil where it cannot be read (not there yet, or not a file).
    private static func readWhole(_ path: String) -> [UInt8]? {
        let fd = open(path, O_RDONLY | O_CLOEXEC)
        if fd < 0 { return nil }
        defer { close(fd) }
        var out: [UInt8] = []
        var chunk = [UInt8](repeating: 0, count: 65_536)
        while true {
            let count = chunk.withUnsafeMutableBytes { read(fd, $0.baseAddress, $0.count) }
            if count < 0 && errno == EINTR { continue }
            if count < 0 { return nil }
            if count == 0 { return out }
            out += chunk[0..<count]
        }
    }

    /// libuv's name and words for each error number macOS gives, as Node puts them in a file call's message.
    private static let libuvError: [Int32: (String, String)] = [
        EPERM: ("EPERM", "operation not permitted"), ENOENT: ("ENOENT", "no such file or directory"),
        ESRCH: ("ESRCH", "no such process"), EINTR: ("EINTR", "interrupted system call"), EIO: ("EIO", "i/o error"),
        ENXIO: ("ENXIO", "no such device or address"), E2BIG: ("E2BIG", "argument list too long"),
        ENOEXEC: ("ENOEXEC", "exec format error"), EBADF: ("EBADF", "bad file descriptor"),
        ENOMEM: ("ENOMEM", "not enough memory"), EACCES: ("EACCES", "permission denied"),
        EFAULT: ("EFAULT", "bad address in system call argument"), EBUSY: ("EBUSY", "resource busy or locked"),
        EEXIST: ("EEXIST", "file already exists"), EXDEV: ("EXDEV", "cross-device link not permitted"),
        ENODEV: ("ENODEV", "no such device"), ENOTDIR: ("ENOTDIR", "not a directory"),
        EISDIR: ("EISDIR", "illegal operation on a directory"), EINVAL: ("EINVAL", "invalid argument"),
        ENFILE: ("ENFILE", "file table overflow"), EMFILE: ("EMFILE", "too many open files"),
        ENOTTY: ("ENOTTY", "inappropriate ioctl for device"), ETXTBSY: ("ETXTBSY", "text file is busy"),
        EFBIG: ("EFBIG", "file too large"), ENOSPC: ("ENOSPC", "no space left on device"),
        ESPIPE: ("ESPIPE", "invalid seek"), EROFS: ("EROFS", "read-only file system"),
        EMLINK: ("EMLINK", "too many links"),
        EPIPE: ("EPIPE", "broken pipe"), ERANGE: ("ERANGE", "result too large"),
        EAGAIN: ("EAGAIN", "resource temporarily unavailable"),
        EALREADY: ("EALREADY", "connection already in progress"),
        ENOTSOCK: ("ENOTSOCK", "socket operation on non-socket"),
        EDESTADDRREQ: ("EDESTADDRREQ", "destination address required"), EMSGSIZE: ("EMSGSIZE", "message too long"),
        EPROTOTYPE: ("EPROTOTYPE", "protocol wrong type for socket"),
        ENOPROTOOPT: ("ENOPROTOOPT", "protocol not available"),
        EPROTONOSUPPORT: ("EPROTONOSUPPORT", "protocol not supported"),
        ENOTSUP: ("ENOTSUP", "operation not supported on socket"),
        EAFNOSUPPORT: ("EAFNOSUPPORT", "address family not supported"),
        EADDRINUSE: ("EADDRINUSE", "address already in use"), EADDRNOTAVAIL: ("EADDRNOTAVAIL", "address not available"),
        ENETDOWN: ("ENETDOWN", "network is down"), ENETUNREACH: ("ENETUNREACH", "network is unreachable"),
        ECONNABORTED: ("ECONNABORTED", "software caused connection abort"),
        ECONNRESET: ("ECONNRESET", "connection reset by peer"), ENOBUFS: ("ENOBUFS", "no buffer space available"),
        EISCONN: ("EISCONN", "socket is already connected"), ENOTCONN: ("ENOTCONN", "socket is not connected"),
        ETIMEDOUT: ("ETIMEDOUT", "connection timed out"), ECONNREFUSED: ("ECONNREFUSED", "connection refused"),
        ELOOP: ("ELOOP", "too many symbolic links encountered"), ENAMETOOLONG: ("ENAMETOOLONG", "name too long"),
        EHOSTUNREACH: ("EHOSTUNREACH", "host is unreachable"), ENOTEMPTY: ("ENOTEMPTY", "directory not empty"),
        ENOSYS: ("ENOSYS", "function not implemented"),
        EOVERFLOW: ("EOVERFLOW", "value too large for defined data type"),
        ECANCELED: ("ECANCELED", "operation canceled"),
        EILSEQ: ("EILSEQ", "illegal byte sequence"), ENODATA: ("ENODATA", "no data available"),
        EPROTO: ("EPROTO", "protocol error"),
    ]

    /// `String.prototype.trim`: the code units JavaScript takes for white space and line ends, from both ends.
    static func trim(_ units: Units) -> Units {
        func white(_ unit: UInt16) -> Bool {
            switch unit {
            case 0x09...0x0D, 0x20, 0xA0, 0x1680, 0x2000...0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF: true
            default: false
            }
        }
        guard let first = units.firstIndex(where: { !white($0) }), let last = units.lastIndex(where: { !white($0) })
        else { return [] }
        return Array(units[first...last])
    }
}

extension String {
    fileprivate init(units: ChatsMcp.Units) { self.init(decoding: units, as: UTF16.self) }
}

// MARK: JSON as JavaScript reads and writes it

extension ChatsMcp {
    /// An object's members in the order `JSON.parse` keeps them: a repeated name takes the last value in the first place.
    struct JSONObject: Sendable, Equatable {
        private(set) var members: [(name: ChatsMcp.Units, value: JSON)] = []
        private var places: [ChatsMcp.Units: Int] = [:]

        init() {}

        mutating func set(_ name: ChatsMcp.Units, _ value: JSON) {
            if let place = places[name] {
                members[place].value = value
            } else {
                places[name] = members.count
                members.append((name, value))
            }
        }

        subscript(name: String) -> JSON? { places[ChatsMcp.Units(name.utf16)].map { members[$0].value } }

        static func == (left: JSONObject, right: JSONObject) -> Bool {
            left.members.count == right.members.count
                && zip(left.members, right.members).allSatisfy { $0.name == $1.name && $0.value == $1.value }
        }
    }

    enum JSON: Sendable, Equatable {
        case null
        case bool(Bool)
        case number(Double)
        case string(ChatsMcp.Units)
        case array([JSON])
        case object(JSONObject)

        static func text(_ words: String) -> JSON { .string(ChatsMcp.Units(words.utf16)) }

        static func fields(_ members: [(String, JSON)]) -> JSON {
            var object = JSONObject()
            for (name, value) in members { object.set(ChatsMcp.Units(name.utf16), value) }
            return .object(object)
        }

        var stringValue: ChatsMcp.Units? {
            if case .string(let units) = self { return units }
            return nil
        }

        var boolValue: Bool? {
            if case .bool(let value) = self { return value }
            return nil
        }

        /// Whether JavaScript takes it for true (`!value` false).
        var truthy: Bool {
            switch self {
            case .null: false
            case .bool(let value): value
            case .number(let value): value != 0 && !value.isNaN
            case .string(let units): !units.isEmpty
            case .array, .object: true
            }
        }

        /// The value as a template literal writes it (`${value}`).
        var jsString: ChatsMcp.Units {
            switch self {
            case .null: ChatsMcp.Units("null".utf16)
            case .bool(let value): ChatsMcp.Units((value ? "true" : "false").utf16)
            case .number(let value): ChatsMcp.Units(JSON.numberText(value).utf16)
            case .string(let units): units
            case .array(let items):
                Array(
                    items.map { item -> ChatsMcp.Units in item == .null ? [] : item.jsString }.joined(separator: [0x2C])
                )
            case .object: ChatsMcp.Units("[object Object]".utf16)
            }
        }

        /// `Number.prototype.toString`: the shortest digits that read back as the same number, placed as JavaScript places them.
        static func numberText(_ value: Double) -> String {
            if value.isNaN { return "NaN" }
            if value.isInfinite { return value < 0 ? "-Infinity" : "Infinity" }
            if value == 0 { return "0" }
            let sign = value < 0 ? "-" : ""
            // Swift's description holds the same shortest digits; only their placing differs.
            let described = "\(Swift.abs(value))"
            let parts = described.split(separator: "e")
            let mantissa = parts[0]
            var exponent = parts.count > 1 ? Int(parts[1]) ?? 0 : 0
            let point = mantissa.firstIndex(of: ".").map { mantissa.distance(from: mantissa.startIndex, to: $0) }
            var digits = Array(mantissa.filter { $0 != "." })
            exponent += point ?? digits.count
            while digits.first == "0" {
                digits.removeFirst()
                exponent -= 1
            }
            while digits.last == "0" { digits.removeLast() }
            let k = digits.count
            let n = exponent
            let all = String(digits)
            if k <= n && n <= 21 { return sign + all + String(repeating: "0", count: n - k) }
            if 0 < n && n <= 21 { return sign + String(digits[0..<n]) + "." + String(digits[n...]) }
            if -6 < n && n <= 0 { return sign + "0." + String(repeating: "0", count: -n) + all }
            let power = n - 1
            let tail = k == 1 ? "" : "." + String(digits[1...])
            return sign + String(digits[0]) + tail + "e" + (power < 0 ? "-" : "+") + String(Swift.abs(power))
        }

        // MARK: Writing

        /// `JSON.stringify`: no spaces, `\uXXXX` in lowercase for the control characters and a lone surrogate, UTF-8 else.
        func encode(into out: inout [UInt8]) {
            switch self {
            case .null: out += Array("null".utf8)
            case .bool(let value): out += Array((value ? "true" : "false").utf8)
            case .number(let value): out += Array((value.isFinite ? JSON.numberText(value) : "null").utf8)
            case .string(let units): JSON.encode(units, into: &out)
            case .array(let items):
                out.append(0x5B)
                for (index, item) in items.enumerated() {
                    if index > 0 { out.append(0x2C) }
                    item.encode(into: &out)
                }
                out.append(0x5D)
            case .object(let object):
                out.append(0x7B)
                for (index, member) in object.members.enumerated() {
                    if index > 0 { out.append(0x2C) }
                    JSON.encode(member.name, into: &out)
                    out.append(0x3A)
                    member.value.encode(into: &out)
                }
                out.append(0x7D)
            }
        }

        private static let hex = Array("0123456789abcdef".utf8)

        private static func encode(_ units: ChatsMcp.Units, into out: inout [UInt8]) {
            func escape(_ unit: UInt16) {
                out += [
                    0x5C, 0x75, hex[Int(unit >> 12)], hex[Int(unit >> 8 & 0xF)], hex[Int(unit >> 4 & 0xF)],
                    hex[Int(unit & 0xF)],
                ]
            }
            out.append(0x22)
            var index = 0
            while index < units.count {
                let unit = units[index]
                index += 1
                switch unit {
                case 0x22: out += [0x5C, 0x22]
                case 0x5C: out += [0x5C, 0x5C]
                case 0x08: out += [0x5C, 0x62]
                case 0x0C: out += [0x5C, 0x66]
                case 0x0A: out += [0x5C, 0x6E]
                case 0x0D: out += [0x5C, 0x72]
                case 0x09: out += [0x5C, 0x74]
                case 0x00..<0x20: escape(unit)
                case 0x20..<0x80: out.append(UInt8(unit))
                case 0x80..<0x800: out += [UInt8(0xC0 | unit >> 6), UInt8(0x80 | unit & 0x3F)]
                case 0xD800..<0xDC00:
                    if index < units.count, (0xDC00..<0xE000).contains(units[index]) {
                        let scalar = 0x10000 + (UInt32(unit - 0xD800) << 10) + UInt32(units[index] - 0xDC00)
                        index += 1
                        out += [
                            UInt8(0xF0 | scalar >> 18), UInt8(0x80 | scalar >> 12 & 0x3F),
                            UInt8(0x80 | scalar >> 6 & 0x3F),
                            UInt8(0x80 | scalar & 0x3F),
                        ]
                    } else {
                        escape(unit)
                    }
                case 0xDC00..<0xE000: escape(unit)
                default: out += [UInt8(0xE0 | unit >> 12), UInt8(0x80 | unit >> 6 & 0x3F), UInt8(0x80 | unit & 0x3F)]
                }
            }
            out.append(0x22)
        }

        // MARK: Reading

        /// `JSON.parse` of a whole text; nil where it would throw.
        static func parse(_ units: ChatsMcp.Units) -> JSON? {
            var reader = Reader(units: units)
            reader.skipSpace()
            guard let value = reader.value(depth: 0) else { return nil }
            reader.skipSpace()
            return reader.at == units.count ? value : nil
        }

        private struct Reader {
            let units: ChatsMcp.Units
            var at = 0

            /// Deeper than any request or answer nests; past it the text is refused rather than the stack spent.
            static let deepest = 1_000

            mutating func skipSpace() {
                while at < units.count, units[at] == 0x20 || units[at] == 0x09 || units[at] == 0x0A || units[at] == 0x0D
                {
                    at += 1
                }
            }

            mutating func literal(_ word: String, _ value: JSON) -> JSON? {
                let expected = ChatsMcp.Units(word.utf16)
                guard at + expected.count <= units.count, Array(units[at..<at + expected.count]) == expected else {
                    return nil
                }
                at += expected.count
                return value
            }

            mutating func value(depth: Int) -> JSON? {
                guard at < units.count, depth < Reader.deepest else { return nil }
                switch units[at] {
                case 0x7B: return object(depth: depth)
                case 0x5B: return array(depth: depth)
                case 0x22: return string().map(JSON.string)
                case 0x74: return literal("true", .bool(true))
                case 0x66: return literal("false", .bool(false))
                case 0x6E: return literal("null", .null)
                default: return number()
                }
            }

            mutating func object(depth: Int) -> JSON? {
                at += 1
                var object = JSONObject()
                skipSpace()
                if at < units.count, units[at] == 0x7D {
                    at += 1
                    return .object(object)
                }
                while true {
                    skipSpace()
                    guard at < units.count, units[at] == 0x22, let name = string() else { return nil }
                    skipSpace()
                    guard at < units.count, units[at] == 0x3A else { return nil }
                    at += 1
                    skipSpace()
                    guard let value = value(depth: depth + 1) else { return nil }
                    object.set(name, value)
                    skipSpace()
                    guard at < units.count else { return nil }
                    if units[at] == 0x2C {
                        at += 1
                    } else if units[at] == 0x7D {
                        at += 1
                        return .object(object)
                    } else {
                        return nil
                    }
                }
            }

            mutating func array(depth: Int) -> JSON? {
                at += 1
                var items: [JSON] = []
                skipSpace()
                if at < units.count, units[at] == 0x5D {
                    at += 1
                    return .array(items)
                }
                while true {
                    skipSpace()
                    guard let item = value(depth: depth + 1) else { return nil }
                    items.append(item)
                    skipSpace()
                    guard at < units.count else { return nil }
                    if units[at] == 0x2C {
                        at += 1
                    } else if units[at] == 0x5D {
                        at += 1
                        return .array(items)
                    } else {
                        return nil
                    }
                }
            }

            mutating func string() -> ChatsMcp.Units? {
                at += 1
                var out = ChatsMcp.Units()
                while at < units.count {
                    let unit = units[at]
                    at += 1
                    if unit == 0x22 { return out }
                    if unit < 0x20 { return nil }
                    if unit != 0x5C {
                        out.append(unit)
                        continue
                    }
                    guard at < units.count else { return nil }
                    let escaped = units[at]
                    at += 1
                    switch escaped {
                    case 0x22, 0x5C, 0x2F: out.append(escaped)
                    case 0x62: out.append(0x08)
                    case 0x66: out.append(0x0C)
                    case 0x6E: out.append(0x0A)
                    case 0x72: out.append(0x0D)
                    case 0x74: out.append(0x09)
                    case 0x75:
                        guard at + 4 <= units.count else { return nil }
                        var code: UInt16 = 0
                        for digit in units[at..<at + 4] {
                            switch digit {
                            case 0x30...0x39: code = code << 4 | (digit - 0x30)
                            case 0x41...0x46: code = code << 4 | (digit - 0x37)
                            case 0x61...0x66: code = code << 4 | (digit - 0x57)
                            default: return nil
                            }
                        }
                        at += 4
                        out.append(code)
                    default: return nil
                    }
                }
                return nil
            }

            /// `-? (0 | [1-9][0-9]*) (. [0-9]+)? ([eE] [+-]? [0-9]+)?`, read to the nearest double (`strtod`).
            mutating func number() -> JSON? {
                let start = at
                func digits() -> Int {
                    let from = at
                    while at < units.count, (0x30...0x39).contains(units[at]) { at += 1 }
                    return at - from
                }
                if at < units.count, units[at] == 0x2D { at += 1 }
                guard at < units.count else { return nil }
                if units[at] == 0x30 {
                    at += 1
                } else if digits() == 0 {
                    return nil
                }
                if at < units.count, units[at] == 0x2E {
                    at += 1
                    guard digits() > 0 else { return nil }
                }
                if at < units.count, units[at] == 0x65 || units[at] == 0x45 {
                    at += 1
                    if at < units.count, units[at] == 0x2B || units[at] == 0x2D { at += 1 }
                    guard digits() > 0 else { return nil }
                }
                let text = String(decoding: units[start..<at], as: UTF16.self)
                return .number(strtod(text, nil))
            }
        }
    }
}
