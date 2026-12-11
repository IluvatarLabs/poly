// The workbench: the chat's terminals, files, diffs, and outputs as tabs of the middle panes (`poly.tabs`), and Changes,
// Files, and Checks in the right panel, which holds the chat's tools. It mounts into the page shell through `poly`
// (core.js) and sets `poly.workbench` for the rest of the page: a file path in a reply opens a tab, "Edited n files"
// opens Review at Last turn, a project's action runs in a new terminal tab, and a pane's + opens a terminal or a file in
// that pane.
import { terminals } from './terminals.js';
import { files } from './files.js';
import { review } from './review.js';
import { checks } from './checks.js';
import { portsPanel } from './ports.js';
import { mountCompare } from './final-conversation/compare.js';

// Capture-phase Ctrl+=/Ctrl++/Ctrl+-/Ctrl+0 listener installed once for the window so in-document zoom works even
// inside CodeMirror/inputs without double-firing across side-by-side chat tabs, while leaving terminals untouched.
let zoomKeyBound = false;
const ZOOM_KEYS = {
  Equal: 'doc.zoom-in',
  NumpadAdd: 'doc.zoom-in',
  Minus: 'doc.zoom-out',
  NumpadSubtract: 'doc.zoom-out',
  Digit0: 'doc.zoom-reset',
  Numpad0: 'doc.zoom-reset',
};
function bindDocZoomKeys(poly) {
  if (zoomKeyBound) return;
  zoomKeyBound = true;
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing) return;
    if (!event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.shiftKey && event.code !== 'Equal' && event.code !== 'NumpadAdd') return;
    const id = ZOOM_KEYS[event.code];
    if (!id) return;
    if (event.target?.closest?.('.wb-term, .xterm, [data-kind="terminal"]')) return;
    for (const n of document.body.children) if (n.localName === 'dialog' && n.open) return;
    const cmd = poly.commands.list().find(item => item.id === id);
    if (cmd && cmd.key !== cmd.defaultKey) return;
    if (poly.commands.run(id) !== false) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, true);
}

