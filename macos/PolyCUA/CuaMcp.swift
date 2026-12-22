// `PolyCUA --mcp`: the agents' computer-use MCP server on stdio, served by the helper's own binary as `peekaboo mcp` serves
// Peekaboo's. Each agent's CLI runs one from its MCP settings (the `poly-cua` preset, `src/final-machines/cua.ts`), so it
// must be light: a few MiB where the Node bridge it replaces (`src/final-machines/cua-mcp.ts`) held 17-82 MiB per agent.
// It holds no permission, starts nothing and opens no port: each tool call is one connection to the helper's socket of the
// data folder, with its token, as the Node bridge made (`cuaSocketPaths`, `callCuaSocket`). Its tools are the Node
// bridge's, word for word (`MCP_TOOLS`); change both together.
import CryptoKit
import Darwin
import Foundation

enum CuaMcp {
    /// What a caller is told while no helper listens (the Node bridge's `OFF`).
    private static let off =
        "Poly's computer-use helper, PolyCUA, is not running: it runs only while Poly's Mac app is open with computer use "
        + "on (Settings › General › Computer & Browser Use), which says why if it could not start."

    private static let toolsJSON = """
        [
          {"name": "cua_apps",
           "description": "List running macOS apps and their windows that computer use may act on (password and security apps are left out).",
           "inputSchema": {"type": "object", "properties": {}, "additionalProperties": false}},
          {"name": "cua_snapshot",
           "description": "Read an app's window as a compact accessibility tree: one line per control with an @eN ref that stays the same across snapshots while the control does. Attached sheets and dialogs (including file open/save panels) are included automatically.",
           "inputSchema": {"type": "object", "properties": {
             "pid": {"type": "integer", "description": "The app's process ID (from cua_apps)."},
             "bundleId": {"type": "string", "description": "The app's bundle ID, e.g. com.apple.finder."},
             "windowId": {"type": "integer", "description": "Specific window ID (from cua_apps) to snapshot instead of the focused window."},
             "query": {"type": "string", "description": "Case-insensitive substring filter on control role, title, value, or placeholder."},
             "rootRef": {"type": "string", "description": "A ref from a previous cua_snapshot (e.g. @e12) to scope the tree walk to that subtree."},
             "includeScreenshot": {"type": "boolean", "description": "Also return a scaled JPEG of the window (default false)."},
             "boxes": {"type": "boolean", "description": "Add each control's (x,y wxh) in screen points, for actions at coordinates (default false)."},
             "maxElements": {"type": "integer", "description": "Most controls to list (20-500, default 250)."}},
             "additionalProperties": false}},
          {"name": "cua_act",
           "description": "Act on a macOS app in the background by default, without taking the pointer or focus. On a ref, prefer press (AXPress) and setValue (sets a field's value). Set foreground: true if a dialog or webview ignores background input (macOS file open/save panels automatically use foreground delivery when needed, then restore pointer and focus). Shortcuts that quit an app, log out, lock the screen, open Force Quit or empty the Trash are refused.",
           "inputSchema": {"type": "object", "required": ["action"], "properties": {
             "pid": {"type": "integer", "description": "The app's process ID."},
             "bundleId": {"type": "string", "description": "The app's bundle ID."},
             "windowId": {"type": "integer", "description": "Specific window ID to target when acting without a ref."},
             "action": {"type": "string", "enum": ["click", "doubleClick", "rightClick", "press", "setValue", "type", "key", "scroll", "drag", "wait", "launchApp"]},
             "ref": {"type": "string", "description": "A ref from cua_snapshot, e.g. @e1; press and setValue need one."},
             "x": {"type": "number", "description": "Screen X in points, without a ref."},
             "y": {"type": "number", "description": "Screen Y in points, without a ref."},
             "toRef": {"type": "string", "description": "Destination ref from cua_snapshot for drag."},
             "toX": {"type": "number", "description": "Destination screen X in points for drag."},
             "toY": {"type": "number", "description": "Destination screen Y in points for drag."},
             "value": {"type": "string", "description": "The value for setValue."},
             "text": {"type": "string", "description": "Text for type, or substring to wait for in wait."},
             "key": {"type": "string", "description": "The key for key: return, tab, escape, space, delete, arrows, a-z, 0-9, f1-f12."},
             "modifiers": {"type": "array", "items": {"type": "string"}, "description": "Modifiers for key: command, shift, option, control."},
             "deltaY": {"type": "integer", "description": "Lines to scroll; negative scrolls down."},
             "deltaX": {"type": "integer", "description": "Lines to scroll sideways."},
             "foreground": {"type": "boolean", "description": "Briefly activate the target window and send foreground HID input, then restore pointer and prior focus (default false; auto-enabled for macOS file dialogs)."},
             "timeoutMs": {"type": "integer", "description": "Maximum wait time in milliseconds for wait (100-30000, default 5000)."},
             "windowTitle": {"type": "string", "description": "Window title substring to wait for in wait."},
             "enabled": {"type": "boolean", "description": "For wait with ref, wait until that control's enabled state matches this boolean."},
             "appName": {"type": "string", "description": "Application name (e.g. TextEdit) for launchApp when bundleId is not given."}},
             "additionalProperties": false}},
          {"name": "cua_status",
           "description": "Computer use's state (active, paused, taken over, stopped) and its Accessibility and Screen Recording permissions.",
           "inputSchema": {"type": "object", "properties": {}, "additionalProperties": false}}
        ]
        """

