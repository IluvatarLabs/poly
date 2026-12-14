// Poly's updates: Sparkle 2's standard updater (sparkle-project.org/documentation/programmatic-setup). It runs only in
// a release build that carries its own engine (`EngineLaunch.bundled`), with the feed and the EdDSA public key from
// its Info.plist (`SUFeedURL`, `SUPublicEDKey`): any other build has no updater, no menu item, and makes no request.
// Sparkle checks at launch and once a day, downloads in the background and installs when Poly quits, then relaunches
// it (`SUEnableAutomaticChecks`, `SUAutomaticallyUpdate`); Settings › General's Update automatically turns background
// download and install off, and Sparkle then asks in its own window. When an update is downloaded and waiting for Quit,
// the delegate records `pendingUpdate` so the Poly menu and status bar show a quiet "Restart to Update" control; its
// installer still goes through Poly's own Quit so unsaved files and running work prompt first.
import AppKit
import Sparkle
import SwiftUI

@MainActor @Observable
final class Updates {
    /// A downloaded update waiting for Quit to install.
    struct PendingUpdate: Equatable, Sendable {
        let version: String
        let build: String
    }

    /// Nil in a build with no updater.
    @ObservationIgnored let controller: SPUStandardUpdaterController?
    /// Whether Sparkle can be asked to check now (`SPUUpdater.canCheckForUpdates`), for the menu item.
    private(set) var canCheck = false
    /// Non-nil only while a downloaded update is staged to install on Quit.
    private(set) var pendingUpdate: PendingUpdate?
    /// Last non-cancelled Sparkle update error, cleared on a new check or successful cycle.
    private(set) var lastError: String?
    /// Timestamp of the last completed update check cycle (or Sparkle's stored last check date on launch).
    private(set) var lastCheckedAt: Date?
    /// Invoked whenever `pendingUpdate`, `lastError`, or `lastCheckedAt` changes so the window bridge can update UI.
    @ObservationIgnored var onPendingUpdate: ((PendingUpdate?) -> Void)?
    @ObservationIgnored private var watch: NSKeyValueObservation?
    @ObservationIgnored private var delegate: UpdaterDelegate?
    @ObservationIgnored private var immediateInstall: (() -> Void)?

    init() {
        let info = Bundle.main.infoDictionary ?? [:]
        guard EngineLaunch.bundled != nil, (info["SUFeedURL"] as? String)?.isEmpty == false,
            (info["SUPublicEDKey"] as? String)?.isEmpty == false
        else {
            controller = nil
            return
        }
        let delegate = UpdaterDelegate()
        self.delegate = delegate
        let controller = SPUStandardUpdaterController(
            startingUpdater: false, updaterDelegate: delegate, userDriverDelegate: nil)
        self.controller = controller
        self.lastCheckedAt = controller.updater.lastUpdateCheckDate
        delegate.owner = self
        controller.startUpdater()
        // Sparkle changes it on the main thread.
        watch = controller.updater.observe(\.canCheckForUpdates, options: [.initial, .new]) { [weak self] updater, _ in
            MainActor.assumeIsolated { self?.canCheck = updater.canCheckForUpdates }
        }
    }

    /// Check for Updates…: Sparkle's own check, with its window.
    func check() {
        clearError()
        controller?.checkForUpdates(nil)
    }

    /// Installs the staged update and relaunches Poly (through `applicationShouldTerminate`, so Quit guards still run).
    func restartToUpdate() {
        NSApp.activate(ignoringOtherApps: true)
        if let immediateInstall {
            immediateInstall()
        } else if pendingUpdate != nil {
            controller?.checkForUpdates(nil)
        }
    }

    /// Update automatically (Settings › General): Sparkle downloads and installs at Quit; off, it asks first.
    var automatically: Bool {
        get { controller?.updater.automaticallyDownloadsUpdates ?? false }
        set { controller?.updater.automaticallyDownloadsUpdates = newValue }
    }

    fileprivate func clearError() {
        guard lastError != nil else { return }
        lastError = nil
        onPendingUpdate?(pendingUpdate)
    }

    fileprivate func setPending(_ pending: PendingUpdate?, install: (() -> Void)?) {
        immediateInstall = install
        let changed = pendingUpdate != pending || lastError != nil
        pendingUpdate = pending
        lastError = nil
        if changed {
            onPendingUpdate?(pending)
        }
    }

    fileprivate func didFinishCycle(error: (any Error)?) {
        // If a stalled automatic update cycle ends, its immediate install block is no longer backed by a live driver.
        immediateInstall = nil
        lastCheckedAt = Date()
        guard let error else {
            lastError = nil
            onPendingUpdate?(pendingUpdate)
            return
        }
        let nsError = error as NSError
        let isSparkle = nsError.domain == SUSparkleErrorDomain
        let nonFailureCodes: Set<Int> = [
            Int(SUError.noUpdateError.rawValue),
            Int(SUError.installationCanceledError.rawValue),
            Int(SUError.installationAuthorizeLaterError.rawValue),
        ]
        if isSparkle, nonFailureCodes.contains(nsError.code) {
            lastError = nil
            onPendingUpdate?(pendingUpdate)
            return
        }
        lastError = error.localizedDescription
        if pendingUpdate != nil {
            pendingUpdate = nil
        }
        onPendingUpdate?(pendingUpdate)
    }

    /// Bridges Sparkle's Objective-C delegate callbacks to `Updates` on the main actor.
    @MainActor
    private final class UpdaterDelegate: NSObject, SPUUpdaterDelegate {
        weak var owner: Updates?

        func updater(_ updater: SPUUpdater, mayPerform updateCheck: SPUUpdateCheck) throws {
            owner?.clearError()
        }

        func updater(
            _ updater: SPUUpdater, willInstallUpdateOnQuit item: SUAppcastItem,
            immediateInstallationBlock immediateInstallHandler: @escaping () -> Void
        ) -> Bool {
            let pending = PendingUpdate(version: item.displayVersionString, build: item.versionString)
            owner?.setPending(pending, install: immediateInstallHandler)
            // Keep the install handler active so clicking "Restart to Update" installs and relaunches immediately.
            return true
        }

        func updater(
            _ updater: SPUUpdater, userDidMake choice: SPUUserUpdateChoice, forUpdate item: SUAppcastItem,
            state: SPUUserUpdateState
        ) {
            if choice == .dismiss, state.stage == .installing {
                let pending = PendingUpdate(version: item.displayVersionString, build: item.versionString)
                owner?.setPending(pending, install: nil)
            } else if choice == .skip {
                owner?.setPending(nil, install: nil)
            }
        }

        func updater(_ updater: SPUUpdater, didFinishUpdateCycleFor updateCheck: SPUUpdateCheck, error: (any Error)?) {
            owner?.didFinishCycle(error: error)
        }
    }
}

/// Check for Updates…, or Restart to Update while a downloaded update waits for Quit, right under About Poly.
struct CheckForUpdatesItem: View {
    let updates: Updates

    var body: some View {
        if let pending = updates.pendingUpdate {
            Button(pending.version.isEmpty ? "Restart to Update" : "Restart to Update (\(pending.version))") {
                updates.restartToUpdate()
            }
        } else {
            Button("Check for Updates…") { updates.check() }.disabled(!updates.canCheck)
        }
    }
}
