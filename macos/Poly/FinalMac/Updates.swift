// Poly's updates: Sparkle 2's standard updater (sparkle-project.org/documentation/programmatic-setup). It runs only in
// a release build that carries its own engine (`EngineLaunch.bundled`), with the feed and the EdDSA public key from
// its Info.plist (`SUFeedURL`, `SUPublicEDKey`): any other build has no updater, no menu item, and makes no request.
// Sparkle checks at launch and once a day, downloads in the background and installs when Poly quits, then relaunches
// it (`SUEnableAutomaticChecks`, `SUAutomaticallyUpdate`); Settings › General's Update automatically turns background
// download and install off, and Sparkle then asks in its own window. Sparkle's own window offers a waiting update to
// someone who has not quit for a while. Its installer goes through Poly's own Quit, so its questions come first.
import AppKit
import Sparkle
import SwiftUI

@MainActor @Observable
final class Updates {
    /// Nil in a build with no updater.
    @ObservationIgnored let controller: SPUStandardUpdaterController?
    /// Whether Sparkle can be asked to check now (`SPUUpdater.canCheckForUpdates`), for the menu item.
    private(set) var canCheck = false
    @ObservationIgnored private var watch: NSKeyValueObservation?

    init() {
        let info = Bundle.main.infoDictionary ?? [:]
        guard EngineLaunch.bundled != nil, (info["SUFeedURL"] as? String)?.isEmpty == false,
            (info["SUPublicEDKey"] as? String)?.isEmpty == false
        else {
            controller = nil
            return
        }
        let controller = SPUStandardUpdaterController(
            startingUpdater: true, updaterDelegate: nil, userDriverDelegate: nil)
        self.controller = controller
        // Sparkle changes it on the main thread.
        watch = controller.updater.observe(\.canCheckForUpdates, options: [.initial, .new]) { [weak self] updater, _ in
            MainActor.assumeIsolated { self?.canCheck = updater.canCheckForUpdates }
        }
    }

    /// Check for Updates…: Sparkle's own check, with its window.
    func check() { controller?.checkForUpdates(nil) }

    /// Update automatically (Settings › General): Sparkle downloads and installs at Quit; off, it asks first.
    var automatically: Bool {
        get { controller?.updater.automaticallyDownloadsUpdates ?? false }
        set { controller?.updater.automaticallyDownloadsUpdates = newValue }
    }
}

/// Check for Updates…, right under About Poly, as every Mac app with Sparkle has it.
struct CheckForUpdatesItem: View {
    let updates: Updates

    var body: some View {
        Button("Check for Updates…") { updates.check() }.disabled(!updates.canCheck)
    }
}