    static func run() -> Never {
        let tools = McpStdio.parseTools(toolsJSON)
        McpStdio.run(serverName: "poly-cua", tools: { tools }, callTool: callTool)
    }

    private static func callTool(_ name: String, _ arguments: [String: Any]) -> [String: Any] {
        do {
            switch name {
            case "cua_apps":
                return McpStdio.textResult(compact(try call("apps", [:], timeout: 5)))
            case "cua_status":
                // `driver`, the processes that last acted (the engine's, to name the chat acting), is not the agent's.
                var state = try call("state", [:], timeout: 3) as? [String: Any] ?? [:]
                state.removeValue(forKey: "driver")
                return McpStdio.textResult(compact(state))
            case "cua_snapshot":
                var params = arguments
                params["includeScreenshot"] = (arguments["includeScreenshot"] as? Bool) == true
                var result = try call("snapshot", params, timeout: 15) as? [String: Any] ?? [:]
                let screenshot = (result.removeValue(forKey: "screenshot") as? String).flatMap { $0.isEmpty ? nil : $0 }
                var content: [[String: Any]] = [
                    ["type": "text", "text": result["text"] as? String ?? compact(result)]
                ]
                if let screenshot {
                    content.append([
                        "type": "image", "data": screenshot,
                        "mimeType": result["screenshotMime"] as? String ?? "image/jpeg",
                    ])
                }
                return ["content": content]
            case "cua_act":
                let timeout: Int
                if (arguments["action"] as? String) == "wait" {
                    let requestedMs = (arguments["timeoutMs"] as? NSNumber)?.intValue ?? 5000
                    timeout = max(15, min(35, Int(ceil(Double(requestedMs) / 1000.0)) + 5))
                } else {
                    timeout = 15
                }
                return McpStdio.textResult(compact(try call("act", arguments, timeout: timeout)))
            default:
                return McpStdio.textResult("Unknown tool: \(name)", isError: true)
            }
        } catch {
            return McpStdio.textResult(error.localizedDescription, isError: true)
        }
    }

    private static func compact(_ value: Any) -> String {
        let safe = McpStdio.sanitizeJSON(value)
        guard JSONSerialization.isValidJSONObject(safe),
            let data = try? JSONSerialization.data(withJSONObject: safe, options: [.withoutEscapingSlashes])
        else { return String(describing: value) }
        return String(decoding: data, as: UTF8.self)
    }

    // MARK: The helper's socket

