// Files: the chat's folder as a tree in the right panel, followed by each other folder of the project as its own root;
// find in files (Names or Contents, one at a time) and ⌘P to find a file by name across those folders (the chat's
// first); the CLIs' own folders of skills and generated images (`cliFolders`, `server/explorer.ts`) under a folded
// "Agent folders" row; New file, New folder, Rename, Copy, Paste, Duplicate, Move to Trash, and Download from a remote
// machine in the tree's menus; drag-to-move and Finder drop; changed files tinted with Changes' colours; and a middle
// tab for each open file (single click opens a preview tab). Text files open for editing and warn if changed on disk
// while holding unsaved edits (Compare, Reload, or Save anyway); images and PDFs render natively (images zoom on
// pinch). Any file can open, inside the project or outside; each chat keeps its own file tabs.
import { shell } from './core.js';

const trim = value => String(value || '').replace(/\\/g, '/').replace(/\/+$/, '');
// A path inside `root`, relative to it, or null, by `kit.relative`'s rule (`workbench.js`): no empty part, no `.` or `..`.
export function within(root, value) {
  if (!root || !value.startsWith(`${root}/`)) return null;
  const rest = value.slice(root.length + 1);
  if (!rest || rest.endsWith('/') || rest.split('/').some(part => !part || part === '.' || part === '..')) return null;
  return rest;
}
// The project's folders other than the one the chat works in, in the user's configured order: for a chat in its own
// worktree, every folder except the primary that the worktree belongs to; otherwise every folder except the chat's.
// Missing folders are skipped.
export function otherFolders(poly, folder) {
  const chat = poly.state.chat && poly.state.chat.id === poly.state.chatId ? poly.state.chat : null;
  return (poly.state.project?.folders || []).filter(item => item.available !== false && trim(item.path) !== folder && !(chat?.worktree && item.primary));
}

// Files' implementation (`final-files/pane.js`) and stylesheet (`final-files/files.css`) load lazily on first use:
// showing the tab, opening a file, ⌘P, Find in files, or restoring a chat with open file tabs. Until then the panel
// lists the tab, as `checks.js` lists Checks, and every shortcut is registered.
let implementation = null;
let loadedModule = null;
function load() {
  implementation ||= Promise.all([import('./final-files/pane.js'), new Promise((resolve, reject) => {
    const sheet = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: './final-files/files.css' });
    sheet.addEventListener('load', resolve);
    sheet.addEventListener('error', () => { sheet.remove(); reject(new Error('Files could not load its style sheet.')); });
    document.head.append(sheet);
  })]).then(([module]) => { loadedModule = module; return module; }).catch(error => { implementation = null; throw error; });
  return implementation;
}

