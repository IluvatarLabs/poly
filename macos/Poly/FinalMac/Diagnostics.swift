// Redacted diagnostics bundle for Help › Copy Diagnostics and Command Menu.
// Collects only Poly version/build, macOS version/architecture, engine state, installed CLI versions, and the last 60
// lines of `engine.log` scrubbed of home-directory prefixes, usernames, hostnames, emails, SSH user@host targets,
// private/Tailscale IPs, and tokens/keys. Never collects chat transcripts, project lists, environment dumps, or
// credentials (paths logged under `~/` retain their relative tail after `~`).
import Foundation

@MainActor
enum Diagnostics {
    nonisolated private static let tailLines = 60
    nonisolated private static let maxLogReadBytes = 256 * 1024

    private struct HostAgentSummary: Decodable {
        let name: String
        let kind: String?
        let installed: Bool
        let version: String?
    }

    struct ProblemReport {
        let body: String
        let url: URL
    }

    /// Non-sensitive environment summary and pre-filled GitHub issue URL for `Help › Report a Problem…`.
    /// Never includes logs, paths, usernames, hostnames, or chats.
    static func problemReport() -> ProblemReport {
        let info = Bundle.main.infoDictionary ?? [:]
        let version = info["CFBundleShortVersionString"] as? String ?? "unknown"
        let build = info["CFBundleVersion"] as? String ?? "unknown"
        let flavor = EngineLaunch.bundled != nil ? "release (bundled Node)" : "source build"
        let osVersion = ProcessInfo.processInfo.operatingSystemVersionString
        let arch: String = {
            #if arch(arm64)
                return "arm64"
            #elseif arch(x86_64)
                return "x86_64"
            #else
                return "unknown"
            #endif
        }()
        let body = [
            "## Environment",
            "- Poly: \(version) (\(build)) — \(flavor)",
            "- macOS: \(osVersion) (\(arch))",
            "",
            "## What happened",
            "",
            "",
            "## Steps to reproduce",
            "1. ",
            "",
            "## Expected behavior",
            "",
        ].joined(separator: "\n")
        var components = URLComponents(string: "https://github.com/IluvatarLabs/poly/issues/new")!
        components.queryItems = [
            URLQueryItem(name: "title", value: ""),
            URLQueryItem(name: "body", value: body),
        ]
        let fallback = URL(string: "https://github.com/IluvatarLabs/poly/issues/new")!
        return ProblemReport(body: body, url: components.url ?? fallback)
    }

    static func build(engine: Engine) async -> String {
        let info = Bundle.main.infoDictionary ?? [:]
        let version = info["CFBundleShortVersionString"] as? String ?? "unknown"
        let build = info["CFBundleVersion"] as? String ?? "unknown"
        let flavor = EngineLaunch.bundled != nil ? "release (bundled Node)" : "source build"
        let osVersion = ProcessInfo.processInfo.operatingSystemVersionString
        let arch: String = {
            #if arch(arm64)
                return "arm64"
            #elseif arch(x86_64)
                return "x86_64"
            #else
                return "unknown"
            #endif
        }()
        let engineState: String =
            switch engine.state {
            case .starting: "starting"
            case .ready: "ready"
            case .failed(let failure): "failed (\(failure.kind))"
            }

        let cliLines = await installedCliLines(engine: engine)
        let logFile = Engine.logFile
        let rawTail = await Task.detached { Self.readLogTail(logFile, lines: tailLines) }.value
        let redactedTail = rawTail.isEmpty ? "(no engine log found)" : Self.redact(rawTail)

        var output: [String] = [
            "Poly Diagnostics (redacted)",
            "- Poly: \(version) (\(build)) — \(flavor)",
            "- macOS: \(osVersion) (\(arch))",
            "- Engine: \(engineState)",
            "",
            "Installed CLIs:",
        ]
        output.append(contentsOf: cliLines)
        output.append("")
        output.append("Engine log (last \(tailLines) lines, redacted):")
        output.append("```text")
        output.append(redactedTail)
        output.append("```")
        return output.joined(separator: "\n")
    }