    struct Failure: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    /// The socket and token of the data folder, as `cuaSocketPaths` (`src/final-machines/cua-mcp.ts`) names them:
    /// `POLY_DATA`, else `~/.poly`; `cua.*` for `~/.poly`, else `cua-<first 16 hex of its path's SHA-256>.*`, in
    /// `~/Library/Caches/Poly`; `POLY_CUA_SOCK` and `POLY_CUA_TOKEN_FILE` override either.
    static func socketPaths() -> (socket: String, token: String) {
        let env = ProcessInfo.processInfo.environment
        func given(_ name: String) -> String? { env[name].flatMap { $0.isEmpty ? nil : $0 } }
        func resolved(_ path: String) -> String { URL(fileURLWithPath: path).standardizedFileURL.path }
        let home = given("HOME") ?? NSHomeDirectory()
        let own = resolved(home + "/.poly")
        let data = resolved(given("POLY_DATA") ?? own)
        let stem: String
        if data == own {
            stem = "cua"
        } else {
            let digest = SHA256.hash(data: Data(data.utf8)).map { String(format: "%02x", $0) }.joined()
            stem = "cua-\(digest.prefix(16))"
        }
        let cache = home + "/Library/Caches/Poly"
        return (
            given("POLY_CUA_SOCK") ?? "\(cache)/\(stem).sock", given("POLY_CUA_TOKEN_FILE") ?? "\(cache)/\(stem).token"
        )
    }

    /// One authenticated request to the helper, answered or refused within `timeout` seconds.
    static func call(_ method: String, _ params: [String: Any], timeout: Int) throws -> Any {
        let (socketPath, tokenPath) = socketPaths()
        guard
            let token = (try? String(contentsOfFile: tokenPath, encoding: .utf8))?
                .trimmingCharacters(in: .whitespacesAndNewlines),
            !token.isEmpty, FileManager.default.fileExists(atPath: socketPath)
        else { throw Failure(message: off) }

        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw Failure(message: "Poly CUA socket error: \(String(cString: strerror(errno)))") }
        defer { close(fd) }
        var wait = timeval(tv_sec: timeout, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &wait, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &wait, socklen_t(MemoryLayout<timeval>.size))
        var one: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))

        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        let pathBytes = Array(socketPath.utf8)
        guard pathBytes.count < MemoryLayout.size(ofValue: address.sun_path) else { throw Failure(message: off) }
        withUnsafeMutableBytes(of: &address.sun_path) { raw in
            raw.copyBytes(from: pathBytes)
            raw[pathBytes.count] = 0
        }
        let connected = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard connected == 0 else {
            if errno == ENOENT || errno == ECONNREFUSED { throw Failure(message: off) }
            throw Failure(message: "Poly CUA socket error: \(String(cString: strerror(errno)))")
        }

        let request: [String: Any] = ["token": token, "id": 1, "method": method, "params": params]
        let safe = McpStdio.sanitizeJSON(request)
        guard JSONSerialization.isValidJSONObject(safe) else {
            throw Failure(message: "The request's arguments are not JSON.")
        }
        var line = try JSONSerialization.data(withJSONObject: safe)
        line.append(0x0A)
        let writeError = McpStdio.writeAll(fd, line)
        guard writeError == 0 else {
            throw Failure(message: "Poly CUA socket error: \(String(cString: strerror(writeError)))")
        }

        var received = Data()
        var buffer = [UInt8](repeating: 0, count: 65_536)
        while !received.contains(0x0A) {
            let count = buffer.withUnsafeMutableBytes { read(fd, $0.baseAddress, $0.count) }
            if count > 0 {
                received.append(contentsOf: buffer[0..<count])
            } else if count == 0 {
                throw Failure(message: "Poly CUA host closed the connection before replying.")
            } else if errno == EAGAIN || errno == EWOULDBLOCK {
                throw Failure(message: "Poly CUA request \"\(method)\" timed out after \(timeout * 1000) ms.")
            } else if errno != EINTR {
                throw Failure(message: "Poly CUA socket error: \(String(cString: strerror(errno)))")
            }
        }
        let reply = received.prefix(while: { $0 != 0x0A })
        guard let answer = try? JSONSerialization.jsonObject(with: reply) as? [String: Any] else {
            throw Failure(message: "Poly CUA host returned malformed JSON.")
        }
        if let error = answer["error"] as? [String: Any] {
            throw Failure(message: error["message"] as? String ?? "Poly CUA host refused the request.")
        }
        return answer["result"] ?? NSNull()
    }
}
