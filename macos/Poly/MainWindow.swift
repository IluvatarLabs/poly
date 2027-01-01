// Poly's one window, AppKit's own (an `NSWindow`, `PolyWindow` in `Browser.swift`) whose content view is a plain
// `NSView` holding the page's web view (`WebView.swift`), or, while the engine starts or after it failed, "Starting
// Poly…" and the failure view (SwiftUI's).
// Why not SwiftUI's `Window` scene: under the hidden title bar AppKit keeps the 32 pt band out of the window server's
// own drag only over views that refuse to move the window, and a WKWebView refuses (`mouseDownCanMoveWindow`, WebKit's
// `WebViewImpl.h`); inside SwiftUI's hosting view only the traffic lights counted, so a press on a tab in the top row
// moved the window instead of dragging the tab. Tauri (wry, tao) and Electron host their web views the same way: the
// window then moves only where the page asks, from an empty part of its top row (`data-drag` → `startWindowDrag` →
// `performDrag`, `WebView.swift`), as Tauri's `data-tauri-drag-region` does. The window keeps standard desktop
// behavior: its style, its minimum size (600 under the top band), full screen, no window tabs, excluded from the
// Window menu's list, and its frame saved under "main" (`NSWindow Frame main`), so the user's window frame persists.
import AppKit
import SwiftUI

@MainActor
final class MainWindow {
    let window: NSWindow
    private let engine: Engine
    private let bridge: Bridge
    /// The window's content: a plain view, whose web view AppKit counts as refusing to move the window.
    private let content: NSView
    /// The page while the engine is ready: its web view in a plain view of its own, where the translucent sidebar's
    /// backdrop goes beside it (`Appearance.swift`), and the coordinator that answers it.
    private var page: (host: NSView, view: WebView.PageView, coordinator: WebView.Coordinator)?
    /// "Starting Poly…" or why Poly is not running, while there is no page.
    private var status: NSHostingView<StatusView>?
    /// Why the engine runs from its checkout (`Engine.notice`) is on the window.
    private var noticeUp = false
    /// The name the window's frame is kept under, the one SwiftUI's scene of id "main" kept it under.
    private static let frameName = "main"

    init(engine: Engine, bridge: Bridge) {
        self.engine = engine
        self.bridge = bridge
        let minSize = NSSize(width: 480, height: 632)
        let defaultSize = Self.defaultContentSize(minSize: minSize)
        let size = NSRect(origin: .zero, size: defaultSize)
        window = PolyWindow(
            contentRect: size, styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered, defer: false)
        // No title bar: the page's top row holds the traffic lights.
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.title = "Poly"
        // Closed, it is ordered out and kept with its page, and the Dock icon brings it back (`AppDelegate.show`).
        window.isReleasedWhenClosed = false
        // Minimum window size: 480 by 600 under the top band.
        window.contentMinSize = minSize
        window.collectionBehavior = [.fullScreenPrimary, .primary]
        window.tabbingMode = .disallowed
        window.isExcludedFromWindowsMenu = true
        content = NSView(frame: size)
        window.contentView = content
        // Default size, centred; restore the saved frame from the last launch when present. Keep the saved size when
        // the title-bar band intersects a screen's work area, constraining partially off-screen frames instead of
        // resetting them; fall back to the default size only when no screen holds the title band.
        window.center()
        _ = window.setFrameUsingName(Self.frameName)
        let restored = window.frame
        let bandHeight = min(44, restored.height)
        let titleBand = NSRect(
            x: restored.minX, y: restored.maxY - bandHeight, width: restored.width, height: bandHeight)
        if let screen = NSScreen.screens.max(by: {
            Self.area(titleBand.intersection($0.visibleFrame)) < Self.area(titleBand.intersection($1.visibleFrame))
        }), titleBand.intersects(screen.visibleFrame) {
            if !screen.visibleFrame.contains(restored) {
                var fitted = restored
                fitted.size.width = max(minSize.width, min(fitted.width, screen.visibleFrame.width))
                fitted.size.height = max(minSize.height, min(fitted.height, screen.visibleFrame.height))
                window.setFrame(window.constrainFrameRect(fitted, to: screen), display: false)
            }
        } else {
            window.setContentSize(defaultSize)
            window.center()
        }
        _ = window.setFrameAutosaveName(Self.frameName)
        update()
        watch()
    }

    private static func area(_ rect: NSRect) -> CGFloat {
        rect.isNull ? 0 : rect.width * rect.height
    }

    /// Default/fallback 1280 × 820 window size, clamped to the main screen's visible work area and floored by
    /// `contentMinSize` so first launch on smaller or scaled displays fits cleanly on screen.
    private static func defaultContentSize(minSize: NSSize) -> NSSize {
        guard let visible = NSScreen.main?.visibleFrame.size else {
            return NSSize(width: 1280, height: 820)
        }
        return NSSize(
            width: max(minSize.width, min(1280, visible.width)),
            height: max(minSize.height, min(820, visible.height)))
    }