    private static func installedCliLines(engine: Engine) async -> [String] {
        guard engine.state == .ready else { return ["- (engine not ready)"] }
        guard let reply = await engine.request(method: "GET", path: "/api/host-agents", within: .seconds(4)),
            reply.status == 200,
            let agents = try? JSONDecoder().decode([HostAgentSummary].self, from: reply.body)
        else {
            return ["- (unavailable)"]
        }
        let relevant = agents.filter { $0.kind == "native" || $0.installed }
        guard !relevant.isEmpty else { return ["- (none detected)"] }
        return relevant.map { agent in
            if !agent.installed {
                return "- \(agent.name): not installed"
            }
            if let version = agent.version?.trimmingCharacters(in: .whitespacesAndNewlines), !version.isEmpty {
                return "- \(agent.name): \(redact(version))"
            }
            return "- \(agent.name): installed"
        }
    }

    nonisolated private static func readLogTail(_ url: URL, lines limit: Int) -> String {
        guard let handle = try? FileHandle(forReadingFrom: url) else { return "" }
        defer { try? handle.close() }
        let size = (try? handle.seekToEnd()) ?? 0
        guard size > 0 else { return "" }
        let start = size > UInt64(maxLogReadBytes) ? size - UInt64(maxLogReadBytes) : 0
        try? handle.seek(toOffset: start)
        let data = (try? handle.readToEnd()) ?? Data()
        let text = String(decoding: data, as: UTF8.self)
        var split = text.components(separatedBy: .newlines)
        if start > 0, !split.isEmpty { split.removeFirst() }
        while split.last?.isEmpty == true { split.removeLast() }
        return split.suffix(limit).joined(separator: "\n")
    }

