// The engine runs from a snapshot of its checkout, taken at launch, never from the checkout itself: a checkout changes
// under a running engine (a `git checkout`, a merge, an edit), and the children it starts later (each agent's worker,
// the reading child) would then run other code than it does. The snapshot is APFS clones of the files the engine runs
// from (`clonefile`), which take no disk until one side changes, under the app's own caches, in a folder for each
// checkout, named by the hash of what it holds: the hash `src/remote.ts` names an engine by on another machine
// (`engineVersion`), over its files, the page's (`public/`), which the engine serves, and the packages as `npm` last
// installed them. `current` names the newest, so a path written into another program's settings (the CUA MCP server's,
// `src/final-machines/cua.ts`) stays good. An app holds the snapshot its engine runs from (`Hold`); once its engine has
// started, every snapshot of the checkout that no app holds is removed (`prune`).
import CryptoKit
import Foundation
import os

enum EngineSnapshot {
    private static let log = Logger(subsystem: "dev.poly.Poly", category: "engine")
    /// What the engine runs from, as `src/remote.ts` `SOURCES` names it, and the page the engine serves.
    private static let hashed = ["package.json", "package-lock.json", "src", "server", "public"]
    /// The packages as `npm` last installed them, its own record of `node_modules`, which `npm ci` and `npm install`
    /// write: so packages installed anew make a new snapshot, whether `package-lock.json` changed or not.
    private static let installed = "node_modules/.package-lock.json"
    /// Cloned beside what is hashed: the packages the engine imports.
    private static let cloned = hashed + ["node_modules"]
    /// The file of a snapshot its app holds shared-locked while its engine runs from it (`Hold`).
    private static let inUse = ".in-use"

    /// A snapshot held: its `inUse` file open and locked shared, until this is released (the app's next start, or its
    /// end), so no app's `prune` removes it while an engine runs from it.
    final class Hold: Sendable {
        private let descriptor: Int32
        fileprivate init(_ descriptor: Int32) { self.descriptor = descriptor }
        deinit { close(descriptor) }
    }

    /// `~/Library/Caches/<bundle identifier>/engine/<checkout>`: the app's own caches, so test builds have
    /// their own, and a folder for each checkout (the first 12 hex of the SHA-256 of its real path), so two builds of the
    /// same app from two checkouts never share `current` nor remove each other's snapshot.
    static func root(for checkout: URL) -> URL {
        let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        let real = checkout.resolvingSymlinksInPath().path(percentEncoded: false)
        let key = SHA256.hash(data: Data(real.utf8)).map { String(format: "%02x", $0) }.joined().prefix(12)
        return caches.appending(path: Bundle.main.bundleIdentifier ?? "dev.poly.Poly").appending(path: "engine")
            .appending(path: String(key))
    }

    /// The snapshot of `checkout` to start the engine from, held: the one already made of the same files, else a new one.
    static func take(of checkout: URL, in root: URL) throws -> (snapshot: URL, hold: Hold) {
        let manager = FileManager.default
        try manager.createDirectory(at: root, withIntermediateDirectories: true)
        // A snapshot another app's `prune` removed between the look and the hold is made again.
        var last: Error = failure(
            "Poly could not keep a snapshot of its engine in \(root.path): another Poly removed it.")
        for _ in 0..<3 {
            var name = try version(of: checkout)
            if !manager.fileExists(atPath: root.appending(path: name).path(percentEncoded: false)) {
                name = try make(of: checkout, in: root)
            }
            let snapshot = root.appending(path: name)
            let hold: Hold
            do { hold = try self.hold(snapshot) } catch {
                last = error
                continue
            }
            guard manager.fileExists(atPath: snapshot.appending(path: "server/stdio.ts").path(percentEncoded: false))
            else { continue }
            try point(root.appending(path: "current"), at: name)
            return (snapshot, hold)
        }
        throw last
    }

    /// The snapshots of the checkout that no app holds, but `kept`, removed, and what a launch more than an hour ago left
    /// half made or half removed. A removal that fails is logged, and tried again at the next start.
    static func prune(_ root: URL, keeping kept: String) {
        let manager = FileManager.default
        let keys: Set<URLResourceKey> = [.contentModificationDateKey, .isSymbolicLinkKey]
        let items: [URL]
        do { items = try manager.contentsOfDirectory(at: root, includingPropertiesForKeys: Array(keys)) } catch {
            log.error("Could not list \(root.path, privacy: .public): \(error.localizedDescription)")
            return
        }
        let hour = Date().addingTimeInterval(-3600)
        for item in items {
            guard let values = try? item.resourceValues(forKeys: keys), values.isSymbolicLink != true else { continue }
            let name = item.lastPathComponent
            var gone = item
            if name.hasPrefix(".") {
                guard (values.contentModificationDate ?? .distantPast) < hour else { continue }
            } else {
                guard name != kept else { continue }
                // Held by no app: taken out of the way by one rename while locked, so no app starts from it, then removed.
                let descriptor = open(
                    item.appending(path: inUse).path(percentEncoded: false), O_RDONLY | O_CREAT | O_CLOEXEC, 0o644)
                guard descriptor >= 0 else { continue }
                defer { close(descriptor) }
                guard flock(descriptor, LOCK_EX | LOCK_NB) == 0 else { continue }
                gone = root.appending(path: ".removing-\(UUID().uuidString)")
                guard rename(item.path(percentEncoded: false), gone.path(percentEncoded: false)) == 0 else { continue }
            }
            do { try manager.removeItem(at: gone) } catch {
                log.error(
                    "Could not remove the old engine \(gone.path, privacy: .public): \(error.localizedDescription)")
            }
        }
    }

