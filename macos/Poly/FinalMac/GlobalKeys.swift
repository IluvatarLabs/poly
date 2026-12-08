import AppKit
import Carbon

@MainActor
final class GlobalKeys {
    private var handler: EventHandlerRef?
    private var keys: [UInt32: EventHotKeyRef] = [:]
    private var actions: [UInt32: (Bool) -> Void] = [:]
    private(set) var error: String?

    init() {
        var events = [
            EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed)),
            EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyReleased)),
        ]
        let result = InstallEventHandler(
            GetApplicationEventTarget(),
            { _, event, context in
                guard let event, let context else { return OSStatus(eventNotHandledErr) }
                var id = EventHotKeyID()
                let result = GetEventParameter(
                    event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID),
                    nil, MemoryLayout<EventHotKeyID>.size, nil, &id)
                guard result == noErr else { return result }
                return MainActor.assumeIsolated {
                    let owner = Unmanaged<GlobalKeys>.fromOpaque(context).takeUnretainedValue()
                    owner.actions[id.id]?(GetEventKind(event) == UInt32(kEventHotKeyPressed))
                    return noErr
                }
            }, events.count, &events, Unmanaged.passUnretained(self).toOpaque(), &handler)
        if result != noErr { error = "Global shortcut handler failed (\(result))." }
    }

    func register(_ id: UInt32, key: UInt32, modifiers: UInt32, run: @escaping (Bool) -> Void) -> String? {
        guard handler != nil else { return error ?? "Global shortcuts unavailable." }
        var reference: EventHotKeyRef?
        let result = RegisterEventHotKey(
            key, modifiers, EventHotKeyID(signature: 0x504F_4C59, id: id), GetApplicationEventTarget(),
            OptionBits(kEventHotKeyExclusive), &reference)
        guard result == noErr, let reference else { return "Shortcut unavailable or already in use." }
        keys[id] = reference
        actions[id] = run
        return nil
    }

    func remove(_ id: UInt32) {
        if let key = keys.removeValue(forKey: id) { UnregisterEventHotKey(key) }
        actions.removeValue(forKey: id)
    }
}