export function mount(poly) {
  const kit = toolkit(poly);
  mountCompare(poly);
  const shells = terminals(poly, kit);
  // The panel's tabs in order: Changes, Files, Checks (Brief is added by the chat's mount, after this one).
  const changes = review(poly, kit);
  const tree = files(poly, kit);
  const check = checks(poly, kit);
  // Right-panel Agents and Ports tabs, each loaded lazily on first view. Project worktrees live in the left sidebar's
  // By worktree view and Settings › Worktrees rather than duplicating a panel tab here.
  poly.panels.right.add({ id: 'agents', title: 'Agents', order: 20, command: 'view.agents', closable: false,
    mount: el => import('./final-frame/agents.js').then(module => module.agents(poly, el)) });
  poly.panels.right.add({ id: 'ports', title: 'Ports', order: 60, command: 'view.ports', closable: false, mount: el => portsPanel(poly, el) });
  poly.commands.register('view.agents', { title: 'Agents', run: () => { poly.panels.right.open('agents'); return true; } });
  // Ports keyboard shortcut (⇧⌘I), beside Files' ⇧⌘E and Changes' ⌃⇧G.
  poly.commands.register('view.ports', { title: 'Ports', key: '⇧⌘I', run: () => { poly.panels.right.open('ports'); return true; } });
  // The Agents tab says how many of the chat's sub-agents and tasks run now, as Claude Code's footer keeps "← 2 agents".
  const agentCount = () => {
    const chat = poly.state.chat && poly.state.chat.id === poly.state.chatId ? poly.state.chat : null;
    const live = (chat?.background || []).filter(task => task.state === 'running' || task.state === 'waiting').length;
    const waiting = (chat?.background || []).some(task => task.state === 'waiting');
    poly.panels.right.badge('agents', live ? { text: live, tone: waiting ? 'warn' : 'busy' } : null);
  };
  poly.on('chat', agentCount);
  poly.on('route', agentCount);
  kit.openFile = tree.openFile;
  kit.openFolder = tree.openFolder;
  poly.workbench = {
    // `pane`: the pane whose + asked; `folder`: one of the project's folders; both passed on as given.
    openFile: (path, options = {}) => tree.openFile(path, options),
    openFolder: (path, options = {}) => tree.openFolder(path, options),
    // The open tab a path from Files let go on the panes brings there, or null: what the drop's mark asks (core.js
    // `openRecordOf`, `dropTargetAt`).
    openTabOf: path => tree.openTabOf(path),
    newFile: (options = {}) => tree.newFile(options),
    saveAs: (options = {}) => tree.saveAs(options),
    review: (options = {}) => changes.show(options),
    terminal: (options = {}) => shells.create(options),
    quickOpen: (options = {}) => tree.quickOpen(options),
    // A file's context menu wherever it is named (a changed file, a link in a reply, a step, the Brief): Open, Open
    // with, Reveal in Finder, Copy path, and the rest of Files' menu; returns a promise of the items, or null if the
    // path is not a file Poly opens. `options`: `{ line, folder }`, as `openFile` takes them.
    fileMenu: (path, options = {}) => tree.fileMenu(path, options),
    folderMenu: (path, options = {}) => tree.folderMenu(path, options),
    // A chat beside the middle's closing asks about its unsaved files once (core.js `closeChatTab`).
    unsavedFiles: () => tree.unsavedFiles(),
    settleUnsaved: choice => tree.settleUnsaved(choice),
  };
  // Menu bar commands and keyboard shortcuts. ⌃` takes `{ focus }` from ⌘J's Toggle Terminals.
  poly.commands.register('terminal.toggle', { title: 'Terminal', key: '⌃`', run: arg => shells.toggle(arg || {}) });
  poly.commands.register('terminal.new', { title: 'New Terminal', key: '⌃⇧`', run: () => shells.create() });
  poly.commands.register('terminal.split', { title: 'Split Terminal', run: arg => shells.split(arg || {}) });
  poly.commands.register('view.files', { title: 'Files', key: '⇧⌘E', run: () => tree.show() });
  poly.commands.register('view.review', { title: 'Changes', key: '⌃⇧G', run: () => changes.open() });
  // View › Checks (no shortcut); `show` answers false where the chat's folder is not a repository.
  poly.commands.register('view.checks', { title: 'Checks', run: () => check.show() });
  poly.commands.register('file.find', { title: 'Search Files', key: '⌘P', run: () => tree.quickOpen() });
  // New File: an untitled document on ⌥⌘N (since ⌘N is New Chat); `{ pane }`, the pane whose + or empty middle asked,
  // opens it there. Does nothing where no project folder is on screen to save it in.
  poly.commands.register('file.new', { title: 'New File', key: '⌥⌘N', run: arg => (kit.scope() ? tree.newFile(arg && typeof arg === 'object' ? arg : {}) : false) });
  poly.commands.register('file.save', { title: 'Save', key: '⌘S', run: () => tree.saveActive() });
  poly.commands.register('file.save-as', { title: 'Save As…', key: '⇧⌘S', run: () => tree.saveAs() });
  // Internal app command (unlisted, no title): saves every file with unsaved edits before Quit or window close,
  // answering the app with any files that could not be saved (`files.js` `saveAll`).
  // `{ force: true }` saves even with Auto save off (the user's Save at Quit, `files.js` `saveEverywhere`).
  poly.commands.register('files.save-all', { answers: true, run: arg => tree.saveAll(arg) });
  // Reports how many files would be saved now (`{ count }`) for the app's "Saving N files…" status; saves nothing.
  poly.commands.register('files.unsaved', { answers: true, run: () => tree.unsaved() });
  // Poly's page loaded again, its files settled first as Quit settles them (`files.js` `reloadPage`): ⌘K's Reload Window
  // and the Mac app's View › Reload Window, where Orca's and Codex's View menus keep Reload, as VS Code's ⌘K has it.
  poly.commands.register('window.reload', { title: 'Reload Window', run: () => { tree.reload(); return true; } });
  // Auto save on and off, for every chat's Files (`files.js` `autoSaveOn`); `arg` true or false sets it, else turns it over.
  poly.commands.register('files.auto-save', { title: 'Toggle Auto Save', run: arg => tree.setAutoSave(arg) });
  poly.commands.register('file.find-in-files', { title: 'Find in Files', run: () => tree.findInFiles() });
  poly.commands.register('file.copy-working-folder', { title: 'Copy Working Folder', key: '⇧⌘C', run: () => {
    const folder = kit.scope()?.folder;
    if (!folder) return false;
    navigator.clipboard.writeText(folder).then(() => poly.ui.toast('Copied'), error => poly.ui.toast(error.message));
    return true;
  } });
  // ⌘L is shared with the composer: in a focused editor CodeMirror takes it (`editor.js`); elsewhere in a front file tab
  // this handles it; anywhere else it returns false so the composer's command takes it.
  poly.commands.register('file.goto-line', { title: 'Go to Line', key: '⌘L', run: () => tree.gotoLine() });
  // ⇧⌘V toggles preview/source for dual-mode files (Markdown, SVG, CSV/TSV) or opens local HTML in the browser.
  poly.commands.register('file.toggle-preview', { title: 'Toggle File Preview', key: '⇧⌘V', run: () => tree.togglePreview() });
  // In-document zoom (⌃= / ⌃- / ⌃0) scales only the active document/viewer/browser/folder tab without zooming app chrome.
  function zoomActiveDoc(step) {
    // When a native browser sub-WebView holds first responder (e.g. menu command while browsing), zoom it first.
    if (!document.hasFocus() && poly.browser?.zoom?.(step)) return true;
    const activeEl = document.activeElement;
    if (activeEl?.closest?.('.wb-term, .xterm, [data-kind="terminal"]')) return false;
    if (activeEl?.closest?.('.browser-page')) return Boolean(poly.browser?.zoom?.(step));
    if (activeEl?.closest?.('.wb-doc')) return Boolean(tree.zoomDoc(step, { focusedOnly: true }));
    // From a chat's message box the keys reach the document on screen, as ⇧⌘V does (no ⌃ key types there); any other
    // field keeps them.
    if (!activeEl?.closest?.('.composer') && activeEl?.closest?.('input, textarea, select, [contenteditable=""], [contenteditable="true"]')) return false;
    const frontId = poly.tabs.active();
    const frontTab = frontId ? poly.tabs.list().find(item => item.id === frontId && item.shown) : null;
    if (frontTab?.kind === 'terminal') return false;
    if (frontTab?.kind === 'browser') return Boolean(poly.browser?.zoom?.(step));
    if (frontTab?.kind === 'file') return Boolean(tree.zoomDoc(step, { tabId: frontId }));
    if (tree.zoomDoc(step)) return true;
    if (poly.browser?.zoom?.(step)) return true;
    return false;
  }
  poly.commands.register('doc.zoom-in', { title: 'Zoom Document In', key: '⌃=, ⌃⇧=', run: () => zoomActiveDoc(1) });
  poly.commands.register('doc.zoom-out', { title: 'Zoom Document Out', key: '⌃-', run: () => zoomActiveDoc(-1) });
  poly.commands.register('doc.zoom-reset', { title: 'Reset Document Zoom', key: '⌃0', run: () => zoomActiveDoc(0) });
  bindDocZoomKeys(poly);

  // What the page's events mean here: another chat on screen; files on disk that a step of the chat changed; the end
  // of a turn; the window coming to the front. Review and the file tabs refresh only on these events.
  let seen = { chat: undefined, ready: false, running: false, seq: 0 };
  const watch = () => {
    const id = poly.state.chatId || null;
    const chat = poly.state.chat && poly.state.chat.id === id ? poly.state.chat : null;
    const records = chat ? poly.state.records || [] : [];
    const last = records.length ? records[records.length - 1].seq : 0;
    if (id !== seen.chat) seen = { chat: id, ready: false, running: false, seq: 0 };
    if (!chat) return;
    if (!seen.ready) { seen = { chat: id, ready: true, running: chat.status === 'running', seq: last }; return; }
    const changed = [];
    for (let index = records.length - 1; index >= 0 && records[index].seq > seen.seq; index -= 1) {
      const record = records[index];
      if (record.type === 'step' && record.kind === 'file-change') for (const file of record.files || []) changed.push(file.to || file.path);
    }
    seen.seq = Math.max(seen.seq, last);
    if (changed.length) kit.emit('changed', changed);
    const running = chat.status === 'running';
    if (seen.running && !running) kit.emit('disk');
    seen.running = running;
  };
  poly.on('route', () => { watch(); kit.emit('route'); });
  poly.on('chat', watch);
  window.addEventListener('focus', () => kit.emit('disk'));
  watch();
  kit.emit('route');
}

