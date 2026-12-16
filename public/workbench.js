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
  mountCompare(poly, kit);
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
  // ⇧⌘V toggles preview/source for dual-mode files (Markdown, SVG, CSV/TSV, HTML) and toggles back from a file's browser tab.
  poly.commands.register('file.toggle-preview', { title: 'Toggle File Preview', key: '⇧⌘V', run: () => {
    const activeEl = document.activeElement;
    if (!document.hasFocus() && poly.browser?.togglePreview?.()) return true;
    if (activeEl?.closest?.('.browser-page') && poly.browser?.togglePreview?.()) return true;
    const frontId = poly.tabs.active();
    const frontTab = frontId ? poly.tabs.list().find(item => item.id === frontId && item.shown) : null;
    if (frontTab?.kind === 'browser' && !activeEl?.closest?.('.wb-doc') && poly.browser?.togglePreview?.()) return true;
    return tree.togglePreview();
  } });
  // In-document zoom (⌃= / ⌃- / ⌃0) scales only the active document/viewer/browser/folder tab without zooming app chrome.
  function zoomActiveDoc(step) {
    // When a native browser sub-WebView holds first responder (e.g. menu command while browsing), zoom it first.
    if (!document.hasFocus() && poly.browser?.zoom?.(step)) return true;
    const activeEl = document.activeElement;
    if (activeEl?.closest?.('.wb-term, .xterm, [data-kind="terminal"]')) return false;
    if (activeEl?.closest?.('.browser-page')) return Boolean(poly.browser?.zoom?.(step));
    if (activeEl?.closest?.('.wb-doc')) {
      return Boolean(zoomCustomTarget(poly, step, { focusedOnly: true }) || tree.zoomDoc(step, { focusedOnly: true }));
    }
    // From a chat's message box the keys reach the document on screen, as ⇧⌘V does (no ⌃ key types there); any other
    // field keeps them.
    if (!activeEl?.closest?.('.composer') && activeEl?.closest?.('input, textarea, select, [contenteditable=""], [contenteditable="true"]')) return false;
    const frontId = poly.tabs.active();
    const frontTab = frontId ? poly.tabs.list().find(item => item.id === frontId && item.shown) : null;
    if (frontTab?.kind === 'terminal') return false;
    if (frontTab?.kind === 'browser') return Boolean(poly.browser?.zoom?.(step));
    if (frontTab?.kind === 'file') {
      return Boolean(zoomCustomTarget(poly, step, { tabId: frontId }) || tree.zoomDoc(step, { tabId: frontId }));
    }
    if (tree.zoomDoc(step)) return true;
    if (zoomCustomTarget(poly, step)) return true;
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
    // Catching up after a gap can skip an entire file-change step. Refresh open files and Git as at turn end.
    const gap = records[0]?.seq > seen.seq + 1;
    const changed = [];
    for (let index = records.length - 1; index >= 0 && records[index].seq > seen.seq; index -= 1) {
      const record = records[index];
      if (record.type === 'step' && record.kind === 'file-change') for (const file of record.files || []) changed.push(file.to || file.path);
    }
    seen.seq = Math.max(seen.seq, last);
    if (!gap && changed.length) kit.emit('changed', changed);
    const running = chat.status === 'running';
    if (gap || (seen.running && !running)) kit.emit('disk');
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
      value = value.replace(/(\.html?)\/+$/i, '$1');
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

// ---- Shared image stage & custom document zoom registry ---------------------------------------------------------------
// Standalone document tabs mounted outside `final-files/pane.js` (e.g. conversation image tabs in
// `final-conversation/later.js`) register here so ⌃= / ⌃- / ⌃0 (`zoomActiveDoc`) targets them identically.
const customZoomTargets = new Set();
let customTouchSeq = 0;

export function registerZoomTarget(poly, tabId, el, run) {
  const entry = { poly, tabId, el, run, touched: ++customTouchSeq };
  customZoomTargets.add(entry);
  const onUse = () => { entry.touched = ++customTouchSeq; };
  el.addEventListener('focusin', onUse);
  el.addEventListener('pointerdown', onUse, true);
  return () => {
    el.removeEventListener('focusin', onUse);
    el.removeEventListener('pointerdown', onUse, true);
    customZoomTargets.delete(entry);
  };
}

function zoomCustomTarget(poly, step, { focusedOnly = false, tabId = null } = {}) {
  const shown = entry => entry.el.isConnected && entry.poly.tabs.isShown(entry.tabId);
  if (focusedOnly) {
    const activeEl = document.activeElement;
    if (!activeEl) return false;
    for (const entry of customZoomTargets) {
      if (shown(entry) && entry.el.contains(activeEl)) return Boolean(entry.run(step));
    }
    return false;
  }
  if (tabId) {
    for (const entry of customZoomTargets) {
      if (entry.poly === poly && entry.tabId === tabId && shown(entry)) return Boolean(entry.run(step));
    }
    for (const entry of customZoomTargets) {
      if (entry.tabId === tabId && shown(entry)) return Boolean(entry.run(step));
    }
    return false;
  }
  let best = null;
  for (const entry of customZoomTargets) {
    if (!shown(entry)) continue;
    if (!best || entry.touched > best.touched || (entry.touched === best.touched && entry.poly === poly)) best = entry;
  }
  return best ? Boolean(best.run(step)) : false;
}

// Copy an `<img>` as PNG to the system clipboard. Passes the PNG promise directly into `ClipboardItem` synchronously
// inside the caller's user gesture so Safari/WebKit (`WKWebView`) preserves clipboard authorization.
export function copyImage(image) {
  const png = (async () => {
    if (!image || !image.naturalWidth || !image.naturalHeight) throw new Error('Could not copy image.');
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Could not copy image.');
    context.drawImage(image, 0, 0);
    return await new Promise((resolve, reject) =>
      canvas.toBlob(blob => (blob ? resolve(blob) : reject(new Error('Could not copy image.'))), 'image/png'));
  })();
  return navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
}

// Reusable macOS Preview / VS Code style image stage used by Files images, SVG previews (`final-files/pane.js`), and
// conversation attachment images (`final-conversation/later.js`): real `overflow: auto` layout sizing for native
// trackpad/wheel scrolling and clamping, click-and-drag panning when overflowing, pointer-anchored pinch & Ctrl/⌘+wheel
// zoom (25%–1600%), double-click Fit ↔ 100%/200% toggle, and arrow-key panning.
const IMAGE_ZOOM_MIN = 0.25;
const IMAGE_ZOOM_MAX = 16;
const IMAGE_ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6, 8, 12, 16];

