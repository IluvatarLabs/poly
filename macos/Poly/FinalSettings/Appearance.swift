import AppKit
import WebKit

/// AppKit's behind-window material and window appearance (`NSAppearance`), synced from `public/theme.js`.
/// The page stays opaque until the user chooses a translucent sidebar, and `reset()` restores an opaque window when the
/// page is torn down.
@MainActor
final class FinalSettingsAppearance: NSObject, WKScriptMessageHandlerWithReply {
    private weak var view: WKWebView?
    private weak var window: NSWindow?
    private var backdrop: NSVisualEffectView?
    private var oldBackground: NSColor?
    private var oldOpaque: Bool?

    func install(on view: WKWebView) {
        self.view = view
        view.configuration.userContentController.addScriptMessageHandler(
            self, contentWorld: .page, name: "appearance")
    }

    /// Removes the behind-window backdrop and restores an opaque window background so engine stop/failure never leaves
    /// a transparent window.
    func reset() {
        backdrop?.removeFromSuperview()
        backdrop = nil
        if let window = view?.window ?? self.window {
            window.isOpaque = true
            window.backgroundColor = .windowBackgroundColor
        }
        view?.setValue(true, forKey: "drawsBackground")
        view?.configuration.userContentController.removeScriptMessageHandler(
            forName: "appearance", contentWorld: .page)
        oldBackground = nil
        oldOpaque = nil
        window = nil
    }

    func userContentController(
        _ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
        replyHandler: @escaping @MainActor @Sendable (Any?, String?) -> Void
    ) {
        guard Bridge.isPage(message.frameInfo), let body = message.body as? [String: Any] else {
            replyHandler(nil, "Appearance is available only in Poly's window.")
            return
        }
        if let action = body["action"] as? String, action == "fonts" {
            let families = NSFontManager.shared.availableFontFamilies.sorted {
                $0.localizedCaseInsensitiveCompare($1) == .orderedAscending
            }
            replyHandler(["families": families], nil)
            return
        }
        guard let enabled = body["translucent"] as? Bool,
            let view, let parent = view.superview, let window = view.window
        else {
            replyHandler(nil, "Appearance is available only in Poly's window.")
            return
        }
        self.window = window
        if let choice = body["choice"] as? String {
            let theme = body["theme"] as? String
            window.appearance =
                choice == "system"
                ? nil : NSAppearance(named: theme == "dark" ? .darkAqua : .aqua)
            backdrop?.appearance = window.appearance
        }
        if enabled, backdrop == nil {
            oldBackground = window.backgroundColor
            oldOpaque = window.isOpaque
            let effect = NSVisualEffectView(frame: view.frame)
            effect.material = .sidebar
            effect.blendingMode = .behindWindow
            effect.state = .followsWindowActiveState
            effect.appearance = window.appearance
            effect.autoresizingMask = [.width, .height]
            parent.addSubview(effect, positioned: .below, relativeTo: view)
            backdrop = effect
            window.isOpaque = false
            window.backgroundColor = .clear
            view.setValue(false, forKey: "drawsBackground")
        } else if !enabled, backdrop != nil {
            backdrop?.removeFromSuperview()
            backdrop = nil
            window.backgroundColor = oldBackground ?? .windowBackgroundColor
            window.isOpaque = oldOpaque ?? true
            view.setValue(true, forKey: "drawsBackground")
        }
        replyHandler(nil, nil)
    }
}
