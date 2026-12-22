// Shared stdio JSON-RPC 2.0 MCP server loop for PolyCUA's standalone MCP modes (`--mcp` in `CuaMcp.swift`,
// `--chats-mcp` in `ChatsMcp.swift`), mirroring `src/final-machines/mcp-stdio.ts`.
import Darwin
import Foundation

enum McpStdio {
    private static let output = NSLock()

    /// Parses a static JSON array of MCP tool definitions.
    static func parseTools(_ json: String) -> [Any] {
        (try? JSONSerialization.jsonObject(with: Data(json.utf8))) as? [Any] ?? []
    }

    /// Formats a standard MCP text tool result (`textResult` in `mcp-stdio.ts`).
    static func textResult(_ text: String, isError: Bool = false) -> [String: Any] {
        let content: [[String: Any]] = [["type": "text", "text": text]]
        return isError ? ["isError": true, "content": content] : ["content": content]
    }

    /// Recursively replaces non-finite JSON numbers (`±inf`, `NaN`) with `NSNull` so `JSONSerialization.data` cannot
    /// throw an uncatchable Objective-C `NSInvalidArgumentException`.
    static func sanitizeJSON(_ value: Any) -> Any {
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

    /// Writes every byte of `data` to `fd`, retrying on `EINTR`. Returns `0` on success or the POSIX `errno` on error.
    @discardableResult
    static func writeAll(_ fd: Int32, _ data: Data) -> Int32 {
        var offset = 0
        while offset < data.count {
            let written = data.withUnsafeBytes { bytes in
                Darwin.write(fd, bytes.baseAddress.map { $0 + offset }, data.count - offset)
            }
            if written < 0 && errno == EINTR { continue }
            if written < 0 { return errno }
            if written == 0 { return EPIPE }
            offset += written
        }
        return 0
    }

    /// Answers JSON-RPC lines on stdin until it closes, each `tools/call` on its own thread so slow socket or mailbox
    /// answers do not block other requests, then waits for any in-flight calls before exiting.
    static func run(
        serverName: String,
        tools: () -> [Any],
        callTool: @escaping @Sendable (String, [String: Any]) -> [String: Any]
    ) -> Never {
        // A write to a client that has gone fails and is dropped, rather than ending the process mid-call.
        signal(SIGPIPE, SIG_IGN)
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
            handle(message, serverName: serverName, tools: tools, callTool: callTool, pending: pending)
        }
        pending.wait()
        exit(0)
    }

    private static func handle(
        _ message: [String: Any],
        serverName: String,
        tools: () -> [Any],
        callTool: @escaping @Sendable (String, [String: Any]) -> [String: Any],
        pending: DispatchGroup
    ) {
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
                    "serverInfo": ["name": serverName, "version": version],
                ],
            ])
        case "ping":
            write(["id": id, "result": [String: Any]()])
        case "tools/list":
            write(["id": id, "result": ["tools": tools()]])
        case "tools/call":
            let name = params["name"] as? String ?? ""
            let arguments = params["arguments"] as? [String: Any] ?? [:]
            let call = CuaPayload(value: ["id": id, "arguments": arguments])
            DispatchQueue.global(qos: .userInitiated).async(group: pending) {
                let args = call.value["arguments"] as? [String: Any] ?? [:]
                write(["id": call.value["id"] ?? NSNull(), "result": callTool(name, args)])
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
            _ = writeAll(STDOUT_FILENO, data)
        }
    }
}
