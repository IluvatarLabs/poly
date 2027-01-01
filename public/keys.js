// Keyboard shortcuts: each command's key, as registered, heard on the document after a focused field, terminal or
// editor has had it (one that takes a key calls `preventDefault`). Every key the page takes is `preventDefault`ed,
// so the app's menu item with the same key does not run it a second time. ⌘/ shows them all.
import { poly, shell } from './core.js';

const extra = [];
// A key with no command of its own (⌘1 to ⌘9). `run` returns false when it did not apply.
export function bind(spec, run) { for (const parsed of shell.parseKey(spec)) extra.push({ parsed, run }); }

// In the app, the keys it keeps for itself are left to it: the window's zoom (⌥⌘= ⌥⌘- ⌥⌘0; ⌘+ ⌘= ⌘- ⌘0 zoom the tab
// in focus, `workbench.js` `zoomTab`, else the window) and full screen. ⌘W is the page's where it closes a tab, as every other key of the
// menu bar is, so that the menu does not run `tab.close` again (one ⌘W left to the menu would close two tabs); where it
// closes none, the key goes on to the menu, which closes the window.
const APP_KEYS = shell.parseKey('⌥⌘=, ⌥⌘-, ⌥⌘0, ⌃⌘F');
const EDITABLE = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]';
// A text field, a terminal or an editor keeps its own undo and redo: there ⌘Z and ⇧⌘Z belong to the field, never the
// app's last action.
const FIELD_KEYS = shell.parseKey('⌘Z, ⇧⌘Z');
// Where two commands share a key (⌘L: the composer, a File Browser's path bar, or a line in a file tab; ⌘F: a focused
// terminal's or File Browser's find, or the chat's; ⌘L, ⌘F, ⌘[ and ⌘]: a browser or File Browser tab's), the one for
// the focused region goes first; a command that does not apply returns false and the next is tried. The regions are the
// right panel and every tab of the middle except "Chat": a terminal's tab (including its find bar), a file's, a diff's,
// an output's, or a browser's.
const WORKBENCH = /^(?:file|terminal|browser)\.|^view\.(?:files|review)$/;
const TOOL_PLACE = '#panel-right, .tab-body:not([data-kind="chat"])';
// A user-customized shortcut takes precedence over a default shortcut bound to the same key.
const ownerFirst = command => Number(command.key === command.defaultKey);
// The zoom commands on their own keys answer the character typed (`shell.zoomStep`: ⌘+ or ⌘= in, ⌘- out, ⌘0 actual size;
// ⌃ for a document's), whichever key of the layout types it, as the menu bar's Zoom In answers ⌘+; a key a person gave
// one of them in Settings › Shortcuts is matched as every other key is.
const TYPED_ZOOM = { 'tab.zoom-in': 1, 'tab.zoom-out': -1, 'tab.zoom-reset': 0, 'doc.zoom-in': 1, 'doc.zoom-out': -1, 'doc.zoom-reset': 0 };
const typedZoom = command => Object.hasOwn(TYPED_ZOOM, command.id) && command.key === command.defaultKey;
const LONG_PRESS_MS = 350;
// Push-to-talk dictation uses a shorter hold threshold (long enough for normal modifier chords, short enough not to
// clip the first spoken words).
const DICTATION_HOLD_MS = 180;
let activeHold = null;

function cancelHold(finishDictation = false) {
  if (!activeHold) return;
  const current = activeHold;
  activeHold = null;
  if (current.timer) clearTimeout(current.timer);
  if (finishDictation && current.fired && current.command.id === 'media.dictation') {
    poly.commands.run('media.dictation.finish');
  }
}

function holdMatches(command, event) {
  return shell.parseKey(command.key).find(parsed => parsed.hold && shell.matchesKey(parsed, event)) || null;
}

function holdCandidates(event) {
  const inPanel = Boolean(document.activeElement?.closest?.(TOOL_PLACE));
  const list = [];
  for (const command of poly.commands.list()) {
    const parsed = holdMatches(command, event);
    if (parsed) list.push({ command, parsed });
  }
  list.sort((a, b) => (ownerFirst(a.command) - ownerFirst(b.command))
    || (Number(WORKBENCH.test(a.command.id) !== inPanel) - Number(WORKBENCH.test(b.command.id) !== inPanel)));
  return list;
}