export function createImageStage(box, image, { onChange = null } = {}) {
  let loaded = false;
  let mode = 'fit';
  let scale = 1;
  let fallbackBase = null;
  let gestureBase = null;
  let drag = null;
  const ac = new AbortController();
  const { signal } = ac;

  image.draggable = false;
  box.tabIndex = -1;

  const availSize = () => {
    const style = getComputedStyle(box);
    const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
    const padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
    return {
      w: Math.max(1, box.clientWidth - padX),
      h: Math.max(1, box.clientHeight - padY),
    };
  };

  const baseSize = () => {
    const avail = availSize();
    const hasNatural = image.naturalWidth > 0 && image.naturalHeight > 0;
    if (mode === 'fit' && box.clientWidth > 0 && box.clientHeight > 0) {
      // ViewBox-only / percentage-sized SVGs upscale beyond their CSS default-object-size natural dimensions in Fit;
      // capture their fitted size as the zoom base so zooming in expands rather than shrinking to 150px/300px.
      const upscaled = !hasNatural || image.clientWidth > image.naturalWidth + 1 || image.clientHeight > image.naturalHeight + 1;
      if (upscaled) {
        fallbackBase = {
          w: image.clientWidth > 0 ? image.clientWidth : avail.w,
          h: image.clientHeight > 0 ? image.clientHeight : avail.h,
        };
        return fallbackBase;
      }
      fallbackBase = null;
    }
    if (fallbackBase) return fallbackBase;
    return hasNatural ? { w: image.naturalWidth, h: image.naturalHeight } : avail;
  };

  const fitScale = () => {
    if (!loaded || box.clientWidth <= 0 || box.clientHeight <= 0) return 1;
    const base = baseSize();
    const avail = availSize();
    return Math.min(1, avail.w / base.w, avail.h / base.h);
  };

  const currentScale = () => (mode === 'fit' ? fitScale() : scale);
  const isPannable = () => loaded && (box.scrollWidth > box.clientWidth + 1 || box.scrollHeight > box.clientHeight + 1);

  const syncPannable = () => {
    const canPan = isPannable();
    box.classList.toggle('wb-image-pannable', canPan);
    if (!canPan) box.classList.remove('wb-dragging');
  };

  const readState = () => {
    const eff = currentScale();
    const minBound = Math.min(IMAGE_ZOOM_MIN, fitScale());
    return {
      loaded,
      mode,
      pct: Math.max(1, Math.round(eff * 100)),
      canZoomOut: loaded && eff > minBound + 0.005,
      canZoomIn: loaded && eff < IMAGE_ZOOM_MAX - 0.005,
    };
  };

  const notify = () => { onChange?.(readState()); };

  function setFit() {
    mode = 'fit';
    fallbackBase = null;
    box.classList.remove('wb-image-zoomed');
    image.style.width = '';
    image.style.height = '';
    box.scrollLeft = 0;
    box.scrollTop = 0;
    scale = fitScale();
    syncPannable();
    notify();
  }

  function zoomAt(wanted, clientX = null, clientY = null) {
    if (!loaded) return;
    const fit = fitScale();
    const minBound = Math.min(IMAGE_ZOOM_MIN, fit);
    const clamped = Math.min(IMAGE_ZOOM_MAX, Math.max(minBound, wanted));
    if (fit < IMAGE_ZOOM_MIN && clamped <= fit + 0.001) {
      setFit();
      return;
    }
    const boxRect = box.getBoundingClientRect();
    const imgRect = image.getBoundingClientRect();
    const viewX = clientX != null ? clientX - boxRect.left : box.clientWidth / 2;
    const viewY = clientY != null ? clientY - boxRect.top : box.clientHeight / 2;
    const u = imgRect.width > 0 ? (boxRect.left + viewX - imgRect.left) / imgRect.width : 0.5;
    const v = imgRect.height > 0 ? (boxRect.top + viewY - imgRect.top) / imgRect.height : 0.5;

    const base = baseSize();
    mode = 'zoom';
    scale = clamped;
    box.classList.add('wb-image-zoomed');
    image.style.width = `${Math.max(1, Math.round(base.w * scale))}px`;
    image.style.height = `${Math.max(1, Math.round(base.h * scale))}px`;

    const nextBoxRect = box.getBoundingClientRect();
    const nextImgRect = image.getBoundingClientRect();
    const anchorNowX = nextImgRect.left + u * nextImgRect.width;
    const anchorNowY = nextImgRect.top + v * nextImgRect.height;
    const targetX = nextBoxRect.left + viewX;
    const targetY = nextBoxRect.top + viewY;
    box.scrollLeft = Math.max(0, Math.round(box.scrollLeft + anchorNowX - targetX));
    box.scrollTop = Math.max(0, Math.round(box.scrollTop + anchorNowY - targetY));

    syncPannable();
    notify();
  }

  function step(dir) {
    if (!loaded) return false;
    if (dir === 0) {
      setFit();
      return true;
    }
    const now = currentScale();
    if (dir > 0) {
      const target = IMAGE_ZOOM_STEPS.find(item => item > now + 0.005) ?? IMAGE_ZOOM_MAX;
      zoomAt(target);
      return true;
    }
    const fit = fitScale();
    const prev = [...IMAGE_ZOOM_STEPS].reverse().find(item => item < now - 0.005);
    if (prev !== undefined) zoomAt(prev);
    else if (fit < IMAGE_ZOOM_MIN - 0.005 && now > fit + 0.005) setFit();
    else zoomAt(Math.min(IMAGE_ZOOM_MIN, fit));
    return true;
  }

  function toggleActual() {
    if (!loaded) return;
    if (mode === 'zoom' && Math.abs(scale - 1) < 0.005) setFit();
    else if (mode === 'fit' && fitScale() >= 0.995) setFit();
    else zoomAt(1);
  }

  function refresh() {
    if (!loaded) {
      syncPannable();
      notify();
      return;
    }
    if (mode === 'fit') {
      fallbackBase = null;
      box.classList.remove('wb-image-zoomed');
      image.style.width = '';
      image.style.height = '';
      scale = fitScale();
    } else {
      const base = baseSize();
      box.classList.add('wb-image-zoomed');
      image.style.width = `${Math.max(1, Math.round(base.w * scale))}px`;
      image.style.height = `${Math.max(1, Math.round(base.h * scale))}px`;
    }
    syncPannable();
    notify();
  }

  const markLoaded = () => {
    loaded = true;
    fallbackBase = null;
    refresh();
  };

  image.addEventListener('load', markLoaded, { signal });
  image.addEventListener('error', () => {
    loaded = false;
    fallbackBase = null;
    mode = 'fit';
    scale = 1;
    box.classList.remove('wb-image-zoomed', 'wb-image-pannable', 'wb-dragging');
    image.style.width = '';
    image.style.height = '';
    notify();
  }, { signal });

  image.addEventListener('dblclick', event => {
    if (!loaded) return;
    event.preventDefault();
    const fit = fitScale();
    if (mode === 'fit' || Math.abs(scale - fit) < 0.01) {
      zoomAt(fit >= 0.99 ? 2 : 1, event.clientX, event.clientY);
    } else {
      setFit();
    }
  }, { signal });

  // Plain wheel / 2-finger trackpad scroll is never intercepted so native scroll & macOS inertia always work.
  box.addEventListener('wheel', event => {
    if (!loaded || (!event.ctrlKey && !event.metaKey) || gestureBase !== null) return;
    event.preventDefault();
    zoomAt(currentScale() * Math.exp(-event.deltaY * 0.01), event.clientX, event.clientY);
  }, { passive: false, signal });

  const gesturePoint = event => {
    const cx = Number.isFinite(event.clientX) && (event.clientX || event.clientY) ? event.clientX : null;
    const cy = cx !== null && Number.isFinite(event.clientY) ? event.clientY : null;
    return [cx, cy];
  };
  box.addEventListener('gesturestart', event => {
    if (!loaded) return;
    event.preventDefault();
    gestureBase = currentScale();
  }, { signal });
  box.addEventListener('gesturechange', event => {
    if (!loaded || gestureBase === null) return;
    event.preventDefault();
    const [cx, cy] = gesturePoint(event);
    zoomAt(gestureBase * event.scale, cx, cy);
  }, { signal });
  box.addEventListener('gestureend', event => {
    if (gestureBase !== null) event.preventDefault();
    gestureBase = null;
  }, { signal });

  box.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !loaded) return;
    if (event.target !== box && event.target !== image) return;
    const rect = box.getBoundingClientRect();
    // Leave native scrollbar clicks alone so dragging the scrollbar thumb never triggers pan-drag.
    if (event.clientX >= rect.left + box.clientLeft + box.clientWidth || event.clientY >= rect.top + box.clientTop + box.clientHeight) return;
    box.focus({ preventScroll: true });
    if (!isPannable()) return;
    drag = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      scrollLeft: box.scrollLeft,
      scrollTop: box.scrollTop,
      active: false,
    };
  }, { signal });

  box.addEventListener('pointermove', event => {
    if (!drag || drag.id !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!drag.active) {
      if (Math.hypot(dx, dy) < 4) return;
      drag.active = true;
      try { box.setPointerCapture?.(event.pointerId); } catch { /* synthetic or ended pointer */ }
      box.classList.add('wb-dragging');
    }
    box.scrollLeft = drag.scrollLeft - dx;
    box.scrollTop = drag.scrollTop - dy;
  }, { signal });

  const endDrag = event => {
    if (!drag || drag.id !== event.pointerId) return;
    if (drag.active) {
      try { if (box.hasPointerCapture?.(event.pointerId)) box.releasePointerCapture(event.pointerId); } catch { /* already released */ }
      box.classList.remove('wb-dragging');
    }
    drag = null;
  };
  window.addEventListener('pointerup', endDrag, { signal });
  window.addEventListener('pointercancel', endDrag, { signal });

  box.addEventListener('keydown', event => {
    if (!loaded || event.metaKey || event.ctrlKey || event.altKey) return;
    const amount = event.shiftKey ? 180 : 60;
    let dx = 0;
    let dy = 0;
    if (event.key === 'ArrowLeft') dx = -amount;
    else if (event.key === 'ArrowRight') dx = amount;
    else if (event.key === 'ArrowUp') dy = -amount;
    else if (event.key === 'ArrowDown') dy = amount;
    else return;
    if (!isPannable()) return;
    event.preventDefault();
    const smooth = !event.repeat && !matchMedia('(prefers-reduced-motion: reduce)').matches;
    box.scrollBy({ left: dx, top: dy, behavior: smooth ? 'smooth' : 'auto' });
  }, { signal });

  const resizeObserver = new ResizeObserver(() => {
    if (!loaded) return;
    if (mode === 'fit') refresh();
    else syncPannable();
  });
  resizeObserver.observe(box);

  if (image.complete && image.naturalWidth > 0) markLoaded();
  else notify();

  return {
    step,
    fit: () => { if (loaded) setFit(); },
    toggleActual,
    refresh,
    state: readState,
    pct: () => readState().pct,
    dispose() {
      ac.abort();
      resizeObserver.disconnect();
      box.classList.remove('wb-image-zoomed', 'wb-image-pannable', 'wb-dragging');
      image.style.width = '';
      image.style.height = '';
    },
  };
}