// Each chat's Files instance (the active one and each chat tab beside it, `shell.js` `makeChatTab`) registers its save
// handler here so a single call saves every file with unsaved edits across all open chats (`saveAll`). A Files
// instance whose module has not loaded yet has no open tabs and nothing to save.
const savers = new Set();
const panes = new Set();
function acrossPanes(preferred, fn) {
  if (preferred) {
    const first = fn(preferred);
    if (first) return first;
  }
  for (const handle of panes) {
    if (handle === preferred) continue;
    const result = fn(handle);
    if (result) return result;
  }
  return false;
}
// `force`: saved whatever Auto save says, the person's Save at Quit; without it, with Auto save off, nothing is saved and
// every file with edits is answered as not saved (`final-files/pane.js` `saveAll`).
async function saveEverywhere(arg) {
  const force = arg?.force === true;
  const lists = await Promise.all([...savers].map(saver => Promise.resolve().then(() => saver.save({ force })).catch(error => [{ name: '', path: '', why: error?.message || String(error) }])));
  return { unsaved: lists.flat() };
}
// Count and list (name + path) of files with unsaved edits, plus whether Auto save is on, for the app's quit prompt
// ("Saving N files…"); saves nothing.
const countEverywhere = poly => ({
  count: [...savers].reduce((sum, saver) => sum + saver.count(), 0),
  files: [...savers].flatMap(saver => saver.list()),
  autoSave: autoSaveOn(poly),
});
// Reload Window (`workbench.js` `window.reload`; View › Reload Window): Poly's page loaded again, never an edit lost. In
// the app the app settles the files first exactly as its Quit does, then loads the page (`PolyApp.swift` `reloadWindow`).
// In the browser backup the page settles them by the same rule (`UnsavedQuestion.swift` `decide`), by its own count:
// with Auto save off and files with edits, Save, Don't Save or Cancel; else saved as before; any still not on disk named,
// Cancel first. Then the page goes, its guard on edits (`final-files/pane.js` `beforeunload`) not asking again.
let leaving = false;
let settling = false;
export const reloading = () => leaving;
async function reloadPage(poly) {
  if (settling || leaving) return;
  settling = true;
  try {
    const mac = window.webkit?.messageHandlers?.mac;
    if (mac) { await mac.postMessage({ action: 'reloadWindow' }); return; }
    const { files: named, autoSave } = countEverywhere(poly);
    let lost = [];
    if (named.length && !autoSave) {
      const choice = await shell.askToSave(named.map(file => file.name || file.path || 'Untitled'));
      if (!choice) return;
      if (choice === 'save') ({ unsaved: lost } = await saveEverywhere({ force: true }));
    } else ({ unsaved: lost } = await saveEverywhere());
    const words = lost.slice(0, 10).map(file => [file.name || file.path, file.why].filter(Boolean).join(': ')).join('; ');
    const body = `${lost.length === 1 ? 'This file could not be saved. Reloading loses its edits' : `These ${lost.length} files could not be saved. Reloading loses their edits`}: ${words}.`;
    if (lost.length && !(await poly.ui.confirm({ title: 'Reload the window?', body, confirm: 'Reload', danger: true }))) return;
    leaving = true;
    location.reload();
  } finally {
    settling = false;
  }
}
// Auto save: off by default, matching standard IDE conventions (VS Code `files.autoSave`, Orca `editorAutoSave`).
// When enabled, a file saves one second after the last edit. Shared across every chat's Files via Settings › General,
// the file menu, and ⌘K's Toggle Auto Save.
export const autoSaveOn = poly => poly.store.get('files-auto-save', false) === true;
// Where the page's storage keeps New File's untitled documents across a reload and a quit, each under a key of its own:
// its chat's key and its name (`final-files/pane.js` `backUp`, VS Code's hot exit).
export const UNTITLED_STORE = 'files-untitled';
export const untitledKey = (chat, name) => `${UNTITLED_STORE}:${chat}:${name}`;
function setAutoSave(poly, on) {
  poly.store.set('files-auto-save', on);
  for (const saver of savers) saver.autoSave(on);
  return true;
}