function matches(command, event) {
  if (typedZoom(command)) {
    const [own] = shell.parseKey(command.key);
    return Boolean(own) && !own.hold && event.metaKey === own.meta && event.ctrlKey === own.ctrl && event.altKey === own.alt && shell.zoomStep(event) === TYPED_ZOOM[command.id];
  }
  return shell.parseKey(command.key).some(parsed => !parsed.hold && shell.matchesKey(parsed, event));
}
// A zoom key, matched by the character typed, goes before a default command matched by its physical key alone: where the
// layout types the zoom's character on that key (⌘- on the key US types / on, in Swedish, German or Danish; ⌘+ on US ]
// in German), the person typed the zoom's.
// One that zooms nothing (no tab to zoom, and in a browser no window of the page's) leaves the key to the browser, never
// to a command after it that shares only the key's place (⌘/ on Swedish or German, where - is typed there).
const typedFirst = command => Number(!typedZoom(command));
function candidates(event) {
  const inPanel = Boolean(document.activeElement?.closest?.(TOOL_PLACE));
  const matching = poly.commands.list().filter(command => matches(command, event));
  matching.sort((a, b) => (ownerFirst(a) - ownerFirst(b)) || (typedFirst(a) - typedFirst(b))
    || (Number(WORKBENCH.test(a.id) !== inPanel) - Number(WORKBENCH.test(b.id) !== inPanel)));
  return [...matching.map(command => ({ run: () => poly.commands.run(command.id), last: typedZoom(command) })),
    ...extra.filter(item => shell.matchesKey(item.parsed, event)).map(item => ({ run: item.run, last: false }))];
}
// Every modal dialog mounts directly on `document.body` (`hand.js`, `palette.js`, `history.js`, `final-files/pane.js`),
// so scanning body children avoids walking the full conversation DOM on every keystroke.
function hasOpenDialog() {
  for (const n of document.body.children) if (n.localName === 'dialog' && n.open) return true;
  return false;
}
function onKeyCapture(event) {
  // Capture phase: cancel any pending unfired long-press before xterm/CodeMirror/composer can consume chord keys.
  if (activeHold && !activeHold.fired && event.code !== activeHold.code) cancelHold(false);
}

function onKey(event) {
  if (event.defaultPrevented || event.isComposing) return;
  // A modal dialog (a confirmation, the palette, the shortcut recorder) keeps its keys to itself.
  if (hasOpenDialog()) { cancelHold(false); return; }
  // Suppress key repeat for an active long-press shortcut so holding doesn't re-trigger or type into fields.
  if (activeHold && event.repeat && event.code === activeHold.code) {
    if (!activeHold.parsed.modifierOnly) event.preventDefault();
    return;
  }
  // Check long-press bindings first on fresh keydown (standalone modifiers, modified chords, or function keys).
  if (!event.repeat && !activeHold) {
    const holds = holdCandidates(event);
    if (holds.length) {
      const { command, parsed } = holds[0];
      const plain = !parsed.modifierOnly && !event.metaKey && !event.ctrlKey && !event.altKey && !/^F\d{1,2}$/.test(event.key);
      if (!(plain && event.target?.closest?.(EDITABLE))) {
        if (!parsed.modifierOnly) event.preventDefault();
        const entry = { command, parsed, code: event.code, fired: false, timer: 0 };
        const holdMs = command.id === 'media.dictation' ? DICTATION_HOLD_MS : LONG_PRESS_MS;
        entry.timer = window.setTimeout(() => {
          if (activeHold !== entry) return;
          entry.timer = 0;
          if (hasOpenDialog()) { activeHold = null; return; }
          entry.fired = true;
          try {
            if (command.id === 'media.dictation') poly.commands.run(command.id, 'long-press');
            else poly.commands.run(command.id);
          } catch (error) { shell.fail(error); }
        }, holdMs);
        activeHold = entry;
        return;
      }
    }
  }
  // A function key types nothing, so a field never keeps it: a command given F5 runs from a field as from anywhere.
  const plain = !event.metaKey && !event.ctrlKey && !event.altKey && !/^F\d{1,2}$/.test(event.key);
  // Shift+Escape (Clear all unreads) passes through text fields, matching Codex desktop.
  if (plain && !(event.shiftKey && event.key === 'Escape') && event.target?.closest?.(EDITABLE)) return;
  if (event.target?.closest?.(EDITABLE) && FIELD_KEYS.some(parsed => shell.matchesKey(parsed, event))) return;
  if (poly.app.native && APP_KEYS.some(parsed => shell.matchesKey(parsed, event))) return;
  for (const { run, last } of candidates(event)) {
    let result;
    try { result = run(); } catch (error) { shell.fail(error); result = true; }
    if (result !== false) { event.preventDefault(); return; }
    if (last) return;
  }
}

function onKeyUp(event) {
  if (!activeHold) return;
  const { parsed, code } = activeHold;
  const releasedMain = event.code === code;
  const releasedMod = !parsed.modifierOnly && ((parsed.meta && !event.metaKey) || (parsed.ctrl && !event.ctrlKey) || (parsed.alt && !event.altKey) || (parsed.shift && !event.shiftKey));
  if (releasedMain || releasedMod) cancelHold(true);
}

// The sheet of ⌘/, a dialog: its body loads on first opening (`final-frame/hand.js` `showKeys`).
const showKeys = () => import('./final-frame/hand.js').then(module => module.showKeys());