    /// The first 12 hex of the SHA-256 of `hashed`'s files under `folder`, and `installed`, each with its path and size,
    /// in the order of their paths, symbolic links left out: `src/remote.ts` `engineVersion`, byte for byte, over them.
    static func version(of folder: URL) throws -> String {
        var files: [String] = []
        func walk(_ relative: String) throws {
            let full = folder.appending(path: relative).path(percentEncoded: false)
            var status = stat()
            guard lstat(full, &status) == 0 else {
                throw failure("Poly could not read \(full): \(String(cString: strerror(errno))).")
            }
            switch status.st_mode & S_IFMT {
            case S_IFDIR:
                for name in try FileManager.default.contentsOfDirectory(atPath: full) {
                    try walk("\(relative)/\(name)")
                }
            case S_IFREG: files.append(relative)
            default: break
            }
        }
        for source in hashed { try walk(source) }
        var status = stat()
        if lstat(folder.appending(path: installed).path(percentEncoded: false), &status) == 0,
            status.st_mode & S_IFMT == S_IFREG
        {
            files.append(installed)
        }
        // JavaScript's `sort`, by UTF-16 code units.
        files.sort { $0.utf16.lexicographicallyPrecedes($1.utf16) }
        var hash = SHA256()
        for file in files {
            let data = try Data(contentsOf: folder.appending(path: file), options: .uncached)
            hash.update(data: Data("\(file)\0\(data.count)\0".utf8))
            hash.update(data: data)
        }
        return String(hash.finalize().map { String(format: "%02x", $0) }.joined().prefix(12))
    }

    /// A new snapshot of `checkout`, cloned into a hidden folder, then named by what it holds, read again: a file the
    /// checkout changed while it was cloned is in the name. Its name.
    private static func make(of checkout: URL, in root: URL) throws -> String {
        let manager = FileManager.default
        let staging = root.appending(path: ".staging-\(UUID().uuidString)")
        try manager.createDirectory(at: staging, withIntermediateDirectories: false)
        do {
            for entry in cloned {
                let from = checkout.appending(path: entry).path(percentEncoded: false)
                let to = staging.appending(path: entry).path(percentEncoded: false)
                // A symbolic link given as the source is followed: a worktree's linked `node_modules` is cloned whole.
                guard clonefile(from, to, 0) == 0 else {
                    throw failure("Poly could not clone \(from) to \(to): \(String(cString: strerror(errno))).")
                }
            }
            let name = try version(of: staging)
            let made = root.appending(path: name)
            if manager.fileExists(atPath: made.path(percentEncoded: false)) {
                try manager.removeItem(at: staging)
            } else {
                try manager.moveItem(at: staging, to: made)
            }
            return name
        } catch {
            try? manager.removeItem(at: staging)
            throw error
        }
    }

    /// `snapshot` held for this app (`Hold`).
    private static func hold(_ snapshot: URL) throws -> Hold {
        let file = snapshot.appending(path: inUse).path(percentEncoded: false)
        let descriptor = open(file, O_RDONLY | O_CREAT | O_CLOEXEC, 0o644)
        guard descriptor >= 0 else {
            throw failure("Poly could not open \(file): \(String(cString: strerror(errno))).")
        }
        guard flock(descriptor, LOCK_SH) == 0 else {
            let why = String(cString: strerror(errno))
            close(descriptor)
            throw failure("Poly could not lock \(file): \(why).")
        }
        return Hold(descriptor)
    }

    /// `link` made to name `target` in one step: a new link renamed over the old, so no reader finds none.
    private static func point(_ link: URL, at target: String) throws {
        let fresh = link.deletingLastPathComponent().appending(path: ".current-\(UUID().uuidString)")
        try FileManager.default.createSymbolicLink(
            atPath: fresh.path(percentEncoded: false), withDestinationPath: target)
        guard rename(fresh.path(percentEncoded: false), link.path(percentEncoded: false)) == 0 else {
            let why = String(cString: strerror(errno))
            try? FileManager.default.removeItem(at: fresh)
            throw failure("Poly could not point \(link.path) at \(target): \(why).")
        }
    }

    private static func failure(_ words: String) -> CocoaError {
        CocoaError(.fileWriteUnknown, userInfo: [NSLocalizedDescriptionKey: words])
    }
}
