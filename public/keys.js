// Keyboard shortcuts: each command's key, as registered, heard on the document after a focused field, terminal or
// editor has had it (one that takes a key calls `preventDefault`). Every key the page takes is `preventDefault`ed,
// so the app's menu item with the same key does not run it a second time. ⌘/ shows them all.
import { poly, shell } from './core.js';

const extra = [];
// A key with no command of its own (⌘1 to ⌘9). `run` returns false when it did not apply.
export function bind(spec, run) { for (const parsed of shell.parseKey(spec)) extra.push({ parsed, run }); }

// In the app, the keys it keeps for itself are left to it: zoom and full screen. ⌘W is the page's where it closes a
// tab, as every other key of the menu bar is, so that the menu does not run `tab.close` again (one ⌘W left to the
// menu would close two tabs); where it closes none, the key goes on to the menu, which closes the window.
const APP_KEYS = shell.parseKey('⌘=, ⇧⌘=, ⌘-, ⌘0, ⌃⌘F');
const EDITABLE = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]';
// A text field, a terminal or an editor keeps its own undo and redo: there ⌘Z and ⇧⌘Z belong to the field, never the
// app's last action.
const FIELD_KEYS = shell.parseKey('⌘Z, ⇧⌘Z');
// Where two commands share a key (⌘L: the composer, or a line in a file tab; ⌘F: a focused terminal's find, or the
// chat's; ⌘L, ⌘F, ⌘[ and ⌘]: a browser tab's), the one for the focused region goes first; a command that does not
// apply returns false and the next is tried. The regions are the right panel and every tab of the middle except "Chat":
// a terminal's tab (including its find bar), a file's, a diff's, an output's, or a browser's.
const WORKBENCH = /^(?:file|terminal|browser)\.|^view\.(?:files|review)$/;
const TOOL_PLACE = '#panel-right, .tab-body:not([data-kind="chat"])';
// A user-customized shortcut takes precedence over a default shortcut bound to the same key.
const ownerFirst = command => Number(command.key === command.defaultKey);
function candidates(event) {
  const inPanel = Boolean(document.activeElement?.closest?.(TOOL_PLACE));
  const matching = poly.commands.list().filter(command => shell.parseKey(command.key).some(parsed => shell.matchesKey(parsed, event)));
  matching.sort((a, b) => (ownerFirst(a) - ownerFirst(b)) || (Number(WORKBENCH.test(a.id) !== inPanel) - Number(WORKBENCH.test(b.id) !== inPanel)));
  return [...matching.map(command => () => poly.commands.run(command.id)), ...extra.filter(item => shell.matchesKey(item.parsed, event)).map(item => item.run)];
}
// Every modal dialog mounts directly on `document.body` (`hand.js`, `palette.js`, `history.js`, `final-files/pane.js`),
// so scanning body children avoids walking the full conversation DOM on every keystroke.
function hasOpenDialog() {
  for (const n of document.body.children) if (n.localName === 'dialog' && n.open) return true;
  return false;
}
function onKey(event) {
  if (event.defaultPrevented || event.isComposing) return;
  // A modal dialog (a confirmation, the palette) keeps its keys to itself.
  if (hasOpenDialog()) return;
  // A function key types nothing, so a field never keeps it: a command given F5 runs from a field as from anywhere.
  const plain = !event.metaKey && !event.ctrlKey && !event.altKey && !/^F\d{1,2}$/.test(event.key);
  // Shift+Escape (Clear all unreads) passes through text fields, matching Codex desktop.
  if (plain && !(event.shiftKey && event.key === 'Escape') && event.target?.closest?.(EDITABLE)) return;
  if (event.target?.closest?.(EDITABLE) && FIELD_KEYS.some(parsed => shell.matchesKey(parsed, event))) return;
  if (poly.app.native && APP_KEYS.some(parsed => shell.matchesKey(parsed, event))) return;
  for (const run of candidates(event)) {
    let result;
    try { result = run(); } catch (error) { shell.fail(error); result = true; }
    if (result !== false) { event.preventDefault(); return; }
  }
}

// The sheet of ⌘/, a dialog: its body loads on first opening (`final-frame/hand.js` `showKeys`).
const showKeys = () => import('./final-frame/hand.js').then(module => module.showKeys());

// Sync menu bar shortcuts: the active keys of commands with menu items, excluding Close and Find's three (which keep
// the app's own). Each is `{ key, modifiers }` in the app's format, or null when unbound or unrepresentable;
// unregistered commands are omitted and keep the app's default. All menu commands, including sidebar navigation and
// New General Chat, are sent in one message.
const MENU_COMMANDS = ['settings.open', 'chat.new', 'chat.standalone', 'project.add', 'project.new-folder', 'project.import', 'terminal.new', 'terminal.split', 'view.sidebar',
  'view.right', 'view.bottom', 'view.status-bar', 'terminal.toggle', 'view.activity', 'view.history', 'view.review', 'view.files', 'view.checks',
  'tab.prev', 'tab.next', 'palette.open', 'shortcuts.open', 'nav.back', 'nav.forward', 'chat.prev', 'chat.next', 'tab.new', 'tab.reopen', 'tab.close-others',
  'doc.zoom-in', 'doc.zoom-out', 'doc.zoom-reset', 'window.reload'];
const CODE_KEYS = { Backquote: '`', BracketLeft: '[', BracketRight: ']', Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', Backslash: '\\', Minus: '-', Equal: '=' };
const NAMED_KEYS = { Enter: 'return', Tab: 'tab', ' ': 'space', Escape: 'escape', Backspace: 'delete', ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
function menuKey(spec) {
  const [parsed] = shell.parseKey(spec);
  if (!parsed) return null;
  let key = null;
  if (parsed.code?.startsWith('Key')) key = parsed.code.slice(3).toLowerCase();
  else if (parsed.code?.startsWith('Digit')) key = parsed.code.slice(5);
  else if (parsed.code) key = CODE_KEYS[parsed.code] || null;
  else if (NAMED_KEYS[parsed.key]) key = NAMED_KEYS[parsed.key];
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
  Promise.resolve().then(() => handler.postMessage({ keys, off })).catch(error => console.error('The menu bar did not take its keys:', error));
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
  if (mouseNav(event) && event.isTrusted && !hasOpenDialog()) poly.commands.run(event.button === 3 ? 'nav.back' : 'nav.forward');
}

export function mount() {
  document.addEventListener('keydown', onKey);
  window.addEventListener('mousedown', mouseNav, true);
  window.addEventListener('auxclick', mouseNav, true);
  window.addEventListener('mouseup', mouseNavUp, true);
  poly.commands.register('shortcuts.open', { title: 'Keyboard Shortcuts', key: '⌘/', run: () => showKeys() });
  poly.on('keys', sendMenuKeys);
}