// Sync menu bar shortcuts: the active keys of commands with menu items, excluding Close and Find's three (which keep
// the app's own). Each is `{ key, modifiers }` in the app's format, or null when unbound or unrepresentable;
// unregistered commands are omitted and keep the app's default. All menu commands, including sidebar navigation and
// New General Chat, are sent in one message.
const MENU_COMMANDS = ['settings.open', 'chat.new', 'chat.standalone', 'chat.compare', 'project.add', 'project.new-folder', 'project.import', 'terminal.new', 'terminal.split', 'view.sidebar',
  'view.right', 'view.bottom', 'view.status-bar', 'terminal.toggle', 'view.activity', 'view.history', 'view.review', 'view.files', 'view.checks', 'chat.trace',
  'tab.prev', 'tab.next', 'palette.open', 'shortcuts.open', 'nav.back', 'nav.forward', 'chat.prev', 'chat.next', 'tab.new', 'tab.reopen', 'tab.close-others',
  'tab.zoom-in', 'tab.zoom-out', 'tab.zoom-reset', 'doc.zoom-in', 'doc.zoom-out', 'doc.zoom-reset', 'window.reload'];
const CODE_KEYS = { Backquote: '`', BracketLeft: '[', BracketRight: ']', Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', Backslash: '\\', Minus: '-', Equal: '=' };
const NAMED_KEYS = { Enter: 'return', Tab: 'tab', ' ': 'space', Escape: 'escape', Backspace: 'delete', ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
function menuKey(spec) {
  const [parsed] = shell.parseKey(spec);
  if (!parsed || parsed.hold || parsed.modifierOnly) return null;
  let key = null;
  if (parsed.code?.startsWith('Key')) key = parsed.code.slice(3).toLowerCase();
  else if (parsed.code?.startsWith('Digit')) key = parsed.code.slice(5);
  else if (parsed.code) key = CODE_KEYS[parsed.code] || null;
  else if (NAMED_KEYS[parsed.key]) key = NAMED_KEYS[parsed.key];
  // Zoom In's ⌘+, the item's key as on `main` and in Safari's menu: AppKit answers it for + typed on any layout, and for
  // ⌘= by the ⌘+ it sends when nothing takes ⌘= (WebKit `WebViewImpl::performKeyEquivalent`).
  else if (parsed.key === '+') key = '+';
  else if (/^F(?:[1-9]|1[0-2])$/i.test(parsed.key || '')) key = parsed.key.toLowerCase();
  if (!key) return null;
  const modifiers = [parsed.meta && 'command', parsed.shift && 'shift', parsed.alt && 'option', parsed.ctrl && 'control'].filter(Boolean);
  return { key, modifiers };
}
export function sendMenuKeys() {
  const handler = window.webkit?.messageHandlers?.menuKeys;
  if (!handler) return;
  const registered = new Map(poly.commands.list().map(command => [command.id, command]));
  const keys = {};
  for (const id of MENU_COMMANDS) if (registered.has(id)) keys[id] = menuKey(registered.get(id).key);
  // The items whose command does nothing now are disabled (`off`).
  const off = MENU_COMMANDS.filter(id => registered.get(id)?.enabled === false);
  Promise.resolve().then(() => handler.postMessage({ keys, off, capturing: false })).catch(error => console.error('The menu bar did not take its keys:', error));
}

export function setMenuKeysCapturing(capturing) {
  const handler = window.webkit?.messageHandlers?.menuKeys;
  if (!handler) return;
  Promise.resolve().then(() => handler.postMessage({ capturing: Boolean(capturing) })).catch(() => {});
}

// Mouse back and forward buttons (3 and 4) run Back and Forward: their press, release and click are kept from the
// page and browser, and a trusted release runs the command unless a modal dialog is open.
function mouseNav(event) {
  if (event.button !== 3 && event.button !== 4) return false;
  event.preventDefault();
  event.stopPropagation();
  return true;
}
function mouseNavUp(event) {
  if (!mouseNav(event) || !event.isTrusted || hasOpenDialog()) return;
  const back = event.button === 3;
  const folderHost = event.target?.closest?.('.wb-folder-tab') || document.activeElement?.closest?.('.wb-folder-tab');
  if (folderHost) {
    const cmd = new CustomEvent('poly-folder-cmd', { detail: { action: back ? 'back' : 'forward' }, cancelable: true });
    folderHost.dispatchEvent(cmd);
    if (cmd.defaultPrevented) return;
  }
  poly.commands.run(back ? 'nav.back' : 'nav.forward');
}

export function mount() {
  window.addEventListener('keydown', onKeyCapture, true);
  document.addEventListener('keydown', onKey);
  document.addEventListener('keyup', onKeyUp);
  window.addEventListener('blur', () => cancelHold(true));
  window.addEventListener('mousedown', mouseNav, true);
  window.addEventListener('auxclick', mouseNav, true);
  window.addEventListener('mouseup', mouseNavUp, true);
  poly.commands.register('shortcuts.open', { title: 'Keyboard Shortcuts', key: '⌘/', run: () => showKeys() });
  poly.on('keys', sendMenuKeys);
}