export function files(poly, kit) {
  const panel = () => poly.panels.right;
  const seen = new Map();   // Changes' last reading of each folder, for tinting modified files once the tree is drawn
  let pane = null;
  const open = () => load().then(module => (pane ||= module.files(poly, kit, seen)));
  kit.on('git', event => { if (!pane) seen.set(event.folder, event); });
  // Turned on or off in another page (`core.js` `followPage`).
  kit.on('prefs', event => { if (event?.key === 'files-auto-save') pane?.autoSaveChanged(autoSaveOn(poly)); });
  kit.on('route', () => {
    const key = kit.scope()?.key;
    // Files' code arrives where the chat on screen has file tabs to bring back, or untitled documents kept for it.
    if (!pane && key && ((poly.store.get(`workbench.files.${key}`, []) || []).length || poly.store.keys(untitledKey(key, '')).length || loadedModule?.hasKept?.(key))) open().catch(shell.fail);
  });
  panel().add({ id: 'files', title: 'Files', order: 10, command: 'view.files', closable: false, mount: el => { open().then(files => files.mount(el)).catch(shell.fail); } });
  savers.add({
    save: options => (pane ? pane.saveAll(options) : []), count: () => (pane ? pane.unsavedCount() : 0), list: () => (pane ? pane.unsavedList() : []),
    autoSave: on => pane?.autoSaveChanged(on),
  });
  const ownHandle = {
    togglePreview: focusedOnly => (pane ? pane.togglePreview(focusedOnly) : false),
    zoomTarget: options => (pane ? pane.zoomTarget(options) : null),
  };
  panes.add(ownHandle);
  return {
    // Every file with unsaved edits, in every chat's Files, saved: `{ unsaved: [{ name, path, why }] }`, what is still
    // not on disk (the page's `files.save-all`, which the app sends at Quit and the window's close).
    saveAll: saveEverywhere,
    // `{ count, files, autoSave }`: how many of them there are now, which, and whether Auto save is on (`files.unsaved`).
    unsaved: () => countEverywhere(poly),
    // The page loaded again, its files settled first (`reloadPage`).
    reload: () => reloadPage(poly).catch(shell.fail),
    // Auto save set (`on`), or turned over: Settings › General, the file's menu, ⌘K's Toggle Auto Save.
    setAutoSave: on => setAutoSave(poly, typeof on === 'boolean' ? on : !autoSaveOn(poly)),
    // This chat's file tabs whose close would ask about their edits, by name, and that question answered for them all
    // (core.js `closeChatTab`: a chat beside the middle's closed).
    unsavedFiles: () => (pane ? pane.unsavedFiles() : []),
    settleUnsaved: choice => (pane ? pane.settleUnsaved(choice) : true),
    openFile: (...args) => open().then(files => files.openFile(...args)).catch(shell.fail),
    openFolder: (...args) => open().then(files => files.openFolder(...args)).catch(shell.fail),
    // The open tab a path let go on the panes brings there, or null (`final-files/pane.js` `openTabOf`); none before the
    // pane's code has come, when no file tab is open.
    openTabOf: path => (pane ? pane.openTabOf(path) : null),
    // New File: an untitled document in a tab (`final-files/pane.js` `newFile`), in `{ pane }` when given.
    newFile: (...args) => open().then(files => files.newFile(...args)).catch(shell.fail),
    saveAs: (...args) => (pane ? pane.saveAs(...args) : false),
    saveActive: (...args) => (pane ? pane.saveActive(...args) : false),
    quickOpen: (...args) => open().then(files => files.quickOpen(...args)).catch(shell.fail),
    // A file's or folder's menu where it is named elsewhere (a changed file, a link): a promise of its items, null if invalid.
    fileMenu: (...args) => open().then(files => files.fileMenu(...args)),
    folderMenu: (...args) => open().then(files => files.folderMenu(...args)),
    show: () => open().then(files => files.show()).catch(shell.fail),
    findInFiles: () => open().then(files => files.findInFiles()).catch(shell.fail),
    // ⌘L answers at once: with no file tab yet, it belongs to the composer.
    gotoLine: () => (pane ? pane.gotoLine() : false),
    togglePreview: () => acrossPanes(ownHandle, handle => handle.togglePreview(true)) || acrossPanes(ownHandle, handle => handle.togglePreview(false)),
    // A zoom key's document of every chat's Files on screen: the focused one, else the one last used (`zoomTarget`),
    // this chat's first among equals.
    zoomDoc: (step, options = {}) => {
      let best = null;
      for (const handle of new Set([ownHandle, ...panes])) {
        const target = handle.zoomTarget(options);
        if (target && (!best || target.at > best.at)) best = target;
      }
      return best ? best.run(step) : false;
    },
  };
}