    /// Scrubs paths, usernames, hostnames, emails, SSH targets, private/Tailscale IPs, and API keys/tokens.
    nonisolated static func redact(
        _ input: String,
        homeDirectory: String = NSHomeDirectory(),
        username: String = NSUserName(),
        fullName: String = NSFullUserName(),
        hostName: String = ProcessInfo.processInfo.hostName
    ) -> String {
        var text = input

        // 1. Private keys, API keys, OAuth/JWT tokens, auth headers, URL credentials, and secret assignments.
        let pemBlock = #"-{5}BEGIN [A-Z0-9 ]*PRIVATE KEY-{5}[\s\S]*?-{5}END [A-Z0-9 ]*PRIVATE KEY-{5}"#
        let secretAssign =
            #"(?i)(?<![A-Za-z0-9_-])(["']?[A-Za-z0-9_-]*(?:API[_-]?KEY|PRIVATE[_-]?KEY|ACCESS[_-]?KEY|AUTH[_-]?KEY|"#
            + #"SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL)[A-Za-z0-9_-]*["']?\s*[=:]\s*)"#
            + #"(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s'",;&}\]]+)"#
        let rawAuthHeader =
            #"(?i)(["']?authorization["']?\s*[:=]\s*)(?!["']?(?:bearer|basic|token)\s)"#
            + #"(?:"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|[^\s'",;&}\]]+)"#
        let rules: [(String, String)] = [
            (pemBlock, "<redacted-private-key>"),
            (#"-{5}BEGIN [A-Z0-9 ]*PRIVATE KEY-{5}.*"#, "<redacted-private-key>"),
            (#"\bsk-ant-[A-Za-z0-9_-]{8,}\b"#, "<redacted-key>"),
            (#"\bsk-(?:proj-|svcacct-|or-v1-)?[A-Za-z0-9_-]{16,}\b"#, "<redacted-key>"),
            (#"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b"#, "<redacted-token>"),
            (#"\bgithub_pat_[A-Za-z0-9_]{20,}\b"#, "<redacted-token>"),
            (#"\bglpat-[A-Za-z0-9_-]{12,}(?:\.[A-Za-z0-9_-]+)*\b"#, "<redacted-token>"),
            (#"\bya29\.[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+)*\b"#, "<redacted-token>"),
            (#"\bhf_[A-Za-z0-9]{20,}\b"#, "<redacted-token>"),
            (#"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b"#, "<redacted-aws-key>"),
            (#"\bAIza[0-9A-Za-z_-]{28,}\b"#, "<redacted-key>"),
            (#"\bxox[baprs]-[0-9A-Za-z-]{10,}\b"#, "<redacted-token>"),
            (#"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b"#, "<redacted-jwt>"),
            (#"(?i)(["']?authorization["']?\s*[:=]\s*["']?(?:bearer|basic|token)\s+)[^\s'",;}\]]+"#, "$1<redacted>"),
            (rawAuthHeader, "$1<redacted>"),
            (#"(?i)\b(bearer\s+)[A-Za-z0-9._~+/=-]{16,}"#, "$1<redacted>"),
            (#"(?i)(["']?x-poly-token["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{8,}"#, "$1<redacted>"),
            (#"(?i)([?&](?:token|key|api_key|apikey|access_token|secret|password|auth)=)[^&\s'"]+"#, "$1<redacted>"),
            (#"(?i)\b([a-z][a-z0-9+.-]*://)([^/\s"'<>]+)@"#, "$1<redacted>@"),
            (secretAssign, "$1<redacted>"),
        ]
        for (pattern, replacement) in rules {
            text = text.replacingOccurrences(of: pattern, with: replacement, options: .regularExpression)
        }

        // 2. Exact current home directory, then generic OS user home directories.
        let trimmedHome = homeDirectory.hasSuffix("/") ? String(homeDirectory.dropLast()) : homeDirectory
        if !trimmedHome.isEmpty, trimmedHome != "/" {
            text = text.replacingOccurrences(of: trimmedHome, with: "~")
        }
        text = text.replacingOccurrences(
            of: #"/(?:[Uu]sers|home)/[^/\s:'",;)\]]+"#, with: "~", options: .regularExpression)
        text = text.replacingOccurrences(
            of: #"[A-Za-z]:\\[Uu]sers\\[^\\\s:'",;)\]]+"#, with: "~", options: .regularExpression)

        // 3. Emails, private RFC 1918 & Tailscale CGNAT (100.64.0.0/10) IPs, and single-label SSH user@host targets.
        text = text.replacingOccurrences(
            of: #"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"#, with: "<redacted-email>",
            options: .regularExpression)
        text = text.replacingOccurrences(
            of: #"\b(?:(?:192[.]168|172[.](?:1[6-9]|2\d|3[01])|100[.](?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))"#
                + #"[.]\d{1,3}[.]\d{1,3}|10(?:[.]\d{1,3}){3})\b"#,
            with: "<private-ip>", options: .regularExpression)
        text = text.replacingOccurrences(
            of: #"(?<![A-Za-z0-9._%+-/<>])[A-Za-z_][A-Za-z0-9._-]{0,31}@"#
                + #"(?:<private-ip>|[A-Za-z][A-Za-z0-9-]{1,62})(?![A-Za-z0-9/-]|\.[A-Za-z0-9])"#,
            with: "<redacted-ssh>", options: .regularExpression)

        // 4. Current macOS host name (full and `.local`-stripped), full name, and account username.
        let trimmedHost = hostName.trimmingCharacters(in: .whitespacesAndNewlines)
        var hostCandidates: [String] = []
        if trimmedHost.count >= 4 {
            hostCandidates.append(trimmedHost)
        }
        if trimmedHost.lowercased().hasSuffix(".local") {
            let stripped = String(trimmedHost.dropLast(6))
            if stripped.count >= 4 {
                hostCandidates.append(stripped)
            }
        }
        for candidate in hostCandidates {
            let escaped = NSRegularExpression.escapedPattern(for: candidate)
            text = text.replacingOccurrences(
                of: "(?i)\\b\(escaped)\\b", with: "<host>", options: .regularExpression)
        }
        if fullName.count >= 4, fullName.caseInsensitiveCompare(username) != .orderedSame {
            let escaped = NSRegularExpression.escapedPattern(for: fullName)
            text = text.replacingOccurrences(
                of: "(?i)\(escaped)", with: "<user>", options: .regularExpression)
        }
        if username.count >= 3 {
            let escaped = NSRegularExpression.escapedPattern(for: username)
            text = text.replacingOccurrences(
                of: "(?i)\\b\(escaped)\\b", with: "<user>", options: .regularExpression)
        }
        return text
    }
}
