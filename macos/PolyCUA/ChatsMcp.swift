// `PolyCUA --chats-mcp`: Message other chats' MCP server on stdio, served by the helper's own binary as `--mcp` serves
// computer use's, in place of the Node server it ports (`src/final-machines/chats-mcp.ts`): a CLI runs one for each of its
// sessions from its user-level MCP settings, its terminal sessions too, so it must be light. Its tools, its replies and
// every word of them are the Node server's; change both together. It holds no permission, starts nothing and opens no
// port: each tool call is one request file in the mailbox of Poly's data folder, written whole (a `.part` renamed), and
// one answer file read back from beside it (`src/services/mailbox-service.ts`). Which mailbox, and which chat it speaks
// for, it knows from the environment the engine gives a chat's process (`POLY_MAILBOX`; `POLY_CHAT`, `<chat>.<token>`);
// started without them it offers no tool.
import Darwin
import Foundation

enum ChatsMcp {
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

    private static let output = NSLock()

    // MARK: Lines in, answers out

    /// Answers JSON-RPC lines on stdin until it closes, each tool call on its own thread so slow mailbox answers do not
    /// block other requests, then waits for any in-flight calls before exiting.
    static func run() -> Never {
        // A write to a client that has gone fails and is dropped, rather than ending the process mid-call.
        signal(SIGPIPE, SIG_IGN)
        let tools = (try? JSONSerialization.jsonObject(with: Data(toolsJSON.utf8))) ?? []
        let pending = DispatchGroup()
        while let line = readLine(strippingNewline: true) {
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty { continue }
            guard let parsed = try? JSONSerialization.jsonObject(with: Data(trimmed.utf8), options: [.fragmentsAllowed])
            else {
                write(["id": NSNull(), "error": ["code": -32_700, "message": "Parse error"]])
                continue
            }
            guard let message = parsed as? [String: Any] else {
                write(["id": NSNull(), "error": ["code": -32_600, "message": "Invalid Request"]])
                continue
            }
            handle(message, tools: tools, pending: pending)
        }
        pending.wait()
        exit(0)
    }