    /// What the window shows follows the engine: the page while it is ready, else why not; and the engine's notice.
    private func watch() {
        withObservationTracking {
            _ = engine.state
            _ = engine.restarting
            _ = engine.notice
        } onChange: { [weak self] in
            // Told before the change: read on the next turn, where it has been made.
            Task { @MainActor [weak self] in
                self?.update()
                self?.watch()
            }
        }
    }

    private func update() {
        // Force restart keeps the page, and the edits in it that are not on disk: it reads its state again from the new
        // engine, as the backup's page does.
        if engine.state == .ready {
            showPage()
        } else if !engine.restarting || engine.state != .starting {
            showStatus()
        }
        showNotice()
    }

    /// The page, made when the engine is ready, as SwiftUI made it each time its view came (`WebView.make`).
    private func showPage() {
        guard page == nil else { return }
        let host = NSView(frame: content.bounds)
        host.autoresizingMask = [.width, .height]
        let made = WebView.make(bridge: bridge, dataFolder: engine.dataFolder) { [weak self] title in
            // The page's own title (the active chat's): the window's name in the Window menu and Mission Control.
            self?.window.title = title.isEmpty ? "Poly" : title
        }
        made.view.frame = host.bounds
        made.view.autoresizingMask = [.width, .height]
        host.addSubview(made.view)
        content.addSubview(host)
        page = (host, made.view, made.coordinator)
        status?.removeFromSuperview()
        status = nil
    }

    /// Why there is no page: the page goes with the engine that answered it, as SwiftUI took its view down.
    private func showStatus() {
        if let page {
            WebView.dismantle(page.view, coordinator: page.coordinator)
            page.host.removeFromSuperview()
            self.page = nil
        }
        guard status == nil else { return }
        let hosting = NSHostingView(rootView: StatusView(engine: engine))
        // It asks nothing of the window's size: the window keeps its own least size.
        hosting.sizingOptions = []
        hosting.frame = content.bounds
        hosting.autoresizingMask = [.width, .height]
        content.addSubview(hosting)
        status = hosting
    }

    /// Why the engine runs from its checkout, said once (`Engine.notice`), as a sheet on the window, as SwiftUI's alert.
    private func showNotice() {
        guard let notice = engine.notice, !noticeUp else { return }
        noticeUp = true
        let alert = NSAlert()
        alert.messageText = "Poly runs its engine from its checkout"
        alert.informativeText = notice
        alert.addButton(withTitle: "OK")
        Task {
            _ = await alert.beginSheetModal(for: window)
            engine.notice = nil
            noticeUp = false
        }
    }
}

/// While there is no page: "Starting Poly…", or why Poly is not running.
private struct StatusView: View {
    let engine: Engine
    @State private var takingLong = false
    @State private var copiedDiagnostics = false

    var body: some View {
        Group {
            switch engine.state {
            case .starting, .ready:
                VStack(spacing: 12) {
                    ProgressView("Starting Poly…")
                    if takingLong, engine.state == .starting {
                        VStack(spacing: 8) {
                            Text("Taking longer than usual…")
                                .font(.callout)
                                .foregroundStyle(.secondary)
                            HStack(spacing: 8) {
                                Button(copiedDiagnostics ? "Copied" : "Copy Diagnostics") {
                                    AppDelegate.current?.copyDiagnostics()
                                    copiedDiagnostics = true
                                }
                                Button("Show Log") {
                                    NSWorkspace.shared.activateFileViewerSelecting([Engine.logFile])
                                }
                            }
                            .controlSize(.small)
                        }
                        .padding(.top, 4)
                    }
                }
            case .failed(let failure):
                FailureView(failure: failure) { Task { await engine.start() } }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .task(id: engine.state) {
            takingLong = false
            copiedDiagnostics = false
            guard engine.state == .starting else { return }
            try? await Task.sleep(for: .seconds(5))
            if !Task.isCancelled, engine.state == .starting {
                takingLong = true
            }
        }
        .task(id: copiedDiagnostics) {
            guard copiedDiagnostics else { return }
            try? await Task.sleep(for: .seconds(2))
            if !Task.isCancelled {
                copiedDiagnostics = false
            }
        }
    }
}

/// Why Poly is not running: what happened in one line, what to do in one sentence, the one button, and the
/// engine's own words behind Details.
private struct FailureView: View {
    let failure: EngineFailure
    let retry: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(failure.summary).font(.title3.weight(.semibold))
            Text(advice)
            DisclosureGroup("Details") {
                ScrollView {
                    Text(failure.detail)
                        .font(.system(.callout, design: .monospaced))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(maxHeight: 240)
            }
            Button(failure.kind == .stopped ? "Restart" : "Try Again", action: retry)
                .keyboardShortcut(.defaultAction)
        }
        .padding(32)
        .frame(maxWidth: 640)
    }

    private var advice: String {
        switch failure.kind {
        case .shell: "Check that your login shell starts in a terminal, then Try Again."
        case .nodeMissing, .nodeTooOld: "Install Node.js 26.7 or later, then Try Again."
        case .notStarted: "Try Again; Details says why."
        case .stopped: "Restart to start it again."
        }
    }
}
