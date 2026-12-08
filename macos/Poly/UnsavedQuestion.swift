// What Quit and the window's close ask about files whose edits are not on disk, decided from what the page says
// (`files.unsaved`) alone, with no AppKit, so that the decision can be checked without an alert on screen.
import Foundation

/// The page's answer to `files.unsaved` (`public/files.js`, `countEverywhere`): how many files have edits not on disk,
/// which by name and path, and whether Auto save is on. Asking saves nothing.
struct UnsavedFiles: Equatable, Sendable {
    struct File: Equatable, Sendable {
        let name: String
        let path: String
    }

    let count: Int
    let files: [File]
    let autoSave: Bool
}

/// The question before Quit or the window's close. Auto save is a setting, off by default following standard IDE
/// behavior, so with it off a Mac app's question comes first: Save, Cancel, Don't Save.
enum UnsavedQuestion: Equatable {
    /// Nothing to ask first: Auto save is on, and the page saves as before (`savePage`), what it could not save named
    /// after (`lostEdits`); or no file has edits.
    case saveAsBefore
    /// Auto save is off and files have edits: "Do you want to save the changes to …?", with `buttons`.
    case ask(message: String, informative: String)
    /// The page did not say in time: nothing is saved, and the person is told so, Cancel first (`lostEdits(nil, …)`).
    case unknown

    /// In AppKit's order, the first the default (Return), Cancel answering Esc, Don't Save placed at the left.
    static let buttons = ["Save", "Cancel", "Don’t Save"]

    /// How many names the question lists, as `lostEdits` lists at most ten.
    static let listed = 10

    static func decide(_ state: UnsavedFiles?) -> UnsavedQuestion {
        guard let state else { return .unknown }
        guard !state.autoSave, state.count > 0 else { return .saveAsBefore }
        let names = state.files.map { $0.name.isEmpty ? $0.path : $0.name }.filter { !$0.isEmpty }
        let one = state.count == 1 && names.count == 1
        let message =
            one
            ? "Do you want to save the changes to “\(names[0])”?"
            : "Do you want to save the changes to \(state.count) \(state.count == 1 ? "file" : "files")?"
        let more = names.count > listed ? ["and \(names.count - listed) more"] : []
        let lines = (one ? [] : Array(names.prefix(listed)) + more)
        let informative = (lines + ["Your changes will be lost if you don’t save them."]).joined(separator: "\n")
        return .ask(message: message, informative: informative)
    }
}