    private static func handle(_ message: [String: Any], tools: Any, pending: DispatchGroup) {
        guard let id = message["id"], let method = message["method"] as? String, !method.isEmpty else { return }
        let params = message["params"] as? [String: Any] ?? [:]
        switch method {
        case "initialize":
            let requested = (params["protocolVersion"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "2024-11-05"
            // The helper's bundle version, which `scripts/version.mjs` sets to package.json's (`POLY_VERSION`, the Node
            // server's) and the release refuses otherwise. Run outside its bundle it has none, and says so.
            let version =
                Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "unknown"
            write([
                "id": id,
                "result": [
                    "protocolVersion": requested,
                    "capabilities": ["tools": [String: Any]()],
                    "serverInfo": ["name": "poly-chats", "version": version],
                ],
            ])
        case "ping":
            write(["id": id, "result": [String: Any]()])
        case "tools/list":
            // No chat to speak for, no tool: nothing that would only fail, and nothing a model is given each turn for it.
            write(["id": id, "result": ["tools": identity() != nil ? tools : []]])
        case "tools/call":
            let name = params["name"] as? String ?? ""
            let arguments = params["arguments"] as? [String: Any] ?? [:]
            let call = CuaPayload(value: ["id": id, "arguments": arguments])
            DispatchQueue.global(qos: .userInitiated).async(group: pending) {
                let args = call.value["arguments"] as? [String: Any] ?? [:]
                write(["id": call.value["id"] ?? NSNull(), "result": answer(name, args)])
            }
        default:
            write(["id": id, "error": ["code": -32_601, "message": "Method not found: \(method)"]])
        }
    }

    private static func write(_ payload: [String: Any]) {
        var message = payload
        message["jsonrpc"] = "2.0"
        let safe = sanitizeJSON(message)
        guard JSONSerialization.isValidJSONObject(safe),
            var data = try? JSONSerialization.data(withJSONObject: safe, options: [.withoutEscapingSlashes])
        else {
            return
        }
        data.append(0x0A)
        output.withLock {
            var offset = 0
            while offset < data.count {
                let written = data.withUnsafeBytes { bytes in
                    Darwin.write(STDOUT_FILENO, bytes.baseAddress.map { $0 + offset }, data.count - offset)
                }
                if written < 0 && errno == EINTR { continue }
                if written <= 0 { return }
                offset += written
            }
        }
    }

    // MARK: JSON type helpers

    /// Recursively replaces non-finite JSON numbers (`±inf`, `NaN`) with `NSNull` so `JSONSerialization.data` cannot
    /// throw an uncatchable Objective-C `NSInvalidArgumentException`.
    private static func sanitizeJSON(_ value: Any) -> Any {
        if let dict = value as? [String: Any] {
            return dict.mapValues(sanitizeJSON)
        }
        if let array = value as? [Any] {
            return array.map(sanitizeJSON)
        }
        if let num = value as? NSNumber {
            if CFGetTypeID(num) == CFBooleanGetTypeID() { return num }
            return num.doubleValue.isFinite ? num : NSNull()
        }
        return value
    }

    /// Distinguishes JSON booleans (`CFBoolean`) from numeric `NSNumber` values (`0`/`1`).
    private static func boolValue(_ raw: Any?) -> Bool? {
        guard let num = raw as? NSNumber, CFGetTypeID(num) == CFBooleanGetTypeID() else { return nil }
        return num.boolValue
    }

    /// Distinguishes finite JSON numbers from `CFBoolean` values.
    private static func numberValue(_ raw: Any?) -> Double? {
        guard let num = raw as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID() else { return nil }
        let value = num.doubleValue
        return value.isFinite ? value : nil
    }

    // MARK: The tools

    private static func reply(_ words: String, isError: Bool = false) -> [String: Any] {
        let content: [[String: Any]] = [["type": "text", "text": words]]
        return isError ? ["isError": true, "content": content] : ["content": content]
    }

    private static func asked(_ request: [String: Any]) -> [String: Any] {
        let answer = ask(request)
        return reply(answer.text, isError: !answer.ok)
    }

    /// `1,234`, as `toLocaleString('en-US')` writes a count.
    private static func grouped(_ count: Int) -> String {
        count.formatted(.number.locale(Locale(identifier: "en_US")))
    }

    private static func answer(_ name: String, _ arguments: [String: Any]) -> [String: Any] {
        switch name {
        case "list_chats":
            return asked(["op": "list"])
        case "move_chat":
            let folder = (arguments["folder"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if folder.isEmpty { return reply("Name the folder by its absolute path.", isError: true) }
            return asked(["op": "move", "folder": folder])
        case "start_chat":
            let words = arguments["text"] as? String ?? ""
            if words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return reply("Write the task for the new chat.", isError: true)
            }
            let count = words.utf16.count
            if count > textLimit {
                return reply(
                    "The task is \(grouped(count)) characters, over the \(grouped(textLimit)) a message may hold. "
                        + "Shorten it, or put the bulk in a file the new chat can read and send its path.",
                    isError: true)
            }
            if let agent = arguments["agent"], !(agent is String) {
                return reply("Name the agent by its id.", isError: true)
            }
            if let title = arguments["title"], !(title is String) {
                return reply("Give the title as text.", isError: true)
            }
            if let folder = arguments["folder"], !(folder is String) {
                return reply("Name the folder by its absolute path.", isError: true)
            }
            if let notify = arguments["notify"], boolValue(notify) == nil {
                return reply("notify must be true or false.", isError: true)
            }
            var request: [String: Any] = [
                "op": "start",
                "text": words,
                "notify": boolValue(arguments["notify"]) ?? true,
            ]
            for key in ["agent", "title", "folder"] {
                if let value = (arguments[key] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
                    !value.isEmpty
                {
                    request[key] = value
                }
            }
            return asked(request)
        default:
            break
        }
        let chat = (arguments["chat"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if chat.isEmpty { return reply("Name the chat by its id, from list_chats.", isError: true) }
        switch name {
        case "read_chat":
            var request: [String: Any] = ["op": "read", "target": chat]
            if let limit = numberValue(arguments["limit"]) {
                request["limit"] = floor(limit)
            }
            return asked(request)
        case "send_to_chat":
            let words = arguments["text"] as? String ?? ""
            if words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return reply("Write the message.", isError: true)
            }
            let count = words.utf16.count
            if count > textLimit {
                return reply(
                    "The message is \(grouped(count)) characters, over the \(grouped(textLimit)) a message may hold. "
                        + "Shorten it, or put the bulk in a file the other chat can read and send its path.",
                    isError: true)
            }
            return asked(["op": "send", "target": chat, "text": words])
        default:
            return reply("Unknown tool: \(name)", isError: true)
        }
    }

    // MARK: The mailbox

    /// The chat this process speaks for and its mailbox (`chatsIdentity`): `POLY_CHAT` a chat id of 36 of `0-9a-f-`, a
    /// dot and a token of 32 to 128 of `A-Za-z0-9_-`; `POLY_MAILBOX` an absolute path. Nil where either is not so.
    private static func identity() -> (chat: String, token: String, mailbox: String)? {
        let env = ProcessInfo.processInfo.environment
        guard let mailbox = env["POLY_MAILBOX"], mailbox.hasPrefix("/"),
            let given = env["POLY_CHAT"]
        else { return nil }
        let parts = given.split(separator: ".", maxSplits: 2, omittingEmptySubsequences: false)
        guard parts.count == 2 else { return nil }
        let chat = String(parts[0])
        let token = String(parts[1])
        guard chat.utf8.count == 36, (32...128).contains(token.utf8.count),
            chat.utf8.allSatisfy({ (0x30...0x39).contains($0) || (0x61...0x66).contains($0) || $0 == 0x2D }),
            token.utf8.allSatisfy({
                (0x30...0x39).contains($0) || (0x41...0x5A).contains($0) || (0x61...0x7A).contains($0)
                    || $0 == 0x2D || $0 == 0x5F
            })
        else { return nil }
        return (chat, token, mailbox)
    }

    private struct FileFailure: LocalizedError {
        let message: String
        var errorDescription: String? { message }

        init(_ code: Int32, _ call: String, _ path: String? = nil) {
            let detail = String(cString: strerror(code))
            self.message = path.map { "\(detail), \(call) '\($0)'" } ?? "\(detail), \(call)"
        }
    }

    /// One request to the engine (`ask`): written whole, a temporary name then renamed, answered in `out/` under the same
    /// id within a minute; the request taken back if it was not.
    private static func ask(_ request: [String: Any]) -> (ok: Bool, text: String) {
        guard let identity = identity() else {
            return (false, "This session was not started by a Poly chat, so it has no other chats to reach.")
        }
        let id = UUID().uuidString.lowercased()
        let base = URL(fileURLWithPath: identity.mailbox).standardizedFileURL
        let inbox = base.appendingPathComponent("in")
        let answerPath = base.appendingPathComponent("out/\(id).json").path
        let partPath = inbox.appendingPathComponent("\(id).part").path
        let namedPath = inbox.appendingPathComponent("\(id).json").path

        var payload = request
        payload["v"] = 2
        payload["id"] = id
        payload["chat"] = identity.chat
        payload["token"] = identity.token

        do {
            let safe = sanitizeJSON(payload)
            guard JSONSerialization.isValidJSONObject(safe) else {
                throw FileFailure(EINVAL, "encode", partPath)
            }
            let body = try JSONSerialization.data(withJSONObject: safe, options: [.withoutEscapingSlashes])
            try writeNew(partPath, body)
            if rename(partPath, namedPath) != 0 { throw FileFailure(errno, "rename", partPath) }
        } catch {
            unlink(partPath)
            return (false, "Poly's mailbox could not be written (\(error.localizedDescription)). Is Poly running?")
        }

        let until = DispatchTime.now().uptimeNanoseconds + answerNanoseconds
        let answerURL = URL(fileURLWithPath: answerPath)
        while DispatchTime.now().uptimeNanoseconds < until {
            if let raw = try? Data(contentsOf: answerURL) {
                unlink(answerPath)
                guard let parsed = try? JSONSerialization.jsonObject(with: raw, options: [.fragmentsAllowed]),
                    !(parsed is NSNull)
                else {
                    return (false, "Poly's answer could not be read.")
                }
                guard let fields = parsed as? [String: Any] else { return (false, "") }
                return (boolValue(fields["ok"]) == true, fields["text"] as? String ?? "")
            }
            usleep(100_000)
        }
        unlink(namedPath)
        return (false, "Poly did not answer within a minute. Is Poly running?")
    }

    /// Writes a new file of the user's alone (`writeFileSync` with `wx` and mode `0600`).
    private static func writeNew(_ path: String, _ data: Data) throws {
        var fd: Int32
        repeat {
            fd = open(path, O_WRONLY | O_CREAT | O_EXCL | O_TRUNC | O_CLOEXEC, 0o600)
        } while fd < 0 && errno == EINTR
        if fd < 0 { throw FileFailure(errno, "open", path) }
        var offset = 0
        while offset < data.count {
            let written = data.withUnsafeBytes { bytes in
                Darwin.write(fd, bytes.baseAddress.map { $0 + offset }, data.count - offset)
            }
            if written < 0 && errno == EINTR { continue }
            if written < 0 {
                let failure = FileFailure(errno, "write", path)
                close(fd)
                throw failure
            }
            offset += written
        }
        if close(fd) != 0 && errno != EINTR { throw FileFailure(errno, "close", path) }
    }
}