// What the workbench's four files share: elements, icons, the folder on screen and the address of a request for it.
function toolkit(poly) {
  const listeners = new Map();
  const make = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  };
  // The page's own icons (`poly.ui.icon`, core.js), consistent glyph, size, and stroke everywhere.
  const icon = poly.ui.icon;
  const button = (text, className, run) => {
    const node = make('button', className, text);
    node.type = 'button';
    node.addEventListener('click', run);
    return node;
  };
  const iconButton = (name, label, run) => {
    const node = button(null, 'icon-btn', run);
    node.title = label;
    node.setAttribute('aria-label', label.replace(/\s*\(.*\)$/, ''));
    node.append(icon(name));
    return node;
  };
  const trim = value => String(value || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const base = value => trim(value).split('/').pop() || '';

  const kit = {
    make, icon, button, iconButton, base,
    openFile: null,
    on(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    emit(type, value) {
      for (const fn of listeners.get(type) || []) {
        try { fn(value); } catch (error) { console.error(error); }
      }
    },
    // The chat on screen, else the project on screen: what Files, Git, and `/api/open` work in (`?chatId=` resolves to
    // that chat's folder, `?projectId=` to the project's).
    scope() {
      const id = poly.state.chatId || null;
      const project = poly.state.project || null;
      const chat = poly.state.chat && poly.state.chat.id === id ? poly.state.chat : null;
      if (id) {
        const folder = trim(chat?.cwd || project?.path || '');
        return { key: `chat:${id}`, param: ['chatId', id], folder, name: base(folder) || project?.name || '' };
      }
      if (project) return { key: `project:${project.id}`, param: ['projectId', project.id], folder: trim(project.path), name: project.name || base(project.path) };
      return null;
    },
    api(path, params = {}, scope = kit.scope()) {
      const query = new URLSearchParams();
      for (const [name, value] of Object.entries(params)) if (value !== undefined && value !== null && value !== false && value !== '') query.set(name, String(value));
      if (scope) query.set(scope.param[0], scope.param[1]);
      const text = query.toString();
      return text ? `${path}?${text}` : path;
    },
    // A path as the file requests take it: relative to the folder on screen. An absolute path inside the chat's folder or
    // its project's is made relative to it; anything outside returns null.
    relative(input) {
      let value = String(input || '').trim().replace(/\\/g, '/');
      if (/^file:/i.test(value)) {
        try { value = decodeURIComponent(new URL(value).pathname); } catch { return null; }
      }
      if (!value) return null;
      if (value.startsWith('/')) {
        const scope = kit.scope();
        const roots = [scope?.folder, trim(poly.state.project?.path)].filter(Boolean);
        const root = roots.find(folder => value === folder || value.startsWith(`${folder}/`));
        if (!root || value === root) return null;
        value = value.slice(root.length + 1);
      }
      while (value.startsWith('./')) value = value.slice(2);
      if (!value || value.endsWith('/') || value.split('/').some(part => !part || part === '.' || part === '..')) return null;
      return value;
    },
    absolute(relative) {
      const folder = kit.scope()?.folder;
      return folder ? `${folder}/${relative}` : relative;
    },
  };
  return kit;
}
