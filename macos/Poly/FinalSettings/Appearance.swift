import AppKit
import WebKit

/// AppKit's behind-window material, as cmux's NativePricingVisualEffectBackground uses it.
/// The page stays opaque until the user chooses a translucent sidebar.
@MainActor
final class FinalSettingsAppearance: NSObject, WKScriptMessageHandlerWithReply {
    private weak var view: WKWebView?
    private var backdrop: NSVisualEffectView?
    private var oldBackground: NSColor?
    private var oldOpaque: Bool?

    static func install(on view: WKWebView) {
        let handler = FinalSettingsAppearance()
        handler.view = view
        view.configuration.userContentController.addScriptMessageHandler(
            handler, contentWorld: .page, name: "appearance")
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
        if enabled, backdrop == nil {
            oldBackground = window.backgroundColor
            oldOpaque = window.isOpaque
            let effect = NSVisualEffectView(frame: view.frame)
            effect.material = .sidebar
            effect.blendingMode = .behindWindow
            effect.state = .followsWindowActiveState
            effect.autoresizingMask = [.width, .height]
            parent.addSubview(effect, positioned: .below, relativeTo: view)
            backdrop = effect
            window.isOpaque = false
            window.backgroundColor = .clear
            view.setValue(false, forKey: "drawsBackground")
        } else if !enabled, backdrop != nil {
            backdrop?.removeFromSuperview()
            backdrop = nil
            if let oldBackground { window.backgroundColor = oldBackground }
            if let oldOpaque { window.isOpaque = oldOpaque }
            view.setValue(true, forKey: "drawsBackground")
        }
        replyHandler(nil, nil)
    }
}