// ---- File-type icons ------------------------------------------------------------------------------------------------
// One 16 px glyph by file type, tinted with its language colour: code `</>`, data and configuration `{ }`, text and
// documents lines, images a frame, lock files a lock, Git files a branch, folders a folder, and anything else a plain
// page. Colours follow language conventions (TypeScript blue, Python, Rust orange, etc.), darkened on light surfaces.
const GLYPHS = {
  code: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5M10 12l-2 2 2 2M14 12l2 2-2 2',
  data: 'M9 4H8a2 2 0 0 0-2 2v3.5L4.5 12 6 14.5V18a2 2 0 0 0 2 2h1M15 4h1a2 2 0 0 1 2 2v3.5l1.5 2.5-1.5 2.5V18a2 2 0 0 1-2 2h-1',
  text: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5M9 13h6M9 16.5h4',
  image: 'M5 4h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1zM4 16l5-5 4 4 3-3 4 4M15 9h.01',
  lock: 'M7 11V8a5 5 0 0 1 10 0v3M6 11h12a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1z',
  git: 'M6 7v10M18 8v1a5 5 0 0 1-5 5H6M8 5a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM8 19a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM20 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0z',
  shell: 'M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zM7 10l3 2-3 2M12 15h5',
  folder: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  file: 'M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8zM14 3v5h5',
};
const BY_EXTENSION = {
  ts: ['code', '#3178c6'], tsx: ['code', '#3178c6'], mts: ['code', '#3178c6'], cts: ['code', '#3178c6'],
  js: ['code', '#c9a227'], jsx: ['code', '#c9a227'], mjs: ['code', '#c9a227'], cjs: ['code', '#c9a227'],
  py: ['code', '#3776ab'], rs: ['code', '#ce5a1e'], go: ['code', '#00a7d0'], rb: ['code', '#cc342d'], java: ['code', '#d2691e'],
  kt: ['code', '#7f52ff'], swift: ['code', '#f05138'], c: ['code', '#5c7fbf'], h: ['code', '#5c7fbf'], cc: ['code', '#5c7fbf'],
  cpp: ['code', '#5c7fbf'], hpp: ['code', '#5c7fbf'], m: ['code', '#5c7fbf'], cs: ['code', '#68217a'], php: ['code', '#777bb3'],
  lua: ['code', '#4a6fd8'], dart: ['code', '#0175c2'], scala: ['code', '#dc322f'], ex: ['code', '#6e4a7e'], exs: ['code', '#6e4a7e'],
  html: ['code', '#e34c26'], htm: ['code', '#e34c26'], vue: ['code', '#41b883'], svelte: ['code', '#ff3e00'],
  css: ['code', '#663399'], scss: ['code', '#c6538c'], less: ['code', '#1d365d'], sql: ['code', '#e38c00'],
  sh: ['shell', '#4eaa25'], bash: ['shell', '#4eaa25'], zsh: ['shell', '#4eaa25'], fish: ['shell', '#4eaa25'], ps1: ['shell', '#5391fe'],
  json: ['data', '#c9a227'], jsonc: ['data', '#c9a227'], json5: ['data', '#c9a227'], yaml: ['data', '#cb171e'], yml: ['data', '#cb171e'],
  toml: ['data', '#9c4221'], xml: ['data', '#e37933'], plist: ['data', '#8e8e93'], ini: ['data', '#8e8e93'], env: ['data', '#8e8e93'],
  csv: ['data', '#1f8f4e'], tsv: ['data', '#1f8f4e'],
  md: ['text', '#3d8fd1'], mdx: ['text', '#3d8fd1'], markdown: ['text', '#3d8fd1'], txt: ['text', null], rst: ['text', null],
  pdf: ['text', '#d9381e'], log: ['text', null],
  png: ['image', '#a259ff'], jpg: ['image', '#a259ff'], jpeg: ['image', '#a259ff'], gif: ['image', '#a259ff'], webp: ['image', '#a259ff'],
  svg: ['image', '#ffb13b'], ico: ['image', '#a259ff'], bmp: ['image', '#a259ff'], avif: ['image', '#a259ff'], heic: ['image', '#a259ff'],
  lock: ['lock', null],
};
const BY_NAME = {
  'package-lock.json': ['lock', null], 'yarn.lock': ['lock', null], 'pnpm-lock.yaml': ['lock', null], 'cargo.lock': ['lock', null], 'bun.lockb': ['lock', null],
  '.gitignore': ['git', '#f05033'], '.gitattributes': ['git', '#f05033'], '.gitmodules': ['git', '#f05033'],
  dockerfile: ['data', '#2496ed'], makefile: ['shell', '#6d8086'], license: ['text', null], 'readme.md': ['text', '#3d8fd1'],
};
const SVG_NS = 'http://www.w3.org/2000/svg';
export function fileIcon(name, kind = 'file') {
  const lower = String(name || '').toLowerCase();
  const extension = lower.includes('.') ? lower.slice(lower.lastIndexOf('.') + 1) : '';
  const [glyph, colour] = kind === 'directory' ? ['folder', null]
    : (Object.hasOwn(BY_NAME, lower) ? BY_NAME[lower] : null)
      || (lower.startsWith('.env') ? ['data', '#8e8e93'] : (Object.hasOwn(BY_EXTENSION, extension) ? BY_EXTENSION[extension] : null))
      || ['file', null];
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', `icon file-icon file-icon-${glyph}`);
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', GLYPHS[glyph]);
  svg.append(path);
  if (colour) svg.style.setProperty('color', colour);
  return svg;
}
