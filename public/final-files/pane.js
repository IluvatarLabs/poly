// Files implementation: the right-panel Files tab and middle file tabs, loaded lazily by `files.js` on first use.
import { createEditor, EDITOR_LANGUAGES, languageFor, lineDiff } from '../editor.js';
import { within, otherFolders, fileIcon, autoSaveOn, UNTITLED_STORE, untitledKey, reloading } from '../files.js';
import { shell, poly as page } from '../core.js';
import { copyImage, createImageStage } from '../workbench.js';

let jsonTreeModule = null;
const loadJsonTree = () => (jsonTreeModule ||= import('./json-tree.js').catch(error => { jsonTreeModule = null; throw error; }));

const IMAGE = /\.(?:png|jpe?g|gif|webp|bmp|ico|avif)$/i;
const SVG = /\.svg$/i;
const CSV = /\.(?:csv|tsv)$/i;
const TSV = /\.tsv$/i;
const JSON_FILE = /\.(?:json|jsonl|ndjson)$/i;
const JSONL = /\.(?:jsonl|ndjson)$/i;
const PDF = /\.pdf$/i;
const HTML = /\.html?$/i;
const MEDIA = /\.(?:mp3|wav|ogg|oga|ogv|mp4|m4v|m4a|mov|webm)$/i;
// Markdown, SVG, CSV/TSV, and JSON/JSONL files support dual-mode preview/source views (`view`).
const MARKDOWN = /\.(?:md|markdown|mdx)$/i;
const CSV_AUTO_BYTES = 2 * 1024 * 1024;
const CSV_MAX_ROWS = 5000;
const JSON_MAX_BYTES = 2 * 1024 * 1024;
const DOC_ZOOM_MIN = 50;
const DOC_ZOOM_MAX = 300;
const DOC_ZOOM_STEP = 10;
// When each document or Folder Browser tab was last focused, clicked (it or its tab) or opened by the person, counted
// across every chat's Files, so that a zoom key from outside any of them reaches the one last used (`zoomTarget`).
let touches = 0;
const touch = item => { item.touched = ++touches; };
// Shared across all mounted chat scopes so promoting a side-pane chat to the main pane preserves its unsaved file
// buffers and untitled documents; only the first mounted pane reports/flushes these maps to `files.js` (`ownsShared`).
const unsaved = new Map();
const untitledKept = new Map();
const mountedPanes = new Set();
export const hasKept = key => Boolean(key && untitledKept.has(key));

// Encode SVG XML text safely as a base64 data: URL for <img> rendering (CSP & XSS safe; scripts cannot execute in <img>).
function svgDataUrl(text) {
  const bytes = new TextEncoder().encode(String(text || ''));
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:image/svg+xml;base64,${btoa(binary)}`;
}

// RFC-4180 CSV/TSV parser supporting quoted fields, escaped `""`, embedded delimiters/newlines, and CRLF/LF endings.
// Caps retained data rows at `maxRows` (+ 1 header row) so huge tables never freeze the UI.
function parseDelimited(raw, delimiter = ',', maxRows = CSV_MAX_ROWS) {
  const text = String(raw || '').replace(/^\ufeff/, '');
  if (!text) return { rows: [], truncated: false, cols: 0 };
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let truncated = false;
  const limit = maxRows + 1;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 1; }
        else inQuotes = false;
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field.length === 0) { inQuotes = true; continue; }
    if (ch === delimiter) { row.push(field); field = ''; continue; }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field);
      field = '';
      if (rows.length >= limit) { truncated = true; row = []; break; }
      rows.push(row);
      row = [];
      continue;
    }
    field += ch;
  }
  if (!truncated && (field.length > 0 || row.length > 0)) {
    row.push(field);
    if (rows.length >= limit) truncated = true;
    else rows.push(row);
  }
  const cols = rows.reduce((max, item) => Math.max(max, item.length), 0);
  return { rows, truncated, cols };
}
const extensionOf = path => {
  const name = String(path || '').split('/').pop().toLowerCase();
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1) : '';
};
const languageExt = id => EDITOR_LANGUAGES.find(item => item.id === id)?.ext || 'txt';
// Delay before auto-saving after the last keystroke (matches VS Code's `files.autoSaveDelay` default).
const SAVE_AFTER = 1000;
// Changed filenames take the colour matching their Git status letter in Changes (`review.js` `STATE`).
const GIT_STATE = { M: 'modified', A: 'added', R: 'renamed', C: 'copied', T: 'modified', U: 'conflict', '?': 'added' };

const trim = value => String(value || '').replace(/\\/g, '/').replace(/\/+$/, '');

// New File's documents (VS Code's `untitledTextEditorService.ts` `doCreate`): each named "Untitled-N", the first N from 1
// that no untitled document of the window holds, in any chat's Files, open, kept with a chat off screen or by the storage.
const untitledNames = new Set();
function takeUntitledName() {
  const kept = new Set(page.store.keys(`${UNTITLED_STORE}:`).map(key => key.slice(key.lastIndexOf(':') + 1)));
  let number = 1;
  while (untitledNames.has(`Untitled-${number}`) || kept.has(`Untitled-${number}`)) number += 1;
  const name = `Untitled-${number}`;
  untitledNames.add(name);
  return name;
}
// What Quit says of an untitled document with text: it is not saved, since only the person can name it (`saveAs`).
const UNTITLED_WHY = 'It has no name yet.';

// ---- Hot exit: untitled documents kept across a reload and a quit ------------------------------------------------------
// VS Code's `files.hotExit`, "onExit" on the desktop by default (`files.contribution.ts`): at Quit and at a reload every
// untitled editor is backed up and comes back where it stood, its text as it was, and nothing is asked of it
// (`electron-browser/workingCopyBackupTracker.ts` `shouldBackupBeforeShutdown`); a backup is written a second after the
// last edit (`DEFAULT_BACKUP_SCHEDULE_DELAYS`), one file for each editor. Here the page's own storage keeps them, as it
// keeps the tabs and the composer's drafts: each document under a key of its own (`untitledKey`: its chat's key and its
// name, its text the value), which only the page that has the document open writes or removes, so that another tab of
// the backup, or another chat, never writes over it (`files` `backUp`).
const BACKUP_AFTER = 1000;

export function files(poly, kit, seen) {
  const { make, iconButton, button } = kit;
  const panel = () => poly.panels.right;
  const size = bytes => (bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : bytes >= 1024 ? `${Math.round(bytes / 1024)} KB` : `${bytes} B`);
  // A media file's length as a player shows it: "1:05", "1:02:05".
  const clock = seconds => {
    const whole = Math.round(seconds), hours = Math.floor(whole / 3600), minutes = Math.floor(whole / 60) % 60, rest = String(whole % 60).padStart(2, '0');
    return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`;
  };
  // Text files stream as raw bytes (not wrapped in JSON) with metadata in response headers: `mtime` and `hash` for
  // optimistic concurrency on save, and detected encoding for decoding here. A leading BOM is stripped and tracked as
  // `bom` so saves preserve it without showing a stray character in the editor. `text()` reads and decodes the bytes
  // lazily so callers inspecting headers skip decoding. Because the engine detects encoding from the file header,
  // invalid UTF-8 bytes decode lossily and are flagged `lossy` so the file opens read-only (`readOnlyOf`) and never
  // overwrites undecodable bytes with U+FFFD. If browser memory fails (`RangeError`), display an inline error (`failed`).
  const memoryWords = bytes => `This file${bytes ? ` (${size(bytes)})` : ''} is too large for Poly to hold in memory.`;
  const memory = (error, bytes) => (error instanceof RangeError ? Object.assign(new Error(memoryWords(bytes)), { memory: true }) : error);
  async function readFile(address, signal = null) {
    const response = await poly.raw(address, signal ? { signal } : {});
    const header = name => response.headers.get(name);
    const encoding = (header('X-Poly-Encoding') || 'utf-8').toLowerCase();
    const file = {
      mtime: Number(header('X-Poly-Mtime')), hash: header('X-Poly-Hash') || null, encoding, size: Number(header('Content-Length')) || 0,
      lossy: false,
      bom: false,
      async text() {
        const decoder = new TextDecoder(encoding);
        let bytes;
        try { bytes = await response.arrayBuffer(); } catch (error) { throw memory(error, file.size); }
        file.size = bytes.byteLength;
        const [a, b, c] = new Uint8Array(bytes, 0, Math.min(3, bytes.byteLength));
        file.bom = encoding === 'utf-8' ? a === 0xef && b === 0xbb && c === 0xbf : encoding === 'utf-16le' ? a === 0xff && b === 0xfe : encoding === 'utf-16be' ? a === 0xfe && b === 0xff : false;
        if (encoding === 'utf-8') {
          try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch (error) {
            if (!(error instanceof TypeError)) throw memory(error, file.size);
            file.lossy = true;
          }
        }
        try { return decoder.decode(bytes); } catch (error) { throw memory(error, file.size); }
      },
    };
    return file;
  }
  // Why a file read is shown and never saved, in its foot's words, or null: read in another encoding than UTF-8, which
  // `/api/files/write` does not write, or holding bytes that are not UTF-8.
  const readOnlyOf = file => (file.lossy ? 'not valid UTF-8' : file.encoding !== 'utf-8' ? file.encoding : null);
  // A place is a file or folder of the chat's folder (`folder` null), of another folder of the project, or of a CLI's own
  // folder (`folder`, its path).
  const refOf = place => (place.folder ? `${place.folder}/${place.path}` : place.path);
  const listKey = (folder, path) => `${folder || ''}\n${path}`;
  const parentOf = path => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
  // Files outside project and CLI folders are addressed by full path (absolute or `~/`), accepted by all Files endpoints
  // (`server/explorer.ts` `resolveInside`).
  const isAbsolute = value => /^~?\//.test(String(value || ''));
  const stripHtmlSlash = value => String(value || '').replace(/(\.html?)\/+$/i, '$1');
  const cleanAbsolute = value => isAbsolute(value) && !value.endsWith('/') && value.replace(/^~?\//, '').split('/').every(part => part && part !== '.' && part !== '..');
  // `a/b/../c` as `a/c`, for a reply's `../` path read against the chat's folder; null where it climbs above the root.
  function resolveDots(value) {
    const head = value.startsWith('~/') ? '~' : '';
    const parts = [];
    for (const part of value.slice(head ? 2 : 1).split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') { if (!parts.length) return null; parts.pop(); } else parts.push(part);
    }
    return `${head}/${parts.join('/')}`;
  }

  // ---- Path resolution across project folders ---------------------------------------------------------------------------
  function normalize(input) {
    let value = String(input || '').trim().replace(/\\/g, '/');
    if (/^file:/i.test(value)) {
      try { value = decodeURIComponent(new URL(value).pathname); } catch { return ''; }
    }
    return stripHtmlSlash(value);
  }
  // The project's folder that holds an absolute path, the deepest where two do; a kept tab of another folder by it.
  const holder = value => (poly.state.project?.folders || []).map(item => trim(item.path)).filter(root => within(root, value)).sort((a, b) => b.length - a.length)[0] || null;
  const keptPlace = value => { const folder = holder(value); return folder ? { folder, path: within(folder, value) } : null; };
  // The other folder that holds an absolute path: none where the chat's own folder holds it.
  function otherPlace(value) {
    const folder = holder(value);
    const scope = kit.scope();
    if (!folder || (scope && within(scope.folder, value) && folder.length <= scope.folder.length)) return null;
    if (!otherFolders(poly, scope?.folder || '').some(item => trim(item.path) === folder)) return null;
    return { folder, path: within(folder, value) };
  }
  // The CLIs' own folders on the chat's machine (`/api/files/cli-folders`), read for each chat on screen and again on
  // Refresh: the tree lists them after the project's, and a path in one opens as a path of the project does.
  let cli = { key: null, folders: [], loading: false, error: null };
  async function readCli() {
    const scope = kit.scope(), key = scope?.key || null;
    if (poly.state.remoteSession?.remote === true) {
      cli = { key, folders: [], loading: false, error: null };
      return;
    }
    // The chat's last reading stands while it is read again, so that Refresh does not take its rows away meanwhile.
    const reading = cli = { key, folders: cli.key === key ? cli.folders : [], loading: Boolean(scope), error: null };
    if (!scope) return;
    try { reading.folders = await poly.get(kit.api('/api/files/cli-folders', {}, scope)); } catch (error) { reading.folders = []; reading.error = error.message; }
    reading.loading = false;
    if (reading === cli && visible) render();
  }
  const cliFolders = () => (cli.key === kit.scope()?.key ? cli.folders : []);
  // A CLI's own folder; its single files (`kind: 'file'`, `CLAUDE.md`, `settings.json` …) open by their whole path.
  const cliRoots = () => cliFolders().filter(item => item.kind !== 'file').map(item => item.path);
  function cliPlace(value) {
    const folder = cliRoots().find(root => within(root, value));
    return folder ? { folder, path: within(folder, value) } : null;
  }
  const ofProject = folder => (poly.state.project?.folders || []).some(item => trim(item.path) === folder);
  // Resolve a path relative to `folder` (tree, ⌘P, Find in files) or referenced from a reply/shortcut: check the chat's
  // folder, then secondary project folders, then CLI folders, else open by full path wherever it lives. An unrecognized
  // `folder` (such as a History session's folder) opens by full path the same way.
  function locate(input, folder = null) {
    if (folder && (ofProject(folder) || cliRoots().includes(folder))) {
      const raw = normalize(input);
      const path = within(folder, isAbsolute(raw) ? raw : `${folder}/${raw.replace(/^\/+/, '')}`);
      if (path) return { folder, path };
      if (!isAbsolute(raw)) return null;
    }
    let value = normalize(input);
    if (!value) return null;
    if (folder && !isAbsolute(value)) value = `${trim(folder)}/${value.replace(/^\.\//, '')}`;
    // A reply's `../` path, read against the chat's folder.
    if (!isAbsolute(value) && value.split('/').includes('..')) value = `${kit.scope()?.folder || ''}/${value}`;
    if (isAbsolute(value)) value = resolveDots(value) || '';
    if (value.startsWith('/')) {
      const other = otherPlace(value) || cliPlace(value);
      if (other) return other;
    }
    const path = value.startsWith('~/') ? null : kit.relative(value);
    if (path) return { folder: null, path };
    return cleanAbsolute(value) ? { folder: null, path: value } : null;
  }
  const outside = place => !place.folder && isAbsolute(place.path);

  // ---- Remote machine helpers -------------------------------------------------------------------------------------------
  // Connection display name for a connection id, or null for local.
  function connectionName(id) {
    if (!id) return null;
    return (poly.state.connections || []).find(item => item.id === id)?.name || id;
  }
  // Connection id for a chat, from an explicit override or by looking up the owning project in `poly.state.projects`.
  function connectionOfChat(chatId, explicit = null) {
    if (typeof explicit === 'string' && explicit) return explicit;
    if (!chatId) return null;
    const holder = (poly.state.projects || []).find(project => (project.chats || []).some(chat => chat.id === chatId) || (project.sides || []).some(side => side.id === chatId));
    return holder?.connection || null;
  }
  // Connection id for a scope: foreign scopes carry their own connection; active scopes use the active project's.
  function connectionFor(scope) {
    if (scope?.foreign) return scope.connection || null;
    return poly.state.project?.connection || null;
  }
  // Remote machine display name for a scope, or null when the scope lives on this Mac.
  const remoteNameFor = scope => connectionName(connectionFor(scope));
  // Active project's connection name, or null for this Mac's.
  const machine = () => connectionName(poly.state.project?.connection || null);
  const canOpenTerminalAt = scope => connectionFor(scope) === (poly.state.project?.connection || null);
  const chosenApp = () => String(poly.store.get('open-files-in', '') || '');
  // `POST /api/open` for a path in its folder: specific editor (`-a`), default app, Finder, or remote SSH editor URL
  // built by the engine (e.g., Zed / VS Code).
  // Places opened for a specific chat (such as a History session's tab via `chatId`) keep that chat's scope and machine.
  const openWith = (target, place, app = '') => poly.post(kit.api('/api/open', { folder: place.folder || undefined }, place.scope), { target, path: place.path, ...(app ? { app } : {}) });
  // "Open in {app}" or "Open in default app"; on remote machines only Zed and VS Code support remote window URLs
  // (`remoteEditorAddress`), and other editors appear disabled with a tooltip.
  const remoteEditor = app => { const named = app.split('/').pop().replace(/\.app$/i, ''); return /^zed\b/i.test(named) || /^Visual Studio Code(?: - Insiders)?$/i.test(named); };
  function openIn(place, app = chosenApp()) {
    const label = app ? `Open in ${app.split('/').pop().replace(/\.app$/i, '')}` : 'Open in default app';
    const name = remoteNameFor(place.scope);
    if (name && !remoteEditor(app)) return { label, disabled: true, title: `${app || 'The default app'} can't open files on ${name}` };
    return { label, run: () => openWith('editor', place, app).catch(shell.fail) };
  }
  // "Open with" submenu: default app first, then detected macOS editors (`GET /api/editors`), opening once without
  // changing "Open files in". On remote machines only Zed and VS Code are enabled; others show disabled with a reason.
  // Awaits `readEditors` so the very first menu opened on lazy load never shows only "Default App"; failed fetches show
  // inline and retry next time.
  let editorsFound = [];
  let editorsFailed = null;
  let editorsAsked = null;
  const readEditors = () => (editorsAsked ||= poly.get('/api/editors').then(list => {
    editorsFound = Array.isArray(list) ? list : [];
    editorsFailed = null;
  }, error => {
    editorsFailed = error?.message || String(error);
    editorsAsked = null;
  }));
  readEditors();
  // In the Mac app, "Open with" queries macOS for registered apps for this file (`appsToOpen`, `NSWorkspace`
  // `urlsForApplications(toOpen:)`), default app first, followed by a separator and any detected editors macOS omitted
  // (for example, extensionless files like `Makefile` or `.gitignore`). In the browser backup or on remote hosts, lists
  // detected editors directly. Failed queries show an inline error above the editor list.
  const offered = new Map();
  async function readOffered(place) {
    if (!window.webkit?.messageHandlers?.mac || remoteNameFor(place.scope)) return;
    const whole = pathOf(place);
    try {
      const { mac } = await import('../final-mac/mac.js');
      const apps = await mac('appsToOpen', { path: whole });
      offered.set(whole, Array.isArray(apps) ? apps : []);
    } catch (error) { offered.set(whole, { error: error?.message || String(error) }); }
  }
  const menuReady = place => Promise.all([readEditors(), readOffered(place)]);
  function openWithItem(place) {
    const name = remoteNameFor(place.scope);
    // Checkmark whichever app is currently configured under "Open files in".
    const chosen = chosenApp();
    const choice = (label, app) => (name && !remoteEditor(app)
      ? { label, disabled: true, title: `${app ? label : 'The default app'} can't open files on ${name}` }
      : { label, checked: Boolean(app) && app === chosen, run: () => openWith('editor', place, app).catch(shell.fail) });
    const system = name ? null : offered.get(pathOf(place));
    const apps = editorsFound.filter(editor => editor.kind !== 'terminal');
    if (Array.isArray(system) && system.length) {
      const listed = system.map(app => ({ label: app.default ? `${app.name} (default)` : app.name, checked: app.name === chosen || app.path === chosen, run: () => openWith('editor', place, app.path).catch(shell.fail) }));
      const lead = system[0]?.default ? 1 : 0;
      const named = editor => system.some(app => app.path === editor.app || app.name === editor.name || app.name === editor.app || app.path.endsWith(`/${editor.app}.app`));
      const more = editorsFailed ? [{ label: `The editors could not be listed: ${editorsFailed}`, disabled: true }] : apps.filter(editor => !named(editor)).map(editor => choice(editor.name, editor.app));
      return { label: 'Open with', items: [...listed.slice(0, lead), ...(lead && listed.length > 1 ? ['-'] : []), ...listed.slice(lead), ...(more.length ? ['-', ...more] : [])] };
    }
    const others = editorsFailed ? [{ label: `The editors could not be listed: ${editorsFailed}`, disabled: true }] : apps.map(editor => choice(editor.name, editor.app));
    const unread = system?.error ? [{ label: `The apps macOS offers could not be listed: ${system.error}`, disabled: true }, '-'] : [];
    return { label: 'Open with', items: [...unread, choice('Default app', ''), ...(others.length ? ['-'] : []), ...others] };
  }
  // An HTML file in a browser: Poly's browser tab (`browser.js`, local on this Mac or over SSH via `poly-remote://`),
  // inline HTML preview in the browser backup, or the default browser on this Mac. Pending edits are saved first.
  const parentDir = filePath => {
    const clean = trim(filePath);
    const slash = clean.lastIndexOf('/');
    if (slash < 0) return '';
    return slash === 0 ? '/' : clean.slice(0, slash);
  };
  let lastHtmlOpen = { key: '', at: 0 };
  async function openHtml(place, where) {
    const scope = place.scope || kit.scope();
    const remoteHost = remoteNameFor(scope);
    const file = pathOf(place);
    const dedupeKey = `${where}|${connectionFor(scope) || ''}|${file}`;
    const now = Date.now();
    if (lastHtmlOpen.key === dedupeKey && now - lastHtmlOpen.at < 400) return;
    lastHtmlOpen = { key: dedupeKey, at: now };
    if (where === 'default' && remoteHost) {
      poly.ui.toast('Open in default browser is only available for files on this Mac.');
      return;
    }
    const doc = 'editor' in place ? place : open.find(item => (scope?.foreign
      ? item.foreign && item.scope?.key === scope.key && item.path === place.path
      : !item.foreign && item.ref === refOf(place)));
    if (where === 'tab' && !poly.browser?.available) {
      if (doc?.editor) {
        poly.tabs.front(doc.id);
        view(doc, 'preview', { explicit: true });
      } else {
        openFileForPlace(place, { view: 'preview' });
      }
      return;
    }
    if (doc?.dirty) await save(doc);
    if (doc?.dirty || doc?.conflict) { shell.fail(new Error('Save or resolve this file before opening it in a browser.')); return; }
    try {
      if (where === 'tab') {
        if (remoteHost && scope?.param) {
          let remoteFile = file;
          let singleFileRoot = false;
          if (remoteFile === '~' || remoteFile.startsWith('~/')) {
            const homeListing = await poly.get(kit.api('/api/files', { path: '~' }, scope));
            const remoteHome = trim(homeListing?.folder || homeListing?.path || '');
            if (!remoteHome || !remoteHome.startsWith('/')) throw new Error(`Could not resolve home folder on ${remoteHost}.`);
            remoteFile = remoteFile === '~' ? remoteHome : `${remoteHome}/${remoteFile.slice(2)}`;
            if (parentDir(remoteFile) === remoteHome) singleFileRoot = true;
          }
          const candidateRoot = trim(place.folder || scope.folder || kit.scope()?.folder || '');
          const parent = parentDir(remoteFile);
          const root = singleFileRoot
            ? remoteFile
            : (candidateRoot && within(candidateRoot, remoteFile) ? candidateRoot : (parent === '/' ? remoteFile : parent));
          await poly.browser.open({
            remote: {
              file: remoteFile,
              root,
              scopeParam: scope.param[0],
              scopeValue: scope.param[1],
              folder: place.folder || null,
              connection: connectionFor(scope) || null,
              hostName: remoteHost,
            },
          });
        } else {
          const localCandidate = trim(place.folder || scope?.folder || kit.scope()?.folder || '');
          const localRoot = localCandidate && within(localCandidate, file) ? localCandidate : null;
          await poly.browser.open({ file, root: localRoot });
        }
      } else if (poly.browser?.available) {
        await poly.browser.external({ file });
      } else {
        await openWith('editor', place);
      }
    } catch (error) { shell.fail(error); }
  }
  function openFileForPlace(place, opts = {}) {
    if (place.scope?.foreign) {
      return openFile(place.path, {
        folder: place.scope.folder || undefined,
        chatId: place.scope.param[1],
        connection: place.scope.connection || null,
        ...opts,
      });
    }
    return openFile(place.path, { folder: place.folder || undefined, ...opts });
  }
  function openTerminalAt(dir, scope = null) {
    if (!canOpenTerminalAt(scope)) {
      const targetName = remoteNameFor(scope) || 'this Mac';
      const activeName = machine() || 'this Mac';
      poly.ui.toast(`Can’t open a terminal on ${targetName} from a chat on ${activeName}.`);
      return;
    }
    const clean = trim(dir) || (String(dir || '').startsWith('/') ? '/' : '');
    if (!clean) return;
    const activeFolder = kit.scope()?.folder || '';
    poly.workbench.terminal(activeFolder && clean === activeFolder ? {} : { folder: clean });
  }
  // Direct one-click view actions for dual-mode files (HTML, Markdown, SVG, CSV/TSV, JSON/JSONL), local and remote.
  function viewActions(place, { inTab = false, doc = null } = {}) {
    const target = place.path;
    if (HTML.test(target)) {
      if (inTab) {
        if (!poly.browser?.available && doc?.view === 'preview') {
          return [{ label: 'Edit source', key: '⇧⌘V', run: () => { if (doc?.editor) { poly.tabs.front(doc.id); view(doc, 'source', { explicit: true }); doc.editor.focus(); } else openFileForPlace(place, { view: 'source' }); } }];
        }
        return [{ label: 'View as HTML', key: '⇧⌘V', run: () => openHtml(doc || place, 'tab') }];
      }
      return [
        { label: 'View as HTML', run: () => openHtml(place, 'tab') },
        { label: 'Edit source', run: () => openFileForPlace(place, { view: 'source' }) },
      ];
    }
    if (MARKDOWN.test(target)) {
      if (inTab) {
        if (doc?.view === 'preview') {
          return [{ label: 'Edit source', key: '⇧⌘V', run: () => { chooseMarkdownView('source'); if (doc?.editor) { poly.tabs.front(doc.id); view(doc, 'source', { explicit: true }); doc.editor.focus(); } else openFileForPlace(place, { view: 'source' }); } }];
        }
        return [{ label: 'View Preview', key: '⇧⌘V', run: () => { chooseMarkdownView('preview'); if (doc?.editor) { poly.tabs.front(doc.id); view(doc, 'preview', { explicit: true }); } else openFileForPlace(place, { view: 'preview' }); } }];
      }
      return [
        { label: 'Open as Preview', run: () => openFileForPlace(place, { view: 'preview' }) },
        { label: 'Open as Live', run: () => openFileForPlace(place, { view: 'live' }) },
        { label: 'Edit source', run: () => openFileForPlace(place, { view: 'source' }) },
      ];
    }
    if (SVG.test(target)) {
      if (inTab) {
        if (doc?.view === 'preview') {
          return [{ label: 'Edit source', key: '⇧⌘V', run: () => { if (doc?.editor) { poly.tabs.front(doc.id); view(doc, 'source', { explicit: true }); doc.editor.focus(); } else openFileForPlace(place, { view: 'source' }); } }];
        }
        return [{ label: 'View Preview', key: '⇧⌘V', run: () => { if (doc?.editor) { poly.tabs.front(doc.id); view(doc, 'preview', { explicit: true }); } else openFileForPlace(place, { view: 'preview' }); } }];
      }
      return [
        { label: 'Open as Preview', run: () => openFileForPlace(place, { view: 'preview' }) },
        { label: 'Edit source', run: () => openFileForPlace(place, { view: 'source' }) },
      ];
    }
    if (CSV.test(target)) {
      if (inTab) {
        if (doc?.view === 'preview') {
          return [{ label: 'Edit source', key: '⇧⌘V', run: () => { if (doc?.editor) { poly.tabs.front(doc.id); view(doc, 'source', { explicit: true }); doc.editor.focus(); } else openFileForPlace(place, { view: 'source' }); } }];
        }
        return [{ label: 'View Table', key: '⇧⌘V', run: () => { if (doc?.editor) { poly.tabs.front(doc.id); view(doc, 'preview', { explicit: true }); } else openFileForPlace(place, { view: 'preview' }); } }];
      }
      return [
        { label: 'Open as Table', run: () => openFileForPlace(place, { view: 'preview' }) },
        { label: 'Edit source', run: () => openFileForPlace(place, { view: 'source' }) },
      ];
    }
    if (JSON_FILE.test(target)) {
      if (inTab) {
        if (doc?.view === 'preview') {
          return [{ label: 'Edit source', key: '⇧⌘V', run: () => { if (doc?.editor) { poly.tabs.front(doc.id); view(doc, 'source', { explicit: true }); doc.editor.focus(); } else openFileForPlace(place, { view: 'source' }); } }];
        }
        return [{ label: 'View Tree', key: '⇧⌘V', run: () => { if (doc?.editor) { poly.tabs.front(doc.id); view(doc, 'preview', { explicit: true }); doc.jsonWrap?.focus({ preventScroll: true }); } else openFileForPlace(place, { view: 'preview' }); } }];
      }
      return [
        { label: 'Open as Tree', run: () => openFileForPlace(place, { view: 'preview' }) },
        { label: 'Edit source', run: () => openFileForPlace(place, { view: 'source' }) },
      ];
    }
    return [];
  }
  // Remote machine path string as it appears on that host.
  const pathOf = place => (place.folder
    ? (place.path ? `${place.folder}/${place.path}` : place.folder)
    : isAbsolute(place.path)
      ? place.path
      : (place.scope?.foreign && place.scope.folder)
        ? (place.path ? `${place.scope.folder}/${place.path}` : place.scope.folder)
        : kit.absolute(place.path));
  const copyPath = place => navigator.clipboard.writeText(pathOf(place)).then(() => poly.ui.toast('Copied'), shell.fail);
  // File/folder context menu: direct view actions, Open with, Reveal in Finder (`open -R`), Copy path, and (in the tree)
  // Browse in tab, Open terminal here, New file, New folder, and Rename. Reveal in Finder is disabled for remote files.
  function entryMenu(place, entry = null, { inTab = false, doc = null, skipViews = false } = {}) {
    const name = remoteNameFor(place.scope);
    const file = !entry || entry.kind === 'file';
    // Grouped cleanly: open/reveal actions first, then copy actions.
    const opening = [
      // Folders in the tree can open directly in a middle Folder Browser tab or terminal.
      ...(!file ? [{ label: 'Browse in tab', run: () => openFolder(pathOf(place), { mode: 'tab' }) }] : []),
      ...(file && !skipViews ? viewActions(place, { inTab, doc }) : []),
      openWithItem(place),
      name ? { label: 'Reveal in Finder', disabled: true, title: `On ${name}` } : { label: 'Reveal in Finder', run: () => openWith('finder', place).catch(shell.fail) },
      ...(!file ? [canOpenTerminalAt(place.scope)
        ? { label: 'Open terminal here', run: () => openTerminalAt(pathOf(place), place.scope) }
        : { label: 'Open terminal here', disabled: true, title: `On ${name || 'another host'}` }] : []),
    ];
    if (file && !name) opening.push({ label: 'Open in terminal editor…', run: async () => {
      try {
        const apps = (await poly.get('/api/editors')).filter(app => app.kind === 'terminal' && ['Terminal', 'iTerm'].includes(app.app));
        poly.ui.menu(document.activeElement, apps.length ? apps.map(app => ({ label: app.name, run: () => poly.post(kit.api('/api/files/terminal-editor', { folder: place.folder }, place.scope), { path: place.path, app: app.app }).catch(shell.fail) })) : [{ label: 'No supported terminal found', disabled: true }]);
      } catch (error) { shell.fail(error); }
    } });
    // Show "Open in GitHub" only when Changes' last reading detected a GitHub remote for this folder.
    if (file && !outside(place) && githubs.get(place.folder || kit.scope()?.folder) === true) opening.push({ label: 'Open on GitHub', run: async () => {
      try {
        const answer = await poly.get(kit.api('/api/files/github', { path: place.path, folder: place.folder }));
        await poly.open('browser', { url: answer.url });
      } catch (error) { shell.fail(error); }
    } });
    // Download a remote file or folder to this Mac's Downloads folder (`remotes.download` via `scp`).
    if (name) opening.push({ label: 'Download', run: () => download(place) });
    const copying = [
      // Copy path submenu (relative, absolute, filename); files outside the project copy their full path directly.
      outside(place) ? { label: 'Copy path', run: () => copyPath(place) } : { label: 'Copy path', items: [
        { label: 'Absolute path', run: () => copyPath(place) },
        { label: 'Relative to project', run: () => navigator.clipboard.writeText(place.path).catch(shell.fail) },
        { label: 'Relative to repo', run: async () => {
          try { const answer = await poly.get(kit.api('/api/files/repository-path', { path: place.path, folder: place.folder }, place.scope)); await navigator.clipboard.writeText(answer.path); } catch (error) { shell.fail(error); }
        } },
      ] },
    ];
    if (file) copying.push({ label: 'Copy file contents', run: async () => {
      try {
        const doc = open.find(doc => !doc.untitled && doc.path === place.path && doc.folder === place.folder && (!place.scope || doc.scope === place.scope));
        const text = doc?.editor ? doc.editor.text() : await (await readFile(kit.api('/api/files/read', { path: place.path, folder: place.folder }, place.scope))).text();
        await navigator.clipboard.writeText(text);
      } catch (error) { shell.fail(error); }
    } });
    const items = [...opening, '-', ...copying];
    // A CLI's single file (its `CLAUDE.md`, `settings.json` …) stands alone: nothing is made, copied or removed beside it.
    if (entry && !(entry.top && entry.kind === 'file')) {
      const parent = entry.kind === 'directory' ? entry.path : parentOf(entry.path);
      items.push('-', { label: 'New file', run: () => edit('file', place.folder, parent) }, { label: 'New folder', run: () => edit('folder', place.folder, parent) });
      // Scope Find in files to this folder.
      if (entry.kind === 'directory') items.push('-', { label: 'Find in folder…', run: () => findIn(place.folder, entry.path) });
      // Explorer file operations: Copy, Paste, Duplicate, Rename, Move to Trash with standard shortcuts.
      items.push('-',
        ...(!entry.top ? [{ label: 'Copy', key: '⌘C', run: () => copyEntry(place, entry) }] : []),
        { label: 'Paste', key: '⌘V', disabled: !copied, run: () => paste(place.folder, parent) },
        ...(!entry.top ? [{ label: 'Duplicate', run: () => duplicate(place, entry) }] : []));
      if (!entry.top) items.push('-', { label: 'Rename', run: () => edit('rename', place.folder, parentOf(entry.path), entry) },
        { label: 'Move to Trash', key: '⌘⌫', danger: true, run: () => trash(place, entry) });
    }
    return items;
  }
  // ---- File operations: Copy, Paste, Duplicate, Move to Trash, Download, drag-move, and Finder drops --------------------
  // What Copy took: its place on its machine, pasted by its whole path into a folder of the tree (`/api/files/import`,
  // a free "name copy.ext" where the name is taken, as VS Code pastes and Finder duplicates).
  let copied = null;
  function copyEntry(place, entry) {
    const scope = place.scope || kit.scope();
    const absPath = pathOf({ ...place, scope });
    copied = { ...place, scope, absPath, connection: connectionFor(scope) || null, name: entry.name, kind: entry.kind };
    navigator.clipboard?.writeText(absPath).catch(() => {});
  }
  // The listings that show a folder, read again after it changed.
  function changedIn(folder, dir) {
    tree.lists.delete(listKey(folder, dir));
    render();
  }
  async function bringIn(folder, dir, sources) {
    try {
      const answer = await poly.post(kit.api('/api/files/import', { folder: folder || undefined }), { paths: sources, to: dir });
      tree.open.add(listKey(folder, dir));
      changedIn(folder, dir);
      return answer.paths || [];
    } catch (error) { shell.fail(error); return []; }
  }
  function paste(folder, dir) {
    if (copied) bringIn(folder, dir, [copied.absPath || pathOf(copied)]);
  }
  async function duplicate(place, entry) {
    try {
      await poly.post(kit.api('/api/files/copy', { folder: place.folder || undefined }), { path: place.path });
      changedIn(place.folder, parentOf(entry.path));
    } catch (error) { shell.fail(error); }
  }
  // Orca's Delete (`FileExplorer.tsx`, `useFileDeletion`): to the Trash at once, no question, as VS Code's Move to Trash
  // asks none that Finder can put back; where no Trash takes it, Orca's question for deleting it for good.
  async function trash(place, entry) {
    const moving = open.filter(doc => !doc.untitled && doc.folder === place.folder && (doc.path === place.path || doc.path.startsWith(`${place.path}/`)));
    const where = kit.api('/api/files/trash', { folder: place.folder || undefined });
    try {
      let answer = await poly.post(where, { path: place.path });
      if (!answer?.trashed) {
        const ok = await poly.ui.confirm({ title: `Couldn’t move “${entry.name}” to the Trash. Delete it permanently?`, body: [answer?.reason, 'This cannot be undone.'].filter(Boolean).join(' '), confirm: 'Delete', danger: true });
        if (!ok) return;
        answer = await poly.post(where, { path: place.path, permanent: true });
      }
      for (const doc of moving) { doc.leaving = true; poly.tabs.close(doc.id, { forget: true }); open = open.filter(item => item !== doc); drop(doc); }
      if (moving.length) saveTabs();
      if (copied && copied.folder === place.folder && (copied.path === place.path || copied.path.startsWith(`${place.path}/`))) copied = null;
      changedIn(place.folder, parentOf(entry.path));
    } catch (error) { shell.fail(error); }
  }
  async function download(place) {
    try {
      const answer = await poly.post(kit.api('/api/files/download', { folder: place.folder || undefined }, place.scope), { path: place.path });
      poly.ui.toast(`Downloaded to ${answer.path}`);
    } catch (error) { shell.fail(error); }
  }
  // A move by drag, within one folder of the tree, as a rename to the folder dropped on (`/api/files/rename`); between
  // two of its folders a copy, as Finder copies between disks. The open tabs below it follow, as after a rename.
  async function move(from, folder, dir) {
    const name = from.path.split('/').pop();
    const to = dir ? `${dir}/${name}` : name;
    if (from.folder !== folder) { await bringIn(folder, dir, [pathOf(from)]); return; }
    if (to === from.path || dir === from.path || dir.startsWith(`${from.path}/`)) return;
    const moving = open.filter(doc => !doc.untitled && doc.folder === folder && (doc.path === from.path || doc.path.startsWith(`${from.path}/`)));
    try {
      for (const doc of moving) if (doc.timer || doc.dirty) await save(doc);
      await poly.post(kit.api('/api/files/rename', { folder: folder || undefined }), { path: from.path, to });
      follow(moving, from.path, to);
      tree.open.add(listKey(folder, dir));
      tree.lists = new Map();
        render();
    } catch (error) { shell.fail(error); }
  }
  // Where a drag over the tree lands: the folder under the pointer, a file's folder, or the top of the chat's folder.
  function dropTarget(event) {
    const node = event.target.closest?.('.wb-row[data-key]');
    if (!node) return event.target.closest?.('.wb-tree') && !showingFound() ? { folder: null, dir: '', node: null } : null;
    const [folder, path] = node.dataset.key.split('\n');
    if (node.dataset.cli === 'file' || node.dataset.cli === 'group') return null;
    return { folder: folder || null, dir: node.classList.contains('wb-folder') ? path : parentOf(path), node: node.classList.contains('wb-folder') ? node : null };
  }
  let dragging = null;
  let marked = null;
  const unmark = () => { marked?.classList.remove('wb-drop'); body.classList.remove('wb-drop'); marked = null; };
  // On the tree's body, once it is made (below).
  function takeDrops() {
  for (const type of ['dragenter', 'dragover']) body.addEventListener(type, event => {
    const types = [...(event.dataTransfer?.types || [])];
    const target = dropTarget(event);
    if (!target || (!dragging && !types.includes('Files'))) { unmark(); return; }
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = dragging && (dragging.folder !== target.folder || event.altKey) ? 'copy' : dragging ? 'move' : 'copy';
    const mark = target.node || (target.dir ? null : body);
    if (mark !== marked) { unmark(); marked = mark; mark?.classList.add('wb-drop'); }
  });
  body.addEventListener('dragleave', event => { if (!body.contains(event.relatedTarget)) unmark(); });
  body.addEventListener('drop', async event => {
    const target = dropTarget(event);
    unmark();
    if (!target) return;
    const from = dragging;
    if (!from && ![...(event.dataTransfer?.types || [])].includes('Files')) return;
    event.preventDefault();
    event.stopPropagation();
    if (from) {
      // ⌥ held copies, as Finder's ⌥-drag does.
      if (event.altKey) bringIn(target.folder, target.dir, [pathOf(from)]);
      else move(from, target.folder, target.dir);
      return;
    }
    // Files dropped from Finder via paths supplied by the Mac app; browsers do not expose local paths.
    const sources = await poly.app.droppedPaths().catch(() => []);
    if (!sources.length) { poly.ui.toast('Drop files from Finder in the Poly app'); return; }
    bringIn(target.folder, target.dir, sources);
  });
  }

  // ---- The Files tab --------------------------------------------------------------------------------------------------
  const root = make('div', 'wb-files');
  const bar = make('div', 'wb-bar wb-find');
  const field = make('input', 'input wb-field');
  field.type = 'search';
  field.placeholder = 'Find in files';
  field.setAttribute('aria-label', 'Find in files');
  const option = (text, label) => {
    const node = button(text, 'wb-option', () => { node.setAttribute('aria-pressed', String(node.getAttribute('aria-pressed') !== 'true')); if (field.value.trim()) find(); });
    node.title = label;
    node.setAttribute('aria-pressed', 'false');
    return node;
  };
  const regex = option('.*', 'Use regular expression');
  const exact = option('Aa', 'Match case');
  const refreshButton = iconButton('refresh', 'Refresh', () => refresh());
  // Second search bar row: file-type glob masks ("File types: *.ts") and optional folder scope ("In {folder}", set via
  // the tree's "Find in folder…" menu and cleared by clicking its chip). Both persist across searches; folder scope
  // resets when switching chats.
  const types = make('input', 'input wb-field');
  types.type = 'search';
  types.placeholder = 'File types: *.ts';
  types.setAttribute('aria-label', 'File types');
  types.maxLength = 256;
  types.spellcheck = false;
  types.autocomplete = 'off';
  types.value = poly.store.get('files.search-mask', '');
  // Previously used file-type masks, shown behind a history icon once any exist.
  const previousTypes = iconButton('history', 'Previous file types', () => {
    poly.ui.menu(previousTypes, poly.store.get('files.search-masks', []).map(mask => ({ label: mask, run: () => { types.value = mask; poly.store.set('files.search-mask', mask); if (field.value.trim()) find(); } })));
  });
  const drawPreviousTypes = () => { previousTypes.hidden = !poly.store.get('files.search-masks', []).length; };
  drawPreviousTypes();
  types.addEventListener('input', () => poly.store.set('files.search-mask', types.value));
  let searchIn = null;           // the folder chosen to find in, `{ folder, dir }` (`folder` null for the chat's own)
  const inButton = button(null, 'wb-link wb-in', () => { searchIn = null; drawIn(); if (field.value.trim()) find(); });
  inButton.hidden = true;
  const findScope = make('div', 'wb-find-scope');
  // Query the engine's file/folder search across the active folder and secondary project folders (`GET /api/files/search`:
  // `{ entries: [{ path, kind }], truncated, others: [{ folder, name, entries, truncated, error? }] }`, ranked best-first),
  // up to `limit` per folder. `exact` disables fuzzy matching (`fuzzy=0`) for the tree name filter.
  const searchFiles = (scope, query, kind, limit, exact = false) => poly.get(kit.api('/api/files/search', { query, kind, limit, fuzzy: exact ? 0 : undefined }, scope));
  const FOLDER_MATCHES = 200;
  const chooseFolder = button('Choose folder…', 'wb-link', async () => {
    const scope = kit.scope(); if (!scope) return;
    const dialog = make('dialog', 'wb-quick'); dialog.setAttribute('aria-label', 'Choose search folder');
    const filter = make('input', 'input wb-field'); filter.placeholder = 'Filter folders'; filter.setAttribute('aria-label', 'Filter folders');
    const list = make('div', 'wb-quick-list'); list.append(line('Loading…'));
    dialog.append(filter, list, button('Cancel', 'btn', () => dialog.close()));
    dialog.addEventListener('close', () => dialog.remove()); document.body.append(dialog); dialog.showModal();
    // Query matching directories (`GET /api/files/search`, `kind=directory`) ranked best-first, refreshing as the filter changes.
    let asked = 0, timer = 0;
    const draw = async () => {
      const ticket = ++asked;
      const typed = filter.value.trim();
      let found;
      try { found = await searchFiles(scope, typed, 'directory', FOLDER_MATCHES); } catch (error) { if (ticket === asked) list.replaceChildren(line(error.message)); return; }
      if (ticket !== asked || !dialog.open) return;
      const groups = [{ folder: null, name: scope.name, ...found }, ...(found.others || [])];
      list.replaceChildren(button('All folders', 'wb-row', () => { searchIn = null; drawIn(); dialog.close(); if (field.value.trim()) find(); }));
      for (const group of groups) {
        if (group.error) { list.append(line(`${group.name}: ${group.error}`)); continue; }
        const dirs = (group.entries || []).map(entry => entry.path);
        for (const dir of [...(!typed || group.name.toLowerCase().includes(typed.toLowerCase()) ? [''] : []), ...dirs]) {
          list.append(button(`${group.name}${dir ? ` / ${dir}` : ''}`, 'wb-row', () => { dialog.close(); findIn(group.folder || null, dir); }));
        }
        if (group.truncated) list.append(line(`${group.name}: the best ${dirs.length} shown; type more to narrow them`));
      }
    };
    filter.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(draw, 80); });
    draw(); filter.focus();
  });
  findScope.append(types, previousTypes, chooseFolder, inButton);
  // The masks and the folder fold behind ⋯, open where one is set, as Orca's `SearchFilters` ("Toggle search details",
  // open by default with a filter active).
  let detailsOpen = Boolean(types.value.trim());
  const detailsButton = iconButton('more', 'Search details', () => { detailsOpen = !detailsOpen; drawDetails(); if (detailsOpen) types.focus(); });
  function drawDetails() {
    findScope.hidden = !detailsOpen;
    detailsButton.setAttribute('aria-expanded', String(detailsOpen));
    detailsButton.classList.toggle('is-on', Boolean(types.value.trim() || searchIn));
  }
  drawDetails();
  bar.append(field, regex, exact, detailsButton, findScope);
  // Names vs. Contents mode switch: filter the tree by filename or search file contents, keeping each input's query intact.
  let mode = poly.store.get('files.view', 'names') === 'contents' ? 'contents' : 'names';
  const switchTo = (next, focus = true) => {
    mode = next;
    poly.store.set('files.view', next);
    drawSwitch();
    render();
    if (focus) (next === 'contents' ? field : treeFilter).focus();
  };
  const namesButton = button('Names', 'wb-switch-item', () => switchTo('names'));
  namesButton.setAttribute('aria-label', 'Filter files by name');
  const contentsButton = button('Contents', 'wb-switch-item', () => switchTo('contents'));
  contentsButton.setAttribute('aria-label', 'Search file contents');
  const switcher = make('div', 'wb-switch');
  switcher.setAttribute('role', 'group');
  switcher.setAttribute('aria-label', 'Search mode');
  switcher.append(namesButton, contentsButton);
  const head = make('div', 'wb-bar wb-files-head');
  head.append(switcher, refreshButton);
  function drawSwitch() {
    namesButton.setAttribute('aria-pressed', String(mode === 'names'));
    contentsButton.setAttribute('aria-pressed', String(mode === 'contents'));
  }
  drawSwitch();
  const showingFound = () => mode === 'contents' && Boolean(found);
  function drawIn() {
    inButton.hidden = !searchIn;
    chooseFolder.hidden = Boolean(searchIn);
    if (searchIn) detailsOpen = true;
    drawDetails();
    if (!searchIn) return;
    const top = searchIn.folder || kit.scope()?.folder || '';
    const where = searchIn.dir ? `${top}/${searchIn.dir}` : top;
    const name = kit.base(where);
    inButton.title = where;
    inButton.setAttribute('aria-label', `In ${name}, remove`);
    inButton.replaceChildren(kit.icon('folder'), make('span', 'wb-name', `In ${name}`), kit.icon('close'));
  }
  // Find in folder… (the tree's menu): the folder's files only, the words' field taking the focus.
  function findIn(folder, dir) {
    searchIn = { folder, dir };
    if (mode !== 'contents') switchTo('contents', false);
    drawIn();
    field.focus();
    field.select();
    if (field.value.trim()) find();
  }
  const body = make('div', 'wb-scroll');
  const treeFilter = make('input', 'input wb-field');
  treeFilter.type = 'search'; treeFilter.placeholder = 'Filter files…'; treeFilter.setAttribute('aria-label', 'Filter files');
  // Changed files are listed in the Changes tab and tinted directly in the file tree, so no separate filter is needed here.
  const filterBar = make('div', 'wb-bar'); filterBar.append(treeFilter);
  root.append(head, filterBar, bar, body);
  takeDrops();
  let filtered = null, filtering = 0, filterTimer;
  // As many matches as a list can show at once.
  const SHOWN_MATCHES = 1000;
  const filteringTree = () => Boolean(treeFilter.value.trim());
  treeFilter.addEventListener('input', () => { clearTimeout(filterTimer); filterTimer = setTimeout(filterTree, 150); });
  async function filterTree() {
    const ticket = ++filtering, scope = kit.scope();
    if (!filteringTree() || !scope) { filtered = null; render(); return; }
    // What matched before stays until the next answer, so that a key does not blank the list.
    if (!filtered?.groups) { filtered = { loading: true }; render(); }
    try {
      // Engine-ranked filename search across project folders, best matches first.
      const found = await searchFiles(scope, treeFilter.value.trim(), 'file', SHOWN_MATCHES, true);
      if (ticket !== filtering || scope.key !== kit.scope()?.key) return;
      filtered = { groups: [{ folder: null, name: scope.name, ...found }, ...(found.others || [])]
        .map(group => ({ ...group, paths: (group.entries || []).map(entry => entry.path) })) };
    } catch (error) { if (ticket === filtering) filtered = { error: error.message }; }
    if (ticket === filtering) render();
  }
  function renderFiltered() {
    if (filtered.loading || filtered.error) { body.replaceChildren(line(filtered.error || 'Loading…')); return; }
    const list = make('div', 'wb-tree'); list.setAttribute('role', 'tree');
    for (const group of filtered.groups) {
      if (filtered.groups.length > 1) list.append(line(group.name || kit.scope()?.name));
      if (group.error) { list.append(line(group.error)); continue; }
      // Preserve the engine's relevance ranking (filename matches before path matches) rather than re-sorting
      // alphabetically, displaying each file's directory muted beside its name.
      for (const path of group.paths) {
        const parts = path.split('/');
        const node = fileRow({ path, name: parts.at(-1), kind: 'file' }, 0, group.folder || null);
        // Cut from its head (right to left, files.css), the path kept in its own order by marks around it, as `wb-cli-head`.
        if (parts.length > 1) node.append(make('span', 'wb-where', `\u200e${parts.slice(0, -1).join('/')}\u200e`));
        list.append(node);
      }
      if (!group.paths.length) list.append(line('No matches'));
      else if (group.truncated) list.append(line(`The best ${group.paths.length.toLocaleString()} matches shown; type more to narrow them`));
    }
    body.replaceChildren(list);
  }
  let tree = { key: null, open: new Set(), lists: new Map() };
  let found = null;
  let visible = false;
  let editing = null;            // active inline name input for New file, New folder, or Rename
  let drawing = false;
  // When the active chat's worktree is missing (`poly.worktree.place`), show its placeholder in place of the tree with
  // Refresh and tree actions disabled. A new chat pending worktree creation still lists its project folder.
  const heldWords = () => {
    const place = poly.worktree.place();
    if (place?.kind === 'missing') return place.words;
    if (poly.state.chatId && place?.kind === 'asking') return '';
    return null;
  };
  let drawnHeld;                 // what `render` last drew in place of the tree; none before the first drawing
  const gitStates = new Map();   // a folder's changed files and their states, from Changes' last reading
  const githubs = new Map();     // whether that reading found the folder's GitHub origin (Open on GitHub)
  new IntersectionObserver(entries => {
    visible = entries.some(entry => entry.isIntersecting);
    if (visible) shown();
  }).observe(root);

  function shown() {
    const key = kit.scope()?.key || null;
    if (tree.key !== key) {
      tree = { key, open: new Set(), lists: new Map() };
      found = null;
      editing = null;
      field.value = '';
      filtered = null; filtering++; treeFilter.value = '';
      searchIn = null;
      drawIn();
    } else if (drawnHeld === heldWords()) return;
    render();
  }
  const line = (text, depth = 0) => {
    const node = make('p', 'wb-line', text);
    node.style.setProperty('--depth', String(depth));
    return node;
  };
  // Spin Refresh while directory listings or search requests are in flight (`aria-busy`, styles.css); declared as a
  // hoisted function because the panel may render immediately when mounted above.
  function busy() {
    refreshButton.setAttribute('aria-busy', String(showingFound() ? found.loading : cli.loading || [...tree.lists.values()].some(listing => listing.loading)));
  }
  function render() {
    const held = heldWords();
    drawnHeld = held;
    // With no project its line alone: nothing to filter, find in or refresh.
    head.hidden = !kit.scope();
    filterBar.hidden = !kit.scope() || mode !== 'names';
    bar.hidden = !kit.scope() || mode !== 'contents';
    for (const control of [field, regex, exact, refreshButton, types, inButton, treeFilter, namesButton, contentsButton]) control.disabled = held !== null;
    if (held !== null) {
      body.replaceChildren(...(held ? [make('p', 'wb-held', held)] : []));
      refreshButton.setAttribute('aria-busy', 'false');
      return;
    }
    if (showingFound()) { renderFound(); busy(); return; }
    if (mode === 'names' && filtered) { renderFiltered(); busy(); return; }
    const scope = kit.scope();
    if (!scope) { body.replaceChildren(line('Add a project to continue.')); busy(); return; }
    drawing = true;
    const list = make('div', 'wb-tree');
    list.setAttribute('role', 'tree');
    list.setAttribute('aria-label', 'Files');
    entries(list, null, '', 0);
    // Secondary project folders rendered as top-level tree roots.
    for (const other of otherFolders(poly, scope.folder)) {
      const folder = trim(other.path);
      const top = folderRow({ kind: 'directory', path: '', name: other.name || kit.base(folder), top: true }, 0, folder);
      top.title = folder;
      list.append(top);
      if (tree.open.has(listKey(folder, ''))) entries(list, folder, '', 1);
    }
    // CLI configuration and artifact folders rendered after project folders in a single collapsed "Agent folders" group,
    // displaying each folder's name alongside its location and following symlinks.
    if (cliFolders().length || (cli.key === scope.key && cli.error)) {
      const agentsOpen = poly.store.get('files.agent-folders-open', false) === true;
      const group = button(null, 'wb-row wb-folder wb-agent-folders', () => { poly.store.set('files.agent-folders-open', !agentsOpen); render(); });
      group.dataset.key = listKey('agent-folders', '');
      group.dataset.cli = 'group';
      group.setAttribute('role', 'treeitem');
      group.setAttribute('aria-expanded', String(agentsOpen));
      group.style.setProperty('--depth', '0');
      group.append(kit.icon(agentsOpen ? 'chevron-down' : 'chevron-right'), kit.icon('agent'), make('span', 'wb-name', 'Agent folders'));
      list.append(group);
      if (agentsOpen) {
        for (const own of cliFolders()) {
          const file = own.kind === 'file';
          const top = file ? fileRow({ kind: 'file', path: own.path, name: own.name, top: true }, 1, null) : folderRow({ kind: 'directory', path: '', name: own.name, top: true }, 1, own.path);
          top.title = own.path;
          top.classList.add('wb-cli');
          if (file) top.dataset.cli = 'file';
          // Show the basename whole while left-truncating any parent prefix when narrow, matching Changes' path rows.
          const slash = own.where.lastIndexOf('/');
          const where = make('span', 'wb-dir wb-cli-where');
          where.title = own.where;
          if (slash >= 0) where.append(make('span', 'wb-cli-head', `\u200e${own.where.slice(0, slash + 1)}\u200e`));
          where.append(make('span', 'wb-cli-tail', own.where.slice(slash + 1)));
          top.append(where);
          list.append(top);
          if (!file && tree.open.has(listKey(own.path, ''))) entries(list, own.path, '', 2);
        }
        if (cli.key === scope.key && cli.error) list.append(line(cli.error, 1));
      }
    }
    const focused = body.contains(document.activeElement) ? document.activeElement.dataset?.key : undefined;
    body.replaceChildren(list);
    if (editing?.node.isConnected) editing.input.focus();
    else if (focused !== undefined) list.querySelector(`[data-key="${CSS.escape(focused)}"]`)?.focus();
    drawing = false;
    busy();
  }
  // Directory entries paginated 200 at a time with "Load more…".
  function entries(list, folder, path, depth) {
    if (editing && editing.kind !== 'rename' && editing.folder === folder && editing.parent === path) {
      editing.node.style.setProperty('--depth', String(depth));
      list.append(editing.node);
    }
    const key = listKey(folder, path);
    const listing = tree.lists.get(key);
    if (!listing) { load(folder, path); list.append(line('Loading…', depth)); return; }
    if (listing.error) {
      list.append(line(listing.error, depth), button('Retry', 'wb-more', () => { tree.lists.delete(key); render(); }));
      return;
    }
    if (!listing.entries.length) list.append(line(listing.loading ? 'Loading…' : 'No files', depth));
    for (const entry of listing.entries) {
      if (editing?.kind === 'rename' && editing.folder === folder && editing.entry.path === entry.path) {
        editing.node.style.setProperty('--depth', String(depth));
        list.append(editing.node);
      } else list.append(entry.kind === 'directory' ? folderRow(entry, depth, folder) : fileRow(entry, depth, folder));
      if (entry.kind === 'directory' && tree.open.has(listKey(folder, entry.path))) entries(list, folder, entry.path, depth + 1);
    }
    if (listing.next !== null) {
      const more = button('Load more…', 'wb-more', () => { more.disabled = true; load(folder, path, listing.next); });
      more.style.setProperty('--depth', String(depth));
      list.append(more);
    }
  }
  function load(folder, path, offset = 0) {
    const key = tree.key;
    const at = listKey(folder, path);
    const listing = tree.lists.get(at) || { entries: [], next: null, error: null, loading: false, promise: null };
    if (listing.loading && listing.promise) return listing.promise;
    listing.loading = true;
    tree.lists.set(at, listing);
    const run = (async () => {
      try {
        const page = await poly.get(kit.api('/api/files', { path, offset: offset || undefined, folder: folder || undefined }));
        if (key !== tree.key) return;
        listing.entries = offset ? listing.entries.concat(page.entries) : page.entries;
        listing.next = page.nextOffset;
        listing.error = null;
      } catch (error) {
        if (key === tree.key) listing.error = error.message;
      } finally {
        listing.loading = false;
        listing.promise = null;
        if (key === tree.key) render();
      }
    })();
    listing.promise = run;
    return run;
  }
  function row(entry, depth, folder, className) {
    const node = button(null, `wb-row ${className}`, null);
    const place = { folder, path: entry.path };
    node.dataset.key = listKey(folder, entry.path);
    node.title = entry.link ? `${entry.path}\nA link` : entry.path;
    node.setAttribute('role', 'treeitem');
    node.style.setProperty('--depth', String(depth));
    node.addEventListener('contextmenu', event => { event.preventDefault(); menuReady(place).then(() => poly.ui.menu(event, entryMenu(place, entry))); });
    // Drag onto a tree folder to move, onto the middle panes to open, or onto the composer to insert its path
    // (`application/x-poly-path`).
    if (!entry.top || entry.kind === 'file') {
      node.draggable = true;
      node.addEventListener('dragstart', event => {
        dragging = entry.top ? null : { ...place, name: entry.name, kind: entry.kind };
        event.dataTransfer.effectAllowed = 'copyMove';
        event.dataTransfer.setData('application/x-poly-path', pathOf(place));
        event.dataTransfer.setData('text/plain', pathOf(place));
      });
      node.addEventListener('dragend', () => { dragging = null; unmark(); });
    }
    // VS Code's keys in its explorer: ⌘C and ⌘V, ⌘⌫ to the Trash.
    node.addEventListener('keydown', event => {
      if (!event.metaKey || event.altKey || event.ctrlKey || event.shiftKey || drawnHeld !== null) return;
      const dir = entry.kind === 'directory' ? entry.path : parentOf(entry.path);
      if (event.key === 'c' && !entry.top) { event.preventDefault(); copyEntry(place, entry); }
      else if (event.key === 'v' && copied && !(entry.top && entry.kind === 'file')) { event.preventDefault(); paste(folder, dir); }
      else if (event.key === 'Backspace' && !entry.top) { event.preventDefault(); trash(place, entry); }
    });
    return node;
  }
  function folderRow(entry, depth, folder) {
    const key = listKey(folder, entry.path);
    const open = tree.open.has(key);
    const node = row(entry, depth, folder, 'wb-folder');
    node.setAttribute('aria-expanded', String(open));
    node.append(kit.icon(open ? 'chevron-down' : 'chevron-right'), fileIcon(entry.name, 'directory'), make('span', 'wb-name', entry.name));
    if (entry.link) node.append(linkMark());
    const flip = value => {
      if (value) tree.open.add(key); else tree.open.delete(key);
      render();
    };
    node.addEventListener('click', () => flip(!open));
    // Plain → and ← expand/collapse folders; modified arrows (such as ⌥⌘← / ⌥⌘→ for chat navigation) pass through.
    node.addEventListener('keydown', event => {
      if (event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return;
      if (event.key === 'ArrowRight' && !open) { event.preventDefault(); flip(true); }
      else if (event.key === 'ArrowLeft' && open) { event.preventDefault(); flip(false); }
    });
    return node;
  }
  // Symlinks render as their target type with a trailing symlink indicator badge.
  const linkMark = () => { const mark = kit.icon('link'); mark.classList.add('wb-link-mark'); mark.setAttribute('aria-label', 'Link'); return mark; };
  function fileRow(entry, depth, folder) {
    const node = row(entry, depth, folder, 'wb-file');
    // Tint modified files with Changes' status colours.
    const state = folder || entry.top ? null : gitStates.get(kit.scope()?.folder)?.get(entry.path);
    if (state) node.dataset.git = state;
    // Under the chevron's column a file's own icon, so that names line up with their folder's (VS Code's indent).
    node.append(make('span', 'wb-indent'), fileIcon(entry.name), make('span', 'wb-name', entry.name));
    if (entry.link) node.append(linkMark());
    // Single click opens a preview tab in the pane; double-clicking or editing promotes it to a persistent tab.
    node.addEventListener('click', () => openFile(entry.path, { folder, preview: true }));
    node.addEventListener('dblclick', () => {
      if (isRedirectViewer(entry.path, Boolean(machine()))) return;
      openFile(entry.path, { folder });
    });
    return node;
  }
  // Empty tree area context menu: New file and New folder at the root of the chat's folder.
  body.addEventListener('contextmenu', event => {
    if (event.defaultPrevented || showingFound() || drawnHeld !== null || !kit.scope() || event.target.closest?.('.wb-row, .wb-editing')) return;
    event.preventDefault();
    poly.ui.menu(event, [{ label: 'New file', run: () => edit('file', null, '') }, { label: 'New folder', run: () => edit('folder', null, '') }]);
  });
  // Refresh expanded tree folders after an agent or user may have modified files on disk.
  function refresh() {
    if (mode === 'names' && filteringTree()) { filterTree(); return; }
    if (showingFound()) { find(); return; }
    tree.lists = new Map();
    readCli();
    render();
  }
  // Apply Git status colours from Changes' latest reading (`review.js`).
  const onGit = ({ folder, repo }) => {
    const states = new Map();
    for (const change of repo?.available ? repo.changes || [] : []) {
      const code = String(change.code || '');
      const state = GIT_STATE[code === '??' ? '?' : code[1] !== ' ' ? code[1] : code[0]];
      if (state) states.set(change.path, state);
    }
    gitStates.set(folder, states);
    githubs.set(folder, Boolean(repo?.available && repo.githubURL));
    if (folder === kit.scope()?.folder && tree.lists.size && !showingFound()) render();
  };
  kit.on('git', onGit);
  // Seed Git status colours from readings that arrived before this module loaded (`files.js`).
  for (const event of seen.values()) onGit(event);
  // Redraw when project folders change.
  poly.on('index', () => { if (tree.lists.size && !showingFound()) render(); });
  // React to worktree changes (Local/Worktree toggle, creation, prompt, or restore): reload the tree and any waiting
  // file tabs once a folder is available.
  poly.on('worktree', () => {
    if (visible) shown();
    for (const doc of open) if (doc.el && !doc.filled) fill(doc);
  });

  // ---- New file, New folder, Rename -------------------------------------------------------------------------------------
  // Inline name field placed at the top of the target folder or in place of the renamed row. Return or blur commits,
  // Esc cancels, and engine errors display verbatim.
  function edit(kind, folder, parent, entry = null) {
    if (mode !== 'names') switchTo('names', false);
    if (filtered) { filtered = null; filtering++; treeFilter.value = ''; }
    if (kind !== 'rename') tree.open.add(listKey(folder, parent));
    const input = make('input', 'input wb-name-field');
    input.value = entry?.name || '';
    input.spellcheck = false;
    input.autocomplete = 'off';
    input.setAttribute('aria-label', kind === 'rename' ? 'Rename' : kind === 'folder' ? 'New folder' : 'New file');
    const node = make('div', 'wb-row wb-editing');
    node.append(kit.icon(kind === 'folder' || entry?.kind === 'directory' ? 'folder' : 'file'), input);
    editing = { kind, folder, parent, entry, input, node, busy: false };
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); commit('enter'); }
      else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); stopEditing(); }
    });
    input.addEventListener('blur', () => { if (!drawing) commit('blur'); });
    render();
    input.focus();
    // The name without its extension is chosen, as Finder chooses it.
    const dot = entry && entry.kind !== 'directory' ? entry.name.lastIndexOf('.') : -1;
    input.setSelectionRange(0, dot > 0 ? dot : input.value.length);
  }
  function stopEditing() {
    if (!editing) return;
    editing = null;
    render();
  }
  async function commit(how) {
    const edited = editing;
    if (!edited || edited.busy) return;
    const name = edited.input.value.trim();
    if (!name || (edited.kind === 'rename' && name === edited.entry.name)) { stopEditing(); return; }
    edited.busy = true;
    const target = edited.parent ? `${edited.parent}/${name}` : name;
    const where = kit.api(`/api/files/${edited.kind === 'rename' ? 'rename' : edited.kind === 'folder' ? 'mkdir' : 'create'}`, { folder: edited.folder || undefined });
    try {
      if (edited.kind === 'rename') {
        // What a renamed file's tab holds is saved first, at its old name.
        const moving = open.filter(doc => !doc.untitled && doc.folder === edited.folder && (doc.path === edited.entry.path || doc.path.startsWith(`${edited.entry.path}/`)));
        for (const doc of moving) if (doc.timer || doc.dirty) await save(doc);
        await poly.post(where, { path: edited.entry.path, to: target });
        follow(moving, edited.entry.path, target);
        // The folder's open rows and listings below it are read again under its new name.
        tree.open = new Set([...tree.open].map(key => {
          const [folder, path] = key.split('\n');
          const own = (folder || null) === edited.folder && (path === edited.entry.path || path.startsWith(`${edited.entry.path}/`));
          return own ? listKey(edited.folder, target + path.slice(edited.entry.path.length)) : key;
        }));
        tree.lists = new Map();
      } else {
        await poly.post(where, { path: target });
        tree.lists.delete(listKey(edited.folder, edited.parent));
      }
    } catch (error) {
      edited.busy = false;
      shell.fail(error);
      if (how === 'blur') stopEditing(); else edited.input.focus();
      return;
    }
    if (editing === edited) editing = null;
    render();
    if (edited.kind === 'file') openFile(target, { folder: edited.folder });
  }
  // A file open in a tab follows its new name: the frame gives its tab the new id where it stands (`poly.tabs.rename`),
  // with its editor and what was typed in it, and the tab takes the new name and tooltip.
  function follow(docs, from, to) {
    for (const doc of docs) {
      const was = doc.id;
      const oldPath = doc.path;
      doc.path = to + doc.path.slice(from.length);
      doc.ref = refOf(doc);
      doc.id = `file:${doc.scope.key}|${doc.ref}`;
      doc.key = `${doc.scope.key}|${doc.ref}`;
      if (doc.facts) doc.facts.title = doc.path;
      if (extensionOf(oldPath) !== extensionOf(doc.path)) {
        doc.language = null;
        if (doc.editor) {
          clearDualView(doc);
          doc.view = undefined;
          doc.editor.setPath(doc.path);
          syncHeader(doc);
          syncFooter(doc);
        }
      } else if (doc.editor) {
        syncHeader(doc);
      }
      const { title, tooltip } = tabOf(doc);
      if (poly.tabs.rename(was, doc.id)) poly.tabs.update(doc.id, { title, tooltip });
    }
    if (docs.length) saveTabs();
  }

  // Find in files: search text across the chat's folder followed by secondary project folders, opening matches at line.
  field.addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); find(); }
    else if (event.key === 'Escape' && field.value) { event.preventDefault(); event.stopPropagation(); field.value = ''; found = null; render(); }
  });
  field.addEventListener('input', () => { if (!field.value) { found = null; render(); } });
  // Return in File types re-runs search; Esc clears it.
  types.addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); if (field.value.trim()) find(); }
    else if (event.key === 'Escape' && types.value) { event.preventDefault(); event.stopPropagation(); types.value = ''; if (found) find(); }
  });
  let finding = 0;
  async function find() {
    const q = field.value;
    if (!q.trim()) { found = null; render(); return; }
    const mask = types.value.trim(); poly.store.set('files.search-mask', mask);
    if (mask) { poly.store.set('files.search-masks', [mask, ...poly.store.get('files.search-masks', []).filter(item => item !== mask)].slice(0, 20)); drawPreviousTypes(); }
    const ask = ++finding;
    found = { q, groups: [], loading: true, error: null };
    render();
    // Pass comma-separated `include` globs and optional `folder`/`dir` scope when restricted to a single folder.
    const chosen = searchIn;
    const top = chosen ? chosen.folder || kit.scope()?.folder : undefined;
    try {
      const result = await poly.get(kit.api('/api/files/find', {
        q, regex: regex.getAttribute('aria-pressed') === 'true' ? 1 : undefined, case: exact.getAttribute('aria-pressed') === 'true' ? 1 : undefined,
        include: types.value.trim() || undefined, folder: top, dir: chosen?.dir || undefined,
      }));
      if (ask !== finding || !found) return;
      const groups = [{ folder: chosen?.folder || null, name: chosen?.folder ? kit.base(chosen.folder) : '', matches: result.matches || [], truncated: Boolean(result.truncated) },
        ...(result.others || []).map(other => ({ folder: trim(other.folder), name: other.name, matches: other.matches || [], truncated: Boolean(other.truncated), error: typeof other.error === 'string' ? other.error : null }))];
      found = { q, groups, loading: false, error: null };
    } catch (error) {
      if (ask !== finding || !found) return;
      found = { q, groups: [], loading: false, error: error.message };
    }
    render();
  }
  // Highlight matched substrings within each result line using the active query/regex and case sensitivity setting.
  function withHits(text, q) {
    const node = make('span', 'wb-name');
    let pattern = null;
    try { pattern = new RegExp(regex.getAttribute('aria-pressed') === 'true' ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), exact.getAttribute('aria-pressed') === 'true' ? 'g' : 'gi'); } catch { pattern = null; }
    if (!pattern) { node.textContent = text; return node; }
    let at = 0;
    for (const hit of text.matchAll(pattern)) {
      if (!hit[0]) break;
      node.append(text.slice(at, hit.index), make('mark', 'wb-hit', hit[0]));
      at = hit.index + hit[0].length;
    }
    node.append(text.slice(at));
    return node;
  }
  function renderFound() {
    const list = make('div', 'wb-found');
    const count = found.groups.reduce((total, group) => total + group.matches.length, 0);
    if (found.loading) list.append(line('Loading…'));
    else if (found.error) list.append(line(found.error));
    else if (!count) list.append(line('No results'));
    for (const group of found.groups) {
      // If searching a secondary folder fails, display its heading with the error inline.
      if (group.error) {
        const head = make('div', 'wb-row wb-found-file');
        head.title = group.folder;
        head.append(kit.icon('folder'), make('span', 'wb-name', group.name));
        list.append(head, line(group.error));
        continue;
      }
      let last = null;
      for (const match of group.matches) {
        const place = { folder: group.folder, path: match.path };
        if (match.path !== last) {
          last = match.path;
          const head = button(null, 'wb-row wb-found-file', () => openFile(match.path, { folder: group.folder, preview: true }));
          head.title = refOf(place);
          head.append(fileIcon(match.path.split('/').pop()), make('span', 'wb-name', match.path), ...(group.folder ? [make('span', 'wb-dir', group.name)] : []));
          list.append(head);
        }
        const hit = button(null, 'wb-row wb-found-line', () => openFile(match.path, { folder: group.folder, line: match.line, preview: true }));
        hit.append(make('span', 'wb-found-number', String(match.line)), withHits(String(match.text || '').trim(), found.q));
        list.append(hit);
      }
    }
    if (found.groups.some(group => group.truncated)) list.append(line(`Showing the first ${count} results`));
    body.replaceChildren(list);
  }

  // ---- ⌘P: Quick Open by filename across all project folders (chat folder first) ----------------------------------------
  // Queries `/api/files/search` incrementally as the user types (ranked best-first per folder, never transferring full
  // directory listings to the client).
  let quickPane;
  let quickFound = null;         // { key, typed, groups } or { key, typed, error }: the answer for what the field holds
  let quickAsked = 0, quickTimer = 0;
  const quick = make('dialog', 'wb-quick');
  // Dialog heading matches the Search Files command (`workbench.js`).
  quick.setAttribute('aria-label', 'Search files');
  const quickField = make('input', 'input wb-field');
  quickField.type = 'search';
  quickField.placeholder = 'Search files';
  quickField.setAttribute('aria-label', 'Search files');
  const quickList = make('div', 'wb-quick-list');
  quickList.setAttribute('role', 'listbox');
  quick.append(quickField, quickList);
  let picks = [];
  let at = 0;
  const QUICK_MATCHES = 50;
  // Asks for what the field holds, a moment after the last key; an answer overtaken by a later key is dropped.
  function ask() {
    clearTimeout(quickTimer);
    const scope = kit.scope();
    const typed = quickField.value.trim();
    if (!scope || isAbsolute(typed)) { filter(); return; }
    const ticket = ++quickAsked;
    quickTimer = setTimeout(async () => {
      let answer;
      try {
        const found = await searchFiles(scope, typed.replace(/\s+/g, ''), 'file', QUICK_MATCHES);
        answer = { key: scope.key, typed, groups: [{ folder: null, name: '', list: (found.entries || []).map(entry => entry.path) },
          ...(found.others || []).map(other => ({ folder: trim(other.folder), name: other.name, list: (other.entries || []).map(entry => entry.path), error: other.error || null }))] };
      } catch (error) { answer = { key: scope.key, typed, error: error.message }; }
      if (ticket !== quickAsked || !quick.open) return;
      quickFound = answer;
      filter();
    }, quickFound ? 60 : 0);
  }
  function filter() {
    const typed = quickField.value.trim();
    // An explicit full path (`/…` or `~/…`) opens directly as the top result even outside the project.
    const whole = isAbsolute(typed) ? { folder: null, path: typed, whole: true } : null;
    const paths = quickFound && quickFound.key === kit.scope()?.key ? quickFound : null;
    if (!paths && !whole) { quickList.replaceChildren(line('Loading…')); return; }
    if (paths?.error && !whole) { quickList.replaceChildren(line(paths.error)); return; }
    picks = whole ? [whole] : [];
    if (whole || !paths || paths.error) {
      at = 0;
      quickList.replaceChildren(...picks.map((pick, index) => {
        const option = button(null, 'wb-row wb-pick', () => choose(index));
        option.setAttribute('role', 'option');
        option.setAttribute('aria-selected', String(index === at));
        option.append(fileIcon(pick.path.split('/').pop()), make('span', 'wb-name', `Open ${pick.path}`));
        option.title = pick.path;
        return option;
      }));
      return;
    }
    // The engine's order, the best first, the chat's folder before the project's others.
    for (const group of paths.groups) {
      for (const path of group.list) {
        if (picks.length >= QUICK_MATCHES) break;
        picks.push({ folder: group.folder, name: group.name, path });
      }
    }
    at = 0;
    quickList.replaceChildren(...picks.map((pick, index) => {
      const slash = pick.path.lastIndexOf('/');
      const dir = slash > 0 ? pick.path.slice(0, slash) : '';
      const option = button(null, 'wb-row wb-pick', () => choose(index));
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', String(index === at));
      // A file of another folder is named with its folder.
      option.append(fileIcon(pick.path.slice(slash + 1)), make('span', 'wb-name', pick.path.slice(slash + 1)), make('span', 'wb-dir', pick.folder ? [pick.name, dir].filter(Boolean).join(' · ') : dir));
      option.title = refOf(pick);
      return option;
    }));
    if (!picks.length) quickList.append(line('No matches'));
  }
  function mark(next) {
    const options = [...quickList.querySelectorAll('.wb-pick')];
    if (!options.length) return;
    at = (next + options.length) % options.length;
    options.forEach((option, index) => option.setAttribute('aria-selected', String(index === at)));
    options[at].scrollIntoView({ block: 'nearest' });
  }
  function choose(index) {
    const pick = picks[index];
    quick.close();
    if (pick) openFile(pick.path, { folder: pick.whole ? null : pick.folder, pane: quickPane });
  }
  quickField.addEventListener('input', ask);
  quickField.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); mark(at + (event.key === 'ArrowDown' ? 1 : -1)); }
    else if (event.key === 'Enter') { event.preventDefault(); choose(at); }
  });
  quick.addEventListener('click', event => { if (event.target === quick) quick.close(); });
  // When `pane` is provided (from a pane's + › Open file…), open the chosen file in that pane.
  async function quickOpen({ pane } = {}) {
    if (!kit.scope()) return;
    // Missing worktree: show the restore notice and refuse to open; new worktree chats search the project folder.
    if (poly.state.chatId) {
      await poly.worktree.settled();
      const held = heldWords();
      if (held) { poly.ui.toast(held); return; }
    }
    const scope = kit.scope();
    if (!scope) return;
    quickPane = pane;
    if (!quick.isConnected) document.body.append(quick);
    quickField.value = '';
    quick.showModal();
    quickField.focus();
    quickFound = null;
    filter();
    ask();
  }

  // ---- File tabs --------------------------------------------------------------------------------------------------------
  let current = null;            // the folder on screen, by its scope's key
  let open = [];                 // its file tabs, in the order they opened
  const ownPane = {};
  mountedPanes.add(ownPane);
  const ownsShared = () => mountedPanes.values().next().value === ownPane;
  // Hot exit (the head of this file): an untitled document is written to the storage under its own key a second after an
  // edit (`backUpSoon`), at once where it opens, moves or goes off screen, and at once when the app or the page asks what
  // is unsaved (`untitledUnkept`); its key is removed where it closes or becomes a file. `held`: whether the storage keeps
  // it as it stands. A write the storage refuses (a full one) touches that document alone: its earlier copy goes, so that
  // nothing stale comes back, and it counts as unsaved at close and at Quit until a write holds.
  const backupsDue = new Set();
  let backupTimer = null;
  function backUp(doc) {
    backupsDue.delete(doc);
    const key = untitledKey(doc.scope.key, doc.untitled);
    const text = untitledText(doc);
    const stored = doc.language ? { text, language: doc.language } : text;
    doc.held = poly.store.set(key, stored);
    if (!doc.held) poly.store.set(key, undefined);
  }
  const forgetUntitled = (doc, chat = doc.scope.key) => { backupsDue.delete(doc); poly.store.set(untitledKey(chat, doc.untitled), undefined); };
  function backUpSoon(doc) {
    backupsDue.add(doc);
    clearTimeout(backupTimer);
    backupTimer = setTimeout(backUpDue, BACKUP_AFTER);
  }
  function backUpDue() {
    clearTimeout(backupTimer);
    backupTimer = null;
    for (const doc of [...backupsDue]) if (doc.untitled && open.includes(doc)) backUp(doc);
    backupsDue.clear();
  }
  // The page going (a reload, the window's close, the app's quit) or hidden: what waits is written now.
  window.addEventListener('pagehide', backUpDue);
  document.addEventListener('visibilitychange', backUpDue);
  // The names of the untitled documents with text the storage does not keep as they stand, open or kept with a chat off
  // screen, each written again first: what Quit, the window's close and a reload count as unsaved. One the storage keeps,
  // including those of chats not opened since the page loaded, which only the storage holds, comes back and is asked
  // nothing, as VS Code's hot exit asks nothing of a backed-up editor.
  function untitledUnkept() {
    backUpDue();
    for (const doc of open) if (doc.untitled && !doc.held) backUp(doc);
    const names = open.filter(doc => doc.untitled && doc.dirty && !doc.held).map(doc => doc.untitled);
    if (!ownsShared()) return names;
    for (const [chat, items] of untitledKept) {
      for (const item of items) {
        if (!item.held) {
          const key = untitledKey(chat, item.name);
          const stored = item.language ? { text: item.text, language: item.language } : item.text;
          item.held = poly.store.set(key, stored);
          if (!item.held) poly.store.set(key, undefined);
        }
        if (item.text && !item.held) names.push(item.name);
      }
    }
    return names;
  }
  // An edit kept aside: its text, and what a save of it needs where its tab is gone (`saveAll`): the file's place, the
  // chat it is of, and what it was read as.
  const keepOf = (doc, text, kept = false) => ({
    text, mtime: doc.mtime, hash: doc.hash ?? null, bom: Boolean(doc.bom), scope: doc.scope, folder: doc.folder, path: doc.path, ...(kept ? { kept: true } : {}),
  });
  const tabsKey = key => `workbench.files.${key}`;
  let folderTabs = [];           // open middle Folder Browser tabs ({ id, path, scope, foreign, ctrl, leaving })
  const viewers = () => {
    const map = poly.store.get('file-viewers', {});
    return map && typeof map === 'object' && !Array.isArray(map) ? map : {};
  };
  const CANONICAL_EXT = { htm: 'html', markdown: 'md', mdx: 'md', tsv: 'csv', jsonl: 'json', ndjson: 'json' };
  const viewerFor = filePath => {
    const ext = extensionOf(filePath);
    if (!ext) return undefined;
    const map = viewers();
    if (Object.hasOwn(map, ext)) return map[ext];
    const canonical = CANONICAL_EXT[ext];
    return canonical && Object.hasOwn(map, canonical) ? map[canonical] : undefined;
  };
  const isRedirectViewer = (filePath, remote = false) => {
    const handler = viewerFor(filePath);
    if (typeof handler !== 'string') return false;
    if (handler.startsWith('external:')) return true;
    if (!HTML.test(filePath)) return false;
    if (handler === 'browser') return Boolean(poly.browser?.available);
    if (handler === 'browser-external') return !remote || Boolean(poly.browser?.available);
    return false;
  };
  function preferredView(filePath, handler, remote = false) {
    if (MARKDOWN.test(filePath) && ['source', 'preview', 'live', 'split'].includes(handler)) return handler;
    if ((SVG.test(filePath) || CSV.test(filePath)) && ['source', 'preview'].includes(handler)) return handler;
    if (JSON_FILE.test(filePath) && ['source', 'preview', 'tree'].includes(handler)) return handler === 'tree' ? 'preview' : handler;
    if (HTML.test(filePath) && !poly.browser?.available && (handler === 'browser' || handler === 'preview' || (remote && handler === 'browser-external'))) return 'preview';
    return undefined;
  }
  let lastExternal = { key: '', at: 0 };
  function openExternal(place, app) {
    const key = `${place.scope?.key || current || ''}|${refOf(place)}|${app}`;
    const now = Date.now();
    if (lastExternal.key === key && now - lastExternal.at < 400) return;
    lastExternal = { key, at: now };
    openWith('editor', place, app).catch(shell.fail);
  }
  // Each tab by its place: a path of the chat's folder, or an absolute path for another folder's file; a file of a CLI's
  // own folder with its folder; and open Folder Browser tabs (`{ kind: 'folder', path }`).
  function saveTabs() {
    if (!current) return;
    const files = open.filter(doc => !doc.foreign && !doc.untitled).map(doc => (doc.folder && !ofProject(doc.folder) ? { folder: doc.folder, path: doc.path } : doc.ref));
    const dirs = folderTabs.filter(item => !item.foreign).map(item => ({ kind: 'folder', path: item.ctrl?.path() || item.path }));
    poly.store.set(tabsKey(current), [...files, ...dirs]);
  }
  function docFor(place, scope) {
    // The tab's id is the chat's own: a chat on screen again opens its tabs while the chat before's are still going (a
    // tab is taken out only after its `dispose` is awaited), and a tab of the same file with the same id would be taken
    // for the old one and go with it.
    const ref = refOf(place);
    const preferred = viewerFor(place.path);
    return {
      id: `file:${scope.key}|${ref}`, path: place.path, folder: place.folder, ref, scope, key: `${scope.key}|${ref}`,
      view: preferredView(place.path, preferred, Boolean(remoteNameFor(scope))), language: null, el: null, head: null, body: null, bar: null, foot: null,
      zoom: 100, zoomBtn: null, zoomFit: null, zoomControl: null, imageEl: null, svgStage: null, svgZoom: null, svgImg: null, csvWrap: null, csvMeta: null,
      jsonWrap: null, jsonMeta: null, jsonCleanup: null, htmlFrame: null, pdfWrap: null, segButtons: null, editor: null, mtime: null, saved: null, bytes: null, dirty: false, conflict: false,
      timer: null, saving: null, again: false, line: null, leaving: false, filled: false,
    };
  }
  // New File's document (VS Code's untitled one): `untitled` its name, "Untitled-N", which is its title and the name its
  // Save As offers; no place on disk (`ref` null), so that nothing that acts on a file's path reaches it, and nothing
  // writes it but its Save As (`saveAs`). Its tab's id is the chat's own, as a file tab's, under a prefix no file's id
  // has. `initial`: its text, kept while its chat was off screen. It is dirty while it holds any text, as VS Code's is
  // (`untitledTextEditorModel.ts` `onModelContentChanged`), and an empty one closes with no question.
  const untitledId = (scope, name) => `untitled:${scope.key}|${name}`;
  function untitledDoc(name, scope, text = '', language = '') {
    const id = untitledId(scope, name);
    return { ...docFor({ folder: null, path: name }, scope), id, key: id, ref: null, untitled: name, language: typeof language === 'string' ? language : '', initial: text, dirty: Boolean(text) };
  }
  const idIn = (doc, scope) => (doc.untitled ? untitledId(scope, doc.untitled) : docFor(doc, scope).id);
  const untitledText = doc => (doc.editor ? doc.editor.text() : doc.initial || '');
  // New File, ⌥⌘N (the page's `file.new`, its `{ pane }` the pane that asked): an empty untitled document in a tab of its
  // own, in `pane` when one is given, in front, its editor taking the keys. Answers the tab's id, or null with no folder
  // on screen to save it in.
  function newFile({ pane } = {}) {
    const scope = kit.scope();
    if (!scope) return null;
    if (current !== scope.key) setScope();
    const doc = untitledDoc(takeUntitledName(), scope);
    doc.focusOnFill = true;
    touch(doc);
    open.push(doc);
    poly.tabs.open({ ...tabOf(doc), ...(pane ? { pane } : {}) });
    backUp(doc);
    return doc.id;
  }
  // Tab title is the filename with full path in its tooltip. Closing saves pending edits first or prompts if unsaved.
  const tabOf = doc => ({
    id: doc.id, kind: 'file', title: kit.base(doc.path), tooltip: doc.untitled ? null : doc.folder ? doc.ref : doc.path,
    mount: el => {
      el.append(elementFor(doc));
      fill(doc);
      // When a preview tab is replaced by the pane's next preview, treat it as closed (edited tabs are already promoted).
      // Tabs detached during chat switch (`leaving`) or explicit close (`closeDoc`) are already cleaned up.
      return () => {
        if (doc.leaving || !open.includes(doc)) return;
        open = open.filter(item => item !== doc);
        drop(doc);
        saveTabs();
        // An untitled document gone with its tab (its chat's tab closed with it) is not brought back after a reload.
        if (doc.untitled) { untitledNames.delete(doc.untitled); forgetUntitled(doc); }
      };
    },
    focus: () => {
      if (doc.view === 'preview') {
        if (SVG.test(doc.path) && doc.svgStage?.isConnected) { doc.svgStage.focus({ preventScroll: true }); return; }
        if (JSON_FILE.test(doc.path) && doc.jsonWrap?.isConnected) { doc.jsonWrap.focus({ preventScroll: true }); return; }
      }
      if (doc.editor) doc.editor.focus();
      else (doc.zoomControl ? doc.body : null)?.focus({ preventScroll: true });
    },
    closing: choice => (doc.leaving ? true : closeDoc(doc, choice)),
    // Its name while closing it would ask Save, Don't Save or Cancel, so that tabs closed together ask once (core.js `closeMany`).
    unsaved: () => (asksToClose(doc) ? kit.base(doc.path) : null),
    // Tab context menu (and pane ⋯ while active): direct view toggle first (View as HTML / Edit source / etc.), then
    // editor options (Save, Auto save, Word wrap, Git blame), then Open with, Reveal in Finder, Copy path, etc.
    menu: () => (doc.untitled ? Promise.resolve(doc.options?.() || []) : menuReady(doc).then(() => {
      const views = viewActions(doc, { inTab: true, doc });
      const opts = doc.options?.() || [];
      return [...views, ...(views.length ? ['-'] : []), ...opts, ...entryMenu(doc, null, { inTab: true, doc, skipViews: true })];
    })),
    // ⇧⌘T reopens the closed file freshly loaded (preserving Markdown view mode) and returns its tab id; a closed
    // untitled document reopens as a fresh empty untitled tab.
    reopen: () => (doc.untitled ? newFile()
      : openFile(doc.path, doc.foreign ? { folder: doc.scope.folder, chatId: doc.scope.param[1], connection: doc.scope.connection || null, view: doc.view } : { folder: doc.folder, view: doc.view })),
  });
  /**
   * Opens a file in a middle tab, optionally jumping to `line`, targeting `pane`, opening Markdown in `view`, or using
   * the pane's preview slot (`preview`). `input` may be relative to `folder`, relative to the chat's folder, or a full
   * path anywhere on disk. Returns the tab's id.
   */
  function openFile(input, { line: lineAt, pane, beside, folder, view: shownAs, preview = false, chatId = null, connection = null } = {}) {
    // A file belonging to a specific chat (such as a History session tab's chat and folder) opens in that chat's scope
    // and machine regardless of which project is currently active.
    if (typeof chatId === 'string' && chatId && chatId !== kit.scope()?.param?.[1]) return openForChat(input, { line: lineAt, pane, beside, folder, view: shownAs, preview, chatId, connection });
    const place = locate(input, folder || null);
    if (!place) {
      if (normalize(input).endsWith('/') && cleanDirPath(input, folder || null)) return openFolder(input, { mode: 'auto', pane, folder, chatId, connection });
      poly.ui.toast(`${String(input || '').trim() || 'This path'} is not a file Poly can open`);
      return;
    }
    const scope = kit.scope();
    if (!scope) return;
    if (JSON_FILE.test(place.path) && shownAs === 'tree') shownAs = 'preview';
    const handler = viewerFor(place.path);
    const remote = Boolean(machine());
    if (!lineAt && !shownAs) {
      if (typeof handler === 'string' && handler.startsWith('external:')) { openExternal(place, handler.slice(9)); return; }
      if (HTML.test(place.path) && handler === 'browser') {
        if (poly.browser?.available) { openHtml({ ...place, scope }, 'tab'); return; }
        shownAs = 'preview';
      } else if (HTML.test(place.path) && handler === 'browser-external') {
        if (!remote) { openHtml({ ...place, scope }, 'default'); return; }
        if (poly.browser?.available) { openHtml({ ...place, scope }, 'tab'); return; }
        shownAs = 'preview';
      }
    }
    if (current !== scope.key) setScope();
    const ref = refOf(place);
    let doc = open.find(item => !item.foreign && !item.untitled && item.ref === ref);
    if (!doc) {
      doc = docFor(place, scope);
      const wanted = shownAs || preferredView(place.path, handler, remote);
      if (wanted) doc.view = wanted;
      open.push(doc);
      saveTabs();
    } else if (shownAs && doc.view !== shownAs) {
      if (doc.editor) view(doc, shownAs, { explicit: true });
      else doc.view = shownAs;
    }
    goTo(doc, lineAt);
    touch(doc);
    poly.tabs.open({ ...tabOf(doc), pane, ...(beside ? { beside } : {}), ...(preview ? { preview: true } : {}) });
    return doc.id;
  }
  // The open tab a path let go on the panes brings there (`openFile`'s own lookup, given no folder, as the panes' drop
  // gives it: core.js `dropOpen`), or null where that drop opens one or opens the file in another app: what the drop's
  // mark asks, so that a drop that would move nothing shows nothing (core.js `dropTargetAt`).
  function openTabOf(input) {
    const scope = kit.scope();
    const place = scope && current === scope.key ? locate(input, null) : null;
    if (!place) return null;
    if (isRedirectViewer(place.path, Boolean(machine()))) return null;
    return open.find(item => !item.foreign && !item.untitled && item.ref === refOf(place))?.id ?? null;
  }
  function goTo(doc, lineAt) {
    const number = Number(lineAt);
    if (!Number.isFinite(number) || number < 1) return;
    if (doc.editor) {
      if (doc.view && doc.view !== 'source') view(doc, 'source');
      doc.editor.goto(number);
    } else doc.line = number;
  }
  // The file by its whole path, read against `folder` where it is relative, every request with `?chatId=` of that chat:
  // the engine resolves it in that chat's folder on that chat's machine (`/api/files/*`, `machineFor`). Its tab is not
  // kept with the chat on screen's tabs (`saveTabs`) and goes with them when another chat comes on screen (`setScope`).
  // A file of a chat of its own by its whole path, read against `folder` where it is relative, with that chat's scope; null
  // where it is no file Poly opens.
  function chatPlace(input, folder, chatId, connection = null) {
    const root = trim(folder || '');
    const conn = connectionOfChat(chatId, connection);
    const scope = { key: `chat:${chatId}`, param: ['chatId', chatId], folder: root, name: kit.base(root) || '', foreign: true, connection: conn };
    let value = normalize(input);
    if (value && !isAbsolute(value)) value = root ? `${root}/${value.replace(/^\.\//, '')}` : '';
    value = value ? resolveDots(value) || '' : '';
    return cleanAbsolute(value) ? { scope, value } : null;
  }
  function openForChat(input, { line: lineAt, pane, beside, folder, view: shownAs, preview, chatId, connection = null }) {
    const found = chatPlace(input, folder, chatId, connection);
    if (!found) { poly.ui.toast(`${String(input || '').trim() || 'This path'} is not a file Poly can open`); return null; }
    const { scope, value } = found;
    const docPath = (scope.folder && within(scope.folder, value)) || value;
    if (JSON_FILE.test(docPath) && shownAs === 'tree') shownAs = 'preview';
    const handler = viewerFor(docPath);
    const remote = Boolean(remoteNameFor(scope));
    if (!lineAt && !shownAs) {
      if (typeof handler === 'string' && handler.startsWith('external:')) { openExternal({ folder: null, path: docPath, scope }, handler.slice(9)); return null; }
      if (HTML.test(docPath) && handler === 'browser') {
        if (poly.browser?.available) { openHtml({ folder: null, path: docPath, scope }, 'tab'); return null; }
        shownAs = 'preview';
      } else if (HTML.test(docPath) && handler === 'browser-external') {
        if (!remote) { openHtml({ folder: null, path: docPath, scope }, 'default'); return null; }
        if (poly.browser?.available) { openHtml({ folder: null, path: docPath, scope }, 'tab'); return null; }
        shownAs = 'preview';
      }
    }
    const id = `file:${scope.key}|${docPath}`;
    let doc = open.find(item => item.id === id);
    if (!doc) {
      doc = docFor({ folder: null, path: docPath }, scope);
      doc.foreign = true;
      const wanted = shownAs || preferredView(docPath, handler, remote);
      if (wanted) doc.view = wanted;
      open.push(doc);
    } else if (shownAs && doc.view !== shownAs) {
      if (doc.editor) view(doc, shownAs, { explicit: true });
      else doc.view = shownAs;
    }
    goTo(doc, lineAt);
    touch(doc);
    poly.tabs.open({ ...tabOf(doc), pane, ...(beside ? { beside } : {}), ...(preview ? { preview: true } : {}) });
    return doc.id;
  }
  function elementFor(doc) {
    if (doc.el) return doc.el;
    doc.el = make('div', 'wb-doc');
    doc.head = make('div', 'wb-doc-head');
    doc.head.hidden = true;
    doc.bar = make('div', 'wb-doc-bar');
    doc.bar.hidden = true;
    doc.body = make('div', 'wb-doc-body');
    doc.foot = make('div', 'wb-foot');
    doc.facts = make('span', 'wb-foot-facts');
    doc.facts.title = doc.untitled ? '' : doc.path;
    // The document's zoom, always in its foot's end where it zooms (`syncZoomBadge`): −, the level, +, plus Fit on
    // image and SVG preview tabs.
    doc.zoomBox = make('div', 'wb-zoom-ctl');
    doc.zoomBox.setAttribute('role', 'group');
    doc.zoomBox.setAttribute('aria-label', 'Zoom');
    doc.zoomBox.hidden = true;
    doc.zoomOut = iconButton('minus', 'Zoom out (⌃-)', () => zoomDocTarget(doc, -1));
    doc.zoomBtn = button('100%', 'wb-link wb-zoom-badge', () => {
      const picture = pictureZoomOf(doc);
      if (picture) picture.toggleActual();
      else zoomDocTarget(doc, 0);
    });
    doc.zoomBtn.title = 'Reset zoom (⌃0)';
    doc.zoomIn = iconButton('plus', 'Zoom in (⌃=)', () => zoomDocTarget(doc, 1));
    doc.zoomFit = button('Fit', 'wb-link wb-zoom-fit', () => { pictureZoomOf(doc)?.fit(); });
    doc.zoomFit.title = 'Fit image to tab (⌃0)';
    doc.zoomFit.hidden = true;
    doc.zoomBox.append(doc.zoomOut, doc.zoomBtn, doc.zoomIn, doc.zoomFit);
    // No standalone ⋯ button here: file options and actions live in the pane's ⋯ menu (`core.js` `partsOf`) and tab
    // right-click menu.
    doc.foot.append(doc.facts, doc.zoomBox);
    doc.el.append(doc.head, doc.bar, doc.body, doc.foot);
    doc.el.addEventListener('focusin', () => touch(doc));
    doc.el.addEventListener('pointerdown', () => touch(doc), true);
    // The file is read again when its tab comes in front, in case it changed meanwhile; a large file's edits are saved as
    // its tab leaves view (`edited`).
    new IntersectionObserver(entries => {
      const seen = entries.at(-1)?.isIntersecting;
      if (seen && doc.filled) recheck(doc);
      else if (!seen && !doc.untitled && !doc.savingAs && doc.big && doc.dirty && !doc.conflict && autoSaveOn(poly)) save(doc);
    }).observe(doc.el);
    return doc.el;
  }
  // Reads past the large-file confirmation threshold (`confirmAbove`) carry explicit user confirmation ("Open Anyway").
  const query = (doc, path, params = {}) => kit.api(path, { path: doc.path, folder: doc.folder || undefined, anyway: doc.anyway ? 1 : undefined, ...params }, doc.scope);
  async function fill(doc) {
    if (doc.filled) return;
    if (doc.untitled) { fillUntitled(doc); return; }
    // Missing worktree: show the restore notice until the worktree returns (handled by the `worktree` listener). New
    // worktree chats opened via ⌘P read the project folder.
    const held = poly.state.chatId && !doc.foreign ? heldWords() : null;
    if (held !== null) { doc.body.replaceChildren(...(held ? [make('p', 'wb-held', held)] : [])); return; }
    doc.filled = true;
    doc.body.replaceChildren();
    if (IMAGE.test(doc.path)) {
      doc.head.hidden = true;
      const image = make('img', 'wb-image');
      image.alt = kit.base(doc.path);
      doc.imageEl = image;
      doc.options = () => [
        { label: 'Copy image', disabled: !doc.zoomControl?.state().loaded, run: async () => { try { await copyImage(image); poly.ui.toast('Copied image'); } catch (error) { shell.fail(error); } } },
        '-',
      ];
      image.addEventListener('load', () => { doc.facts.textContent = `${image.naturalWidth} × ${image.naturalHeight}`; });
      // Fetch once and inspect status first: server refusals display verbatim (offering Open Anyway past the size limit),
      // and undecodable images show an inline error. Rendered via `data:` URL permitted by CSP (`img-src 'self' data: blob:`).
      image.addEventListener('error', () => {
        if (doc.leaving) return;
        doc.zoomControl?.dispose?.();
        doc.zoomControl = null;
        doc.imageEl = null;
        doc.options = null;
        syncZoomBadge(doc);
        placeholder(doc, 'This image can’t be shown');
      });
      doc.body.replaceChildren(image);
      doc.body.classList.add('wb-doc-picture');
      doc.zoomControl?.dispose?.();
      doc.zoomControl = createImageStage(doc.body, image, { onChange: () => syncZoomBadge(doc) });
      doc.foot.replaceChildren(doc.facts, doc.zoomBox);
      syncZoomBadge(doc);
      try {
        const blob = await (await poly.raw(query(doc, '/api/files/raw'))).blob();
        const address = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(Object.assign(new Error(memoryWords(blob.size)), { memory: true }));
          reader.readAsDataURL(blob);
        });
        if (!doc.leaving) image.src = address;
      } catch (error) { if (!doc.leaving) failed(doc, memory(error, 0)); }
      return;
    }
    if (PDF.test(doc.path)) {
      doc.head.hidden = true;
      // The engine serves PDF bytes with `frame-ancestors 'self'` so they embed directly in an iframe.
      const frame = make('iframe', 'wb-pdf');
      frame.title = kit.base(doc.path);
      frame.src = poly.url(query(doc, '/api/files/raw'));
      // A refusal comes as JSON in the frame, which is of the page's origin: it is read and said as any file's is.
      frame.addEventListener('load', () => {
        if (doc.leaving || doc.pdfWrap !== wrap) return;
        let page = null;
        try { page = frame.contentDocument; } catch { page = null; }
        hearZoomKeys();
        if (!page || !/json/.test(page.contentType || '')) return;
        let answer = null;
        try { answer = JSON.parse(page.body?.textContent || ''); } catch { answer = null; }
        if (answer?.error) failed(doc, Object.assign(new Error(answer.error), { status: answer.status }));
      });
      // The zoom keys pressed inside the PDF, ⌃'s and ⌘'s, go to the page as if pressed on its frame (`workbench.js`
      // `bindDocZoomKeys`, `zoomTab`) where the frame's document hears them (WebKit's PDF view); the PDF keeps every
      // other key.
      // Chromium's viewer runs in a process of its own and keeps them all: there the foot's control zooms. Heard from the
      // frame's first window on and again on each load (one listener a window).
      const hearZoomKeys = () => {
        try { frame.contentWindow?.addEventListener('keydown', passZoomKey, true); } catch { /* not of the page's origin */ }
      };
      const passZoomKey = event => {
        // The zoom keys (⌃ for the document, `workbench.js` `ZOOM_KEYS`; ⌘ for the tab, `zoomTab`), by the character
        // typed (`shell.zoomStep`), which the page does not hear from inside the frame.
        if (event.ctrlKey === event.metaKey || event.altKey || shell.zoomStep(event) === null) return;
        const { key, code, ctrlKey, metaKey, shiftKey, repeat } = event;
        const passed = new KeyboardEvent('keydown', { key, code, ctrlKey, metaKey, shiftKey, repeat, bubbles: true, cancelable: true });
        frame.dispatchEvent(passed);
        if (passed.defaultPrevented) { event.preventDefault(); event.stopPropagation(); }
      };
      const stage = make('div', 'wb-pdf-stage');
      const wrap = make('div', 'wb-pdf-wrap');
      wrap.append(frame);
      stage.append(wrap);
      doc.pdfWrap = wrap;
      doc.body.replaceChildren(stage);
      hearZoomKeys();
      doc.facts.textContent = kit.base(doc.path);
      doc.foot.replaceChildren(doc.facts, doc.zoomBox);
      syncZoomBadge(doc);
      return;
    }
    if (MEDIA.test(doc.path)) {
      doc.head.hidden = true;
      const media = make(/\.(?:mp3|wav|ogg|oga|m4a)$/i.test(doc.path) ? 'audio' : 'video', 'wb-media');
      media.controls = true; media.preload = 'metadata'; media.setAttribute('aria-label', kit.base(doc.path));
      // Media elements stream via HTTP range requests without buffering the entire file in memory. Because media error
      // events omit HTTP details, probe the URL once on failure to surface server refusals (including Open Anyway).
      const address = query(doc, '/api/files/media');
      media.addEventListener('loadedmetadata', () => {
        const length = Number.isFinite(media.duration) ? clock(media.duration) : null;
        doc.facts.textContent = [media.videoWidth ? `${media.videoWidth} × ${media.videoHeight}` : null, length].filter(Boolean).join(' · ');
      });
      media.addEventListener('error', () => {
        if (doc.leaving) return;
        doc.facts.textContent = '';
        const stop = new AbortController();
        poly.raw(address, { signal: stop.signal }).then(() => {
          stop.abort();
          if (!doc.leaving) placeholder(doc, 'This media file can’t be played');
        }, error => { if (!doc.leaving) failed(doc, error); });
      });
      media.src = poly.url(address);
      doc.body.replaceChildren(media);
      return;
    }
    let file;
    try { file = await readFile(query(doc, '/api/files/read')); file.text = await file.text(); } catch (error) {
      if (!doc.leaving && /Only regular files can be opened|EISDIR|is a directory/i.test(error?.message || '')) {
        const whole = pathOf(doc);
        try {
          await poly.get(kit.api('/api/files', { path: doc.path, folder: doc.folder || undefined }, doc.scope));
          if (doc.leaving) return;
          const paneId = poly.tabs.list().find(tab => tab.id === doc.id)?.pane;
          doc.leaving = true;
          poly.tabs.close(doc.id, { forget: true });
          open = open.filter(item => item !== doc);
          saveTabs();
          drop(doc);
          await openFolder(whole, {
            mode: 'auto',
            pane: paneId,
            folder: doc.foreign ? (doc.scope.folder || null) : (doc.folder || null),
            chatId: doc.foreign ? doc.scope.param[1] : null,
            connection: doc.foreign ? (doc.scope.connection || null) : null,
          });
          return;
        } catch { /* Not a listable directory; show original read error below. */ }
      }
      if (!doc.leaving) failed(doc, error);
      return;
    }
    if (doc.leaving) return;
    const kept = unsaved.get(doc.key);
    unsaved.delete(doc.key);
    doc.mtime = file.mtime;
    doc.hash = file.hash;
    doc.saved = file.text;
    doc.bytes = file.size;
    // Files decoded from non-UTF-8 encodings or containing invalid UTF-8 bytes open read-only (`readOnlyOf`) because
    // `/api/files/write` writes UTF-8 and would corrupt non-ASCII bytes.
    doc.readOnly = readOnlyOf(file);
    doc.bom = file.bom;
    try {
      doc.editor = await createEditor(doc.body, { text: kept ? kept.text : file.text, path: doc.path, nonce: poly.nonce, wrap: poly.store.get('file-word-wrap', false), readOnly: Boolean(doc.readOnly), largeBytes: (poly.state.settings?.largeFileMb ?? 100) * 1024 * 1024, onChange: () => edited(doc), onSave: () => save(doc), onSaveAs: () => saveAs(doc), onMention: range => addSelection(doc, range) });
    } catch (error) {
      placeholder(doc, `The editor could not load: ${error.message}`);
      return;
    }
    if (doc.leaving) { doc.editor.destroy(); doc.editor = null; return; }
    // Large as it opens, as VS Code judges a model once, when it is made: its edits are saved by `edited`'s rule.
    doc.big = doc.editor.large();
    if (kept && kept.text !== file.text) {
      doc.dirty = true;
      if (kept.mtime !== file.mtime) conflict(doc); else edited(doc);
    }
    dress(doc);
    if (doc.line) { doc.editor.goto(doc.line); doc.line = null; }
  }
  // An untitled document's editor: its text (none, or what it held while its chat was off screen), plain text (or picked
  // syntax mode) until it is saved under a name; no read and no folder needed, so it opens in a chat whose worktree is not
  // there too. One New File just made takes the keys, as VS Code's new untitled editor does.
  async function fillUntitled(doc) {
    doc.filled = true;
    doc.body.replaceChildren();
    try {
      doc.editor = await createEditor(doc.body, { text: doc.initial || '', path: doc.language || '', nonce: poly.nonce, wrap: poly.store.get('file-word-wrap', false), largeBytes: (poly.state.settings?.largeFileMb ?? 100) * 1024 * 1024, onChange: () => edited(doc), onSave: () => save(doc), onSaveAs: () => saveAs(doc), onMention: range => addSelection(doc, range) });
    } catch (error) {
      placeholder(doc, `The editor could not load: ${error.message}`);
      return;
    }
    if (doc.leaving) { doc.editor.destroy(); doc.editor = null; return; }
    doc.initial = null;
    doc.saved = '';
    dress(doc);
    if (doc.focusOnFill) {
      doc.focusOnFill = false;
      if (poly.tabs.isShown(doc.id)) {
        doc.editor.focus();
        requestAnimationFrame(() => { if (!doc.leaving && doc.editor && poly.tabs.isShown(doc.id) && !document.querySelector('dialog[open]')) doc.editor.focus(); });
      }
    }
  }
  function currentLanguage(doc) {
    if (doc.untitled) return languageFor(doc.language || '');
    if (typeof doc.language === 'string') return languageFor(doc.language);
    return languageFor(doc.path);
  }
  function buildLangButton(doc) {
    const active = currentLanguage(doc);
    const langLabel = make('span', null, active.label);
    const langButton = button(null, 'wb-link wb-lang-btn', () => {
      const now = currentLanguage(doc);
      const detected = doc.untitled ? null : languageFor(doc.path);
      const choices = [...EDITOR_LANGUAGES];
      if (detected && detected.id && !choices.some(item => item.id === detected.id)) {
        choices.splice(1, 0, { id: detected.id, label: detected.label, ext: detected.id });
      }
      poly.ui.menu(langButton, choices.map(item => ({
        label: item.label,
        checked: now.id === item.id,
        run: () => {
          doc.language = item.id;
          langLabel.textContent = item.label;
          if ((doc.view === 'preview' || doc.view === 'live') && MARKDOWN.test(doc.path) && item.id !== 'md') view(doc, 'source');
          doc.editor?.setPath(item.id);
          if (doc.untitled) backUpSoon(doc);
        },
      })));
    });
    langButton.title = doc.editor?.large() ? 'Off for this large file' : 'Syntax mode';
    langButton.disabled = Boolean(doc.editor?.large());
    langButton.setAttribute('aria-label', 'Syntax mode');
    langButton.setAttribute('aria-haspopup', 'menu');
    langButton.append(langLabel, kit.icon('chevron-down'));
    doc.langButton = langButton;
    return langButton;
  }
  function optionsFor(doc) {
    const turnOn = () => {
      doc.editor?.features();
      doc.unnotice?.();
      doc.unnotice = null;
      if (doc.langButton) { doc.langButton.disabled = false; doc.langButton.title = 'Syntax mode'; }
    };
    const wrapItem = {
      label: 'Word wrap', checked: poly.store.get('file-word-wrap', false),
      disabled: Boolean(doc.editor?.large()), title: doc.editor?.large() ? 'Off for this large file' : null,
      run: () => {
        const next = !poly.store.get('file-word-wrap', false); poly.store.set('file-word-wrap', next);
        for (const item of open) item.editor?.wrap(next);
      },
    };
    const selectionItem = {
      label: 'Add selection to message', key: '⌥K', disabled: !doc.editor?.selection(),
      run: () => { const range = doc.editor?.selection(); if (range) addSelection(doc, range); },
    };
    if (doc.untitled) {
      return [
        { label: 'Save…', key: '⌘S', run: () => { void saveAs(doc); } },
        '-',
        wrapItem,
        selectionItem,
      ];
    }
    return [
      ...(doc.readOnly ? [] : [
        { label: 'Save', key: '⌘S', disabled: !doc.dirty, run: () => { void save(doc); } },
        { label: 'Save As…', key: '⇧⌘S', run: () => { void saveAs(doc); } },
        '-',
      ]),
      // Claude's file pane keeps its Auto save in the pane's ⋮ menu; here the file's own menu, beside Word wrap.
      { label: 'Auto save', checked: autoSaveOn(poly), run: () => poly.commands.run('files.auto-save') },
      wrapItem,
      ...(doc.editor?.large() ? [{ label: 'Turn on coloring and wrapping', run: turnOn }] : []),
      { label: doc.blame ? 'Hide Git blame' : 'Show Git blame', disabled: Boolean(doc.blaming), run: () => toggleBlame(doc) },
      selectionItem,
      '-',
    ];
  }
  function isDualMode(doc) {
    if (!doc || doc.untitled) return false;
    return MARKDOWN.test(doc.path) || SVG.test(doc.path) || CSV.test(doc.path) || JSON_FILE.test(doc.path) || HTML.test(doc.path);
  }
  function clearDualView(doc) {
    doc.editor?.preview(null);
    doc.metadata?.remove();
    doc.preview?.remove();
    doc.svgZoom?.dispose?.();
    doc.svgStage?.remove();
    doc.svgStage = null;
    doc.svgZoom = null;
    doc.svgImg = null;
    doc.csvWrap?.remove();
    doc.csvWrap = null;
    doc.csvMeta = null;
    doc.csvNote = null;
    doc.jsonCleanup?.();
    doc.jsonCleanup = null;
    doc.jsonWrap?.replaceChildren();
    doc.jsonWrap?.remove();
    doc.jsonWrap = null;
    doc.jsonMeta = null;
    doc.htmlCleanup?.();
    doc.htmlFrame?.remove();
    doc.htmlFrame = null;
    doc.body?.classList.remove('wb-preview-editing', 'wb-previewing');
  }
  function pictureZoomOf(doc) {
    if (!doc) return null;
    if (IMAGE.test(doc.path) && doc.zoomControl) return doc.zoomControl;
    if (SVG.test(doc.path) && doc.view === 'preview' && doc.svgZoom) return doc.svgZoom;
    return null;
  }
  // How a document zooms now, by what `zoomDocTarget` acts on: a picture (an image, an SVG's preview) by its stage,
  // a PDF and text by `doc.zoom`; null where nothing in the tab zooms (media, a file that could not be read).
  function zoomOf(doc) {
    const picture = pictureZoomOf(doc);
    if (picture) return { picture };
    if ((PDF.test(doc.path) && doc.pdfWrap) || doc.editor) return { pct: doc.zoom ?? 100, min: DOC_ZOOM_MIN, max: DOC_ZOOM_MAX };
    return null;
  }
  // The foot's zoom control as the document stands: shown wherever it zooms, its level, − and + dimmed at the ends,
  // plus Fit on image and SVG preview tabs.
  function syncZoomBadge(doc) {
    if (!doc?.zoomBox) return;
    const now = zoomOf(doc);
    doc.zoomBox.hidden = !now;
    if (!now) return;
    if (now.picture) {
      const state = now.picture.state();
      doc.zoomFit.hidden = false;
      doc.zoomFit.disabled = !state.loaded;
      doc.zoomFit.setAttribute('aria-pressed', String(!state.loaded || state.mode === 'fit'));
      doc.zoomBtn.disabled = !state.loaded;
      doc.zoomBtn.textContent = state.loaded ? `${state.pct}%` : 'Fit';
      doc.zoomBtn.title = 'Toggle 100% / Fit';
      doc.zoomBtn.setAttribute('aria-label', state.loaded ? `Toggle 100% or Fit, now ${state.pct}%` : 'Toggle 100% / Fit');
      doc.zoomOut.disabled = !state.canZoomOut;
      doc.zoomIn.disabled = !state.canZoomIn;
      return;
    }
    const pct = Math.round(now.pct);
    doc.zoomFit.hidden = true;
    doc.zoomBtn.disabled = false;
    doc.zoomBtn.title = 'Reset zoom (⌃0)';
    doc.zoomBtn.textContent = `${pct}%`;
    doc.zoomBtn.setAttribute('aria-label', `Reset zoom, now ${pct}%`);
    doc.zoomOut.disabled = pct <= now.min;
    doc.zoomIn.disabled = pct >= now.max;
  }
  function applyTextZoom(doc) {
    if (!doc?.body) return;
    const pct = doc.zoom ?? 100;
    if (pct === 100) {
      doc.body.classList.remove('wb-doc-zoomed');
      for (const prop of ['--doc-zoom', '--code-size', '--text-sm', '--text-base', '--text-lg', '--text-heading', '--text-h1', '--text-h2', '--text-h3', '--text-doc-body', '--text-doc-h1', '--text-doc-h2']) {
        doc.body.style.removeProperty(prop);
      }
    } else {
      const scale = pct / 100;
      const rootStyle = getComputedStyle(document.documentElement);
      const baseCode = parseFloat(rootStyle.getPropertyValue('--code-size')) || 13;
      const baseSm = parseFloat(rootStyle.getPropertyValue('--text-sm')) || 13;
      const baseText = parseFloat(rootStyle.getPropertyValue('--text-base')) || 14;
      const baseLg = parseFloat(rootStyle.getPropertyValue('--text-lg')) || 16;
      const baseHeading = parseFloat(rootStyle.getPropertyValue('--text-heading')) || 18;
      doc.body.classList.add('wb-doc-zoomed');
      doc.body.style.setProperty('--doc-zoom', String(scale));
      doc.body.style.setProperty('--code-size', `${+(baseCode * scale).toFixed(2)}px`);
      doc.body.style.setProperty('--text-sm', `${+(baseSm * scale).toFixed(2)}px`);
      doc.body.style.setProperty('--text-base', `${+(baseText * scale).toFixed(2)}px`);
      doc.body.style.setProperty('--text-lg', `${+(baseLg * scale).toFixed(2)}px`);
      doc.body.style.setProperty('--text-heading', `${+(baseHeading * scale).toFixed(2)}px`);
      // The drawn page's headings (`files.css`), from the sizes the page has now (`styles.css`, Appearance's font size).
      for (const name of ['--text-h1', '--text-h2', '--text-h3']) {
        const base = parseFloat(rootStyle.getPropertyValue(name));
        if (base) doc.body.style.setProperty(name, `${+(base * scale).toFixed(2)}px`);
      }
      doc.body.style.setProperty('--text-doc-body', `${+(13 * scale).toFixed(2)}px`);
      doc.body.style.setProperty('--text-doc-h1', `${+(18 * scale).toFixed(2)}px`);
      doc.body.style.setProperty('--text-doc-h2', `${+(16 * scale).toFixed(2)}px`);
    }
    doc.editor?.remeasure?.();
    syncZoomBadge(doc);
  }
  function applyPdfZoom(doc) {
    if (!doc?.pdfWrap) return;
    const pct = doc.zoom ?? 100;
    if (pct === 100) {
      doc.pdfWrap.style.removeProperty('width');
      doc.pdfWrap.style.removeProperty('min-width');
    } else {
      doc.pdfWrap.style.width = `${pct}%`;
      if (pct > 100) doc.pdfWrap.style.minWidth = `${pct}%`;
      else doc.pdfWrap.style.removeProperty('min-width');
    }
    syncZoomBadge(doc);
  }
  function zoomDocTarget(doc, step) {
    if (!doc) return false;
    const picture = pictureZoomOf(doc);
    if (picture) return picture.step(step);
    if (PDF.test(doc.path) && doc.pdfWrap) {
      doc.zoom = step === 0 ? 100 : Math.min(DOC_ZOOM_MAX, Math.max(DOC_ZOOM_MIN, (doc.zoom ?? 100) + (step > 0 ? DOC_ZOOM_STEP : -DOC_ZOOM_STEP)));
      applyPdfZoom(doc);
      return true;
    }
    if (doc.editor) {
      doc.zoom = step === 0 ? 100 : Math.min(DOC_ZOOM_MAX, Math.max(DOC_ZOOM_MIN, (doc.zoom ?? 100) + (step > 0 ? DOC_ZOOM_STEP : -DOC_ZOOM_STEP)));
      applyTextZoom(doc);
      return true;
    }
    return false;
  }
  function syncHeader(doc) {
    if (!doc.head) return;
    doc.segButtons = null;
    if (!isDualMode(doc)) {
      doc.head.hidden = true;
      doc.head.replaceChildren();
      return;
    }
    const rawCrumb = doc.folder ? doc.ref : doc.path;
    const compactCrumb = rawCrumb.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~');
    const crumb = make('span', 'wb-doc-crumb', `\u200e${compactCrumb}\u200e`);
    crumb.title = pathOf(doc);
    const actions = make('div', 'wb-doc-actions');
    const makeSeg = (label, items, onPick) => {
      const seg = make('div', 'segmented wb-doc-seg');
      seg.setAttribute('role', 'group');
      seg.setAttribute('aria-label', label);
      const map = new Map();
      for (const [modeId, text, tip] of items) {
        const btn = button(text, '', () => onPick(modeId));
        if (tip) btn.title = tip;
        btn.setAttribute('aria-pressed', String(doc.view === modeId));
        seg.append(btn);
        map.set(modeId, btn);
      }
      doc.segButtons = map;
      return seg;
    };
    if (MARKDOWN.test(doc.path)) {
      actions.append(
        // The drawn page, the text drawn as it is edited (Obsidian's Live Preview, Orca's Rich Editor), the text beside
        // the page, the text alone.
        makeSeg('Markdown view', [
          ['preview', 'Preview', 'Preview (⇧⌘V)'],
          ['live', 'Live', 'Live preview: edit with the Markdown drawn'],
          ['split', 'Split', 'Side by side'],
          ['source', 'Source', 'Source'],
        ], next => {
          chooseMarkdownView(next);
          view(doc, next, { explicit: true });
          if (next !== 'preview') doc.editor?.focus();
        }),
        iconButton('copy', 'Copy Markdown', () => navigator.clipboard.writeText(doc.editor?.text() || '').then(() => poly.ui.toast('Copied'), shell.fail)),
      );
    } else if (SVG.test(doc.path)) {
      actions.append(
        makeSeg('SVG view', [
          ['preview', 'Preview', 'Preview (⇧⌘V)'],
          ['source', 'Source', 'Source (⇧⌘V)'],
        ], next => {
          view(doc, next, { explicit: true });
          if (next === 'source') doc.editor?.focus();
        }),
        iconButton('copy', 'Copy SVG', () => navigator.clipboard.writeText(doc.editor?.text() || '').then(() => poly.ui.toast('Copied'), shell.fail)),
      );
    } else if (CSV.test(doc.path)) {
      actions.append(
        makeSeg('Table view', [
          ['preview', 'Table', 'Table (⇧⌘V)'],
          ['source', 'Source', 'Source (⇧⌘V)'],
        ], next => {
          view(doc, next, { explicit: true });
          if (next === 'source') doc.editor?.focus();
        }),
      );
    } else if (JSON_FILE.test(doc.path)) {
      actions.append(
        makeSeg('JSON view', [
          ['preview', 'Tree', 'Tree (⇧⌘V)'],
          ['source', 'Source', 'Source (⇧⌘V)'],
        ], next => {
          view(doc, next, { explicit: true });
          if (next === 'source') doc.editor?.focus();
          else doc.jsonWrap?.focus({ preventScroll: true });
        }),
      );
    } else if (HTML.test(doc.path)) {
      const isRemote = Boolean(remoteNameFor(doc.scope));
      if (poly.browser?.available) {
        const openBtn = button(null, 'btn wb-head-btn', () => openHtml(doc, 'tab'));
        openBtn.title = 'View as HTML (⇧⌘V)';
        openBtn.append(kit.icon('globe'), make('span', null, 'View as HTML'));
        actions.append(openBtn);
        if (!isRemote) {
          actions.append(iconButton('external', 'Open in default browser', () => openHtml(doc, 'default')));
        }
      } else {
        actions.append(
          makeSeg('HTML view', [
            ['preview', 'Preview', 'Preview (⇧⌘V)'],
            ['source', 'Source', 'Source (⇧⌘V)'],
          ], next => {
            view(doc, next, { explicit: true });
            if (next === 'source') doc.editor?.focus();
          }),
        );
        if (!isRemote) {
          actions.append(iconButton('external', 'Open in default browser', () => openHtml(doc, 'default')));
        }
      }
    }
    doc.head.hidden = false;
    doc.head.replaceChildren(crumb, actions);
  }
  function syncFooter(doc, { markdownInitial, initialView } = {}) {
    if (!doc.foot || !doc.editor) return;
    doc.langButton = null;
    doc.facts.title = doc.untitled ? '' : doc.path;
    doc.foot.hidden = false;
    doc.foot.replaceChildren(doc.facts);
    if (doc.untitled) {
      syncHeader(doc);
      const saveButton = button('Save…', 'wb-link', () => { void saveAs(doc); });
      saveButton.title = 'Save file (⌘S)';
      doc.foot.append(buildLangButton(doc), saveButton, doc.zoomBox);
      syncZoomBadge(doc);
      return;
    }
    syncHeader(doc);
    const startView = initialView ?? markdownInitial;
    if (MARKDOWN.test(doc.path)) {
      view(doc, startView ?? (doc.line || doc.editor.large() ? 'source' : doc.view || markdownView));
    } else if (SVG.test(doc.path)) {
      view(doc, startView ?? (doc.line || doc.editor.large() ? 'source' : doc.view || 'preview'));
    } else if (CSV.test(doc.path)) {
      if (startView === 'source' || doc.line || doc.editor.large()) view(doc, 'source');
      else if (doc.view === 'source') view(doc, 'source');
      else if (doc.view === 'preview') view(doc, 'preview', { explicit: true });
      else if ((doc.bytes ?? 0) > CSV_AUTO_BYTES) {
        doc.csvNote = 'size';
        view(doc, 'source');
        showBar(doc);
      } else view(doc, 'preview', { explicit: false });
    } else if (JSON_FILE.test(doc.path)) {
      view(doc, startView ?? (doc.line || doc.editor.large() ? 'source' : doc.view || 'source'));
    } else if (HTML.test(doc.path) && !poly.browser?.available) {
      view(doc, startView ?? (doc.line || doc.editor.large() ? 'source' : doc.view || 'source'));
    }
    doc.foot.append(buildLangButton(doc), doc.zoomBox);
    if (doc.zoom !== 100) applyTextZoom(doc);
    syncZoomBadge(doc);
  }
  // What a text file's tab shows once its editor is made: its facts in its foot, its options in its menu, a Markdown
  // file's views, an HTML file's Open in default browser, and the syntax-mode picker in its foot.
  function dress(doc) {
    facts(doc);
    // A large file opens with coloring, wrapping and folding off, and says so with VS Code's notice and its way to turn
    // them on (`largeFileOptimizations.ts`: "… have been turned off for this large file in order to reduce memory usage and
    // avoid freezing or crashing.", "Forcefully Enable Features"), here for this tab. The notice goes with its tab, and
    // with any change of chat; the file's ⋯ keeps the way to turn them on (`doc.options`).
    const turnOn = () => {
      doc.editor?.features();
      doc.unnotice?.();
      doc.unnotice = null;
      if (doc.langButton) { doc.langButton.disabled = false; doc.langButton.title = 'Syntax mode'; }
    };
    if (doc.editor.large()) doc.unnotice = poly.ui.toast(`${kit.base(doc.path)}: coloring, wrapping and folding are off for this large file, to keep Poly from freezing.`, {
      action: 'Turn on', run: turnOn,
    });
    doc.options = () => optionsFor(doc);
    syncFooter(doc);
  }
  // Insert the active editor selection into the composer (unsent, visible before sending): for Claude Code, uses its
  // native `@path#start-end` mention (which Claude Code resolves directly to those lines); for Codex and other agents
  // (or paths containing spaces, or untitled docs), inserts a fenced snippet headed by the file path and line range.
  // Files in secondary project folders use their absolute path.
  function addSelection(doc, range) {
    const agent = poly.state.chat?.selection?.agent || poly.state.settings?.start?.agent || 'claude';
    const path = doc.folder ? `${trim(doc.folder)}/${doc.path}` : doc.path;
    const lines = range.from === range.to ? `${range.from}` : `${range.from}-${range.to}`;
    // "Chat" comes to the front, so that what was added is seen before it is sent, as Checks' prompts do (`prepare`).
    poly.tabs.front('chat');
    if (agent === 'claude' && !doc.untitled && !/\s/.test(path)) { poly.composer?.insert(`@${path}#${lines} `); poly.composer?.focus?.(); return; }
    const body = String(range.text).replace(/\r\n?/g, '\n').replace(/\n+$/, '');
    const fence = '`'.repeat(Math.max(3, ...(body.match(/`+/g) || []).map(run => run.length + 1)));
    const lang = doc.untitled ? (doc.language || '') : '';
    poly.composer?.insert(`${path}:${lines}\n${fence}${lang}\n${body}\n${fence}\n`);
    poly.composer?.focus?.();
  }
  // ⌘K finds it as Add Selection to Message; ⌥K in the editor is its key (`editor.js`).
  // Find in a Markdown file's drawn page (⌘F, ⌘G, ⇧⌘G), the chat's find bar at its top, as VS Code's and Orca's previews
  // find in what they draw (Orca `MarkdownPreviewSearchBar.tsx`); its text views keep CodeMirror's own.
  const focusedPreview = () => open.find(item => item.view === 'preview' && MARKDOWN.test(item.path) && item.el?.contains(document.activeElement));
  let findCode = null;
  async function findInPreview(doc) {
    if (!doc.find) {
      findCode ||= import('../final-frame/find.js').catch(error => { findCode = null; throw error; });
      const { createFind } = await findCode;
      doc.find ||= createFind({
        make, svg: kit.icon, button: (className, text, run) => button(text, className, run),
        findAs: { label: 'Find in file', paint: ['doc-find', 'doc-find-current'] },
        get log() { return doc.page || doc.preview; },
        get scroller() { return doc.preview; },
        hasEarlier: () => false, loadEarlier: async () => false, render() {},
        composer: { focus: () => doc.preview?.focus({ preventScroll: true }) },
      });
    }
    if (doc.view !== 'preview' || !doc.preview) return;
    if (doc.find.bar.parentNode !== doc.preview) doc.preview.prepend(doc.find.bar);
    doc.find.open();
  }
  poly.commands.register('file.find-in-preview', { title: 'Find in Preview', key: '⌘F', run: () => {
    const doc = focusedPreview();
    if (!doc) return false;
    findInPreview(doc).catch(shell.fail);
    return true;
  } });
  const stepFind = direction => {
    const doc = focusedPreview();
    if (!doc?.find?.isOpen()) return false;
    doc.find.step(direction);
    return true;
  };
  poly.commands.register('file.find-next-in-preview', { title: 'Find Next in Preview', key: '⌘G', run: () => stepFind(1) });
  poly.commands.register('file.find-prev-in-preview', { title: 'Find Previous in Preview', key: '⇧⌘G', run: () => stepFind(-1) });
  poly.commands.register('file.add-to-message', { title: 'Add Selection to Message', run: () => {
    const doc = open.find(item => item.editor && item.body?.contains(document.activeElement)) || open.find(item => item.editor?.selection());
    const range = doc?.editor?.selection();
    if (!range) return false;
    addSelection(doc, range);
    return true;
  } });
  // Markdown view modes: defaults to Preview and remembers the last chosen view. Preview is the drawn page alone, read
  // only, as VS Code's `markdown.togglePreview` shows it; Side by side draws it beside the text. Both use
  // `conversation.js` `renderMarkdown` (loaded lazily), links and images relative to the file's folder (`cwd`). Live
  // draws the Markdown inside the CodeMirror editor as it is edited (`previewIn`). A saved "preview" (once the live
  // editor) is the drawn page. Jumping to a line switches to Source.
  let markdownView = poly.store.get('markdown-view', 'preview');
  // The view a Markdown file is edited in, back from Preview (⇧⌘V, a double-click): its own last, else the last chosen.
  let markdownEdit = poly.store.get('markdown-edit-view', 'source');
  const editViewOf = doc => doc.editView || (['live', 'split', 'source'].includes(markdownEdit) ? markdownEdit : 'source');
  const chooseMarkdownView = next => {
    markdownView = next;
    poly.store.set('markdown-view', next);
    if (next !== 'preview') { markdownEdit = next; poly.store.set('markdown-edit-view', next); }
  };
  function hideBlame(doc) {
    doc.blame?.remove(); doc.blame = null; doc.body?.classList.remove('wb-blaming');
  }
  async function toggleBlame(doc) {
    if (doc.blame) { hideBlame(doc); return; }
    if (doc.blaming) return;
    doc.blaming = true;
    try {
      await save(doc);
      if (doc.dirty || doc.conflict) throw new Error('Save or resolve this file before showing Git blame.');
      const rows = await poly.get(query(doc, '/api/files/blame'));
      if (doc.leaving) return;
      const table = make('table', 'wb-blame');
      table.setAttribute('aria-label', 'Git blame');
      for (const row of rows) {
        const tr = make('tr');
        const details = make('td', 'wb-blame-who');
        const uncommitted = /^0+$/.test(row.hash);
        details.textContent = uncommitted ? 'Uncommitted' : `${row.author} · ${row.date.slice(0, 10)}`;
        details.title = `${row.hash}\n${row.author}\n${row.date}\n${row.summary}`;
        const number = make('td'); number.append(button(String(row.line), 'wb-link', () => { hideBlame(doc); if (doc.view && doc.view !== 'source') view(doc, 'source'); doc.editor.goto(row.line); }));
        const text = make('td', 'wb-blame-text', row.text);
        tr.append(details, number, text); table.append(tr);
      }
      doc.blame = table; doc.body.append(table); doc.body.classList.add('wb-blaming');
    } catch (error) { shell.fail(error); } finally { doc.blaming = false; }
  }
  let renderer = null;
  const markdownRenderer = () => {
    renderer ||= import('../conversation.js');
    renderer.catch(() => { renderer = null; });
    return renderer;
  };
  function drawSvg(doc) {
    if (!doc.editor || doc.view !== 'preview') return;
    if (!doc.svgStage) {
      doc.svgStage = make('div', 'wb-svg-stage wb-doc-picture');
      const img = make('img', 'wb-image');
      img.alt = kit.base(doc.path);
      img.addEventListener('load', () => {
        doc.svgSize = img.naturalWidth && img.naturalHeight ? `${img.naturalWidth} × ${img.naturalHeight}` : null;
        facts(doc);
      });
      img.addEventListener('error', () => {
        if (doc.leaving || doc.view !== 'preview') return;
        doc.svgSize = null;
        facts(doc);
        const notice = make('div', 'wb-placeholder');
        notice.append(make('p', 'wb-placeholder-words', 'This SVG can’t be previewed — check its XML syntax.'),
          button('View source', 'btn', () => { view(doc, 'source', { explicit: true }); doc.editor?.focus(); }));
        doc.svgStage.replaceChildren(notice);
      });
      doc.svgImg = img;
      doc.svgStage.replaceChildren(img);
      doc.svgZoom = createImageStage(doc.svgStage, img, { onChange: () => syncZoomBadge(doc) });
    } else if (!doc.svgImg.isConnected) {
      doc.svgStage.replaceChildren(doc.svgImg);
    }
    if (!doc.svgStage.isConnected) doc.body.append(doc.svgStage);
    const nextUrl = svgDataUrl(doc.editor.text());
    if (doc.svgImg.src === nextUrl) {
      if (doc.svgZoom?.state().loaded) doc.svgZoom.refresh();
      else { doc.svgImg.src = ''; doc.svgImg.src = nextUrl; }
    } else doc.svgImg.src = nextUrl;
  }
  function drawCsv(doc, { explicit = false } = {}) {
    if (!doc.editor || doc.view !== 'preview') return true;
    const delimiter = TSV.test(doc.path) ? '\t' : ',';
    const parsed = parseDelimited(doc.editor.text(), delimiter, CSV_MAX_ROWS);
    if (!explicit && parsed.truncated) {
      doc.csvNote = 'rows';
      return false;
    }
    doc.csvNote = null;
    doc.csvWrap ||= make('div', 'wb-csv-wrap');
    if (!parsed.rows.length) {
      doc.csvMeta = { rows: 0, cols: 0, truncated: false };
      doc.csvWrap.replaceChildren(make('p', 'wb-held', 'This table is empty.'));
    } else {
      const [header, ...bodyRows] = parsed.rows;
      const cols = Math.max(parsed.cols, header.length);
      doc.csvMeta = { rows: bodyRows.length, cols, truncated: parsed.truncated };
      const frag = document.createDocumentFragment();
      if (parsed.truncated) {
        const note = make('div', 'wb-csv-note', `Showing the first ${CSV_MAX_ROWS.toLocaleString()} rows.`);
        note.append(button('View source', 'wb-link', () => { view(doc, 'source', { explicit: true }); doc.editor?.focus(); }));
        frag.append(note);
      }
      const table = make('table', 'wb-csv-table');
      table.setAttribute('aria-label', kit.base(doc.path));
      const thead = make('thead');
      const headTr = make('tr');
      const numTh = make('th', 'wb-csv-number', '#');
      numTh.scope = 'col';
      headTr.append(numTh);
      for (let c = 0; c < cols; c += 1) {
        const th = make('th', '', header[c] ?? '');
        th.scope = 'col';
        headTr.append(th);
      }
      thead.append(headTr);
      const tbody = make('tbody');
      bodyRows.forEach((cells, idx) => {
        const tr = make('tr');
        tr.append(make('td', 'wb-csv-number', String(idx + 1)));
        for (let c = 0; c < cols; c += 1) tr.append(make('td', '', cells[c] ?? ''));
        tbody.append(tr);
      });
      table.append(thead, tbody);
      frag.append(table);
      doc.csvWrap.replaceChildren(frag);
    }
    if (!doc.csvWrap.isConnected) doc.body.append(doc.csvWrap);
    return true;
  }
  function drawJson(doc) {
    if (!doc.editor || doc.view !== 'preview') return;
    doc.jsonCleanup?.();
    doc.jsonCleanup = null;
    if (!doc.jsonWrap) {
      doc.jsonWrap = make('div', 'wb-json-wrap');
      doc.jsonWrap.tabIndex = -1;
    }
    const raw = doc.editor.text();
    const byteSize = raw.length > JSON_MAX_BYTES ? raw.length : new TextEncoder().encode(raw).length;
    if (byteSize > JSON_MAX_BYTES) {
      doc.jsonMeta = null;
      const notice = make('div', 'wb-placeholder');
      notice.append(
        make('p', 'wb-placeholder-words', 'This file is too large for Tree view.'),
        button('View source', 'btn', () => { view(doc, 'source', { explicit: true }); doc.editor?.focus(); }),
      );
      doc.jsonWrap.replaceChildren(notice);
      if (!doc.jsonWrap.isConnected) doc.body.append(doc.jsonWrap);
      return;
    }
    if (!doc.jsonWrap.isConnected) doc.body.append(doc.jsonWrap);
    const stamp = (doc.jsonRenderSeq = (doc.jsonRenderSeq || 0) + 1);
    void loadJsonTree().then(({ renderJsonTree }) => {
      if (doc.jsonRenderSeq !== stamp || !doc.editor || doc.view !== 'preview' || !doc.jsonWrap?.isConnected) return;
      doc.jsonCleanup?.();
      doc.jsonCleanup = null;
      const currentRaw = doc.editor.text();
      const result = renderJsonTree(doc.jsonWrap, currentRaw, {
        jsonl: JSONL.test(doc.path),
        onSource: () => { view(doc, 'source', { explicit: true }); doc.editor?.focus(); },
        toast: msg => poly.ui.toast(msg),
        onError: shell.fail,
      });
      doc.jsonMeta = result.summary ? { summary: result.summary } : null;
      doc.jsonCleanup = result.dispose;
      facts(doc);
    }).catch(error => {
      if (doc.jsonRenderSeq !== stamp) return;
      shell.fail(error);
    });
  }
  function sendHtmlPreview(doc) {
    if (!doc.htmlFrame?.contentWindow || !doc.htmlReady || !doc.editor || doc.view !== 'preview') return;
    doc.htmlFrame.contentWindow.postMessage({ type: 'poly-html-preview', html: doc.editor.text() }, '*');
  }
  function drawHtml(doc) {
    if (!doc.editor || doc.view !== 'preview') return;
    if (!doc.htmlFrame) {
      doc.htmlReady = false;
      doc.htmlFrame = make('iframe', 'wb-html-preview');
      doc.htmlFrame.setAttribute('sandbox', 'allow-scripts');
      doc.htmlFrame.title = kit.base(doc.path);
      doc.htmlFrame.src = '/final-files/html-preview.html';
      const onMessage = event => {
        if (event.source !== doc.htmlFrame?.contentWindow) return;
        if (event.data?.type !== 'poly-html-preview-ready') return;
        doc.htmlReady = true;
        sendHtmlPreview(doc);
      };
      window.addEventListener('message', onMessage);
      doc.htmlCleanup = () => {
        window.removeEventListener('message', onMessage);
        doc.htmlCleanup = null;
        doc.htmlReady = false;
      };
    }
    if (!doc.htmlFrame.isConnected) {
      doc.htmlReady = false;
      doc.body.append(doc.htmlFrame);
    } else if (doc.htmlReady) {
      sendHtmlPreview(doc);
    }
  }
  function view(doc, mode, { explicit = false } = {}) {
    hideBlame(doc);
    if (MARKDOWN.test(doc.path)) {
      const was = doc.view;
      // The line at the top goes with the switch, from the text to the page and back (VS Code's preview and editor keep
      // each other's line in sight, `scroll-sync.ts`).
      const top = was === mode ? null : was === 'preview' ? previewLineAt(doc) : doc.editor?.topLine();
      doc.svgStage?.remove();
      doc.csvWrap?.remove();
      doc.jsonWrap?.remove();
      doc.view = mode;
      if (mode !== 'preview') { doc.editView = mode; doc.find?.close(false); }
      doc.body.classList.toggle('wb-previewing', mode === 'preview');
      doc.body.classList.toggle('wb-preview-editing', mode === 'split');
      previewIn(doc, mode === 'live');
      if (mode === 'split' || mode === 'preview') drawPreview(doc, mode === 'preview' ? top : null); else doc.preview?.remove();
      if (was === 'preview' && mode !== 'preview' && top) doc.editor?.showLine(top);
    } else if (SVG.test(doc.path)) {
      const next = mode === 'preview' ? 'preview' : 'source';
      doc.view = next;
      doc.body.classList.toggle('wb-previewing', next === 'preview');
      if (next === 'preview') drawSvg(doc);
      else doc.svgStage?.remove();
    } else if (CSV.test(doc.path)) {
      const next = mode === 'preview' ? 'preview' : 'source';
      doc.view = next;
      if (next === 'preview') {
        const ok = drawCsv(doc, { explicit });
        if (!ok) {
          doc.view = 'source';
          doc.body.classList.remove('wb-previewing');
          doc.csvWrap?.remove();
          showBar(doc);
        } else {
          doc.body.classList.add('wb-previewing');
          showBar(doc);
        }
      } else {
        doc.body.classList.remove('wb-previewing');
        doc.csvWrap?.remove();
        showBar(doc);
      }
    } else if (JSON_FILE.test(doc.path)) {
      const next = mode === 'preview' || mode === 'tree' ? 'preview' : 'source';
      doc.view = next;
      doc.body.classList.toggle('wb-previewing', next === 'preview');
      if (next === 'preview') drawJson(doc);
      else {
        doc.jsonCleanup?.();
        doc.jsonCleanup = null;
        doc.jsonWrap?.replaceChildren();
        doc.jsonWrap?.remove();
      }
    } else if (HTML.test(doc.path) && !poly.browser?.available) {
      const next = mode === 'preview' ? 'preview' : 'source';
      doc.view = next;
      doc.body.classList.toggle('wb-previewing', next === 'preview');
      if (next === 'preview') drawHtml(doc);
      else doc.htmlFrame?.remove();
    } else {
      doc.view = mode;
    }
    if (doc.segButtons) {
      for (const [key, btn] of doc.segButtons) btn.setAttribute('aria-pressed', String(doc.view === key));
    }
    facts(doc);
    syncZoomBadge(doc);
    if (doc.zoom !== 100) doc.editor?.remeasure?.();
  }
  // Preview mode applies `final-files/markdown-preview.js` (loaded lazily on first Markdown preview) directly over the
  // live editor buffer so typing edits the file in place; Source and Side by side keep standard editor styling.
  let previewCode = null;
  async function previewIn(doc, on) {
    if (!on) { doc.editor?.preview(null); doc.metadata?.remove(); return; }
    try {
      previewCode ||= import('./markdown-preview.js');
      const { livePreview } = await previewCode;
      if (doc.view !== 'live' || !doc.editor) return;
      const { cwd, imageAddress } = markdownOptions(doc);
      // A clicked link opens as the drawn page's link to the same target opens (`renderMarkdown`'s, `openReference`):
      // drawn at once with Marked in, or, for a target holding `$` or `\`, once the renderer has drawn it.
      const open = async target => {
        try {
          await import('../final-conversation/marked.min.js');
          const { renderMarkdown } = await markdownRenderer();
          const drawn = renderMarkdown(`[link](${target})`, { cwd });
          const link = drawn.querySelector('.md-link') || await new Promise(resolve => new MutationObserver((records, watch) => {
            const found = drawn.querySelector('.md-link');
            if (found) { watch.disconnect(); resolve(found); }
          }).observe(drawn, { childList: true, subtree: true }));
          link.click();
        } catch (error) { shell.fail(error); }
      };
      // Display YAML front matter in a compact header bar above the editor.
      doc.metadata ||= make('div', 'wb-doc-meta');
      doc.el.insertBefore(doc.metadata, doc.body);
      doc.editor.preview(livePreview({ address: imageAddress, open, metadata: doc.metadata }));
    } catch (error) { previewCode = null; shell.fail(error); }
  }
  // The drawn page: a Markdown file's alone (Preview) or beside its source (Side by side); in Preview at `at`, the file's
  // line to show at its top. A double-click on it (not on a link) edits the file there, as VS Code's preview does
  // (`doubleClickToSwitchToEditor`), in the view last used to edit it.
  async function drawPreview(doc, at = null) {
    const shown = doc.view;
    if (shown !== 'split' && shown !== 'preview') return;
    const text = doc.editor.text();
    if (!doc.preview) {
      doc.preview = make('div', 'wb-fill item-tab wb-markdown');
      doc.preview.tabIndex = -1;
      doc.preview.addEventListener('dblclick', event => {
        if (doc.view !== 'preview' || event.target.closest?.('a, button, input, .find-bar')) return;
        const spot = previewLineAt(doc, event.clientY);
        view(doc, editViewOf(doc), { explicit: true });
        if (spot) doc.editor?.showLine(spot, true); else doc.editor?.focus();
      });
    }
    if (!doc.preview.isConnected) doc.body.append(doc.preview);
    const page = make('div', 'markdown');
    try {
      const { renderMarkdown } = await markdownRenderer();
      // A newer drawing, or another view shown meanwhile, has the last word.
      if (doc.view !== shown || doc.editor?.text() !== text) return;
      // The file's own page: its headings at their levels and a document's sizes (`files.css`), not a reply's.
      page.append(renderMarkdown(text, { ...markdownOptions(doc), document: true }));
    } catch (error) {
      page.replaceChildren(line(`The preview could not load: ${error?.message || error}`));
    }
    doc.page = page;
    doc.preview.replaceChildren(...(doc.find ? [doc.find.bar] : []), page);
    doc.find?.refresh();
    if (at > 1) whenLined(page, () => { if (doc.view === 'preview' && doc.page === page) showPreviewLine(doc, at); });
  }
  // Runs once the page's blocks carry their lines: Marked, math or front matter may draw them a moment later
  // (`conversation.js` `deferMarkdown`).
  function whenLined(page, then) {
    if (page.querySelector('[data-line]')) { then(); return; }
    const watch = new MutationObserver(() => { if (page.querySelector('[data-line]')) { watch.disconnect(); then(); } });
    watch.observe(page, { childList: true, subtree: true });
    setTimeout(() => watch.disconnect(), 5000);
  }
  // The drawn page's blocks, each with the file's line it starts on and its box now.
  const linedBlocks = doc => [...(doc.page?.querySelectorAll('[data-line]') || [])].map(block => ({ line: Number(block.dataset.line), box: block.getBoundingClientRect() }));
  // The file's line at height `y` of the drawn page (its top by default), between the blocks around it by how far into
  // them, as VS Code's preview finds it (`getEditorLineNumberForPageOffset`); null where nothing is drawn.
  function previewLineAt(doc, y = doc.preview?.getBoundingClientRect().top) {
    if (!doc.preview?.isConnected || !doc.preview.clientHeight) return null;
    const blocks = linedBlocks(doc);
    if (!blocks.length) return null;
    let index = blocks.findIndex(block => block.box.top > y) - 1;
    if (index === -2) index = blocks.length - 1;
    if (index < 0) return blocks[0].line;
    const here = blocks[index], next = blocks[index + 1];
    const span = (next?.line ?? here.line + 1) - here.line;
    const into = here.box.height ? Math.min(1, Math.max(0, (y - here.box.top) / here.box.height)) : 0;
    return Math.floor(here.line + into * span);
  }
  // The drawn page scrolled so that the file's `at` line is at its top (VS Code's `scrollToRevealSourceLine`).
  function showPreviewLine(doc, at) {
    const blocks = linedBlocks(doc);
    const index = blocks.findLastIndex(block => block.line <= at);
    if (index < 0) return;
    const here = blocks[index], next = blocks[index + 1];
    const into = next && next.line > here.line ? (at - here.line) / (next.line - here.line) : 0;
    const top = here.box.top + into * ((next ? next.box.top : here.box.bottom) - here.box.top);
    doc.preview.scrollTop += top - doc.preview.getBoundingClientRect().top;
  }
  // Resolve relative images in Markdown previews against the file's folder and serve project files via the raw-file
  // endpoint; external URLs and paths outside the project remain unchanged.
  function markdownOptions(doc) {
    const cwd = parentOf(`${doc.folder || doc.scope.folder}/${doc.path}`);
    return { cwd, imageAddress(source) {
      if (/^data:image\//i.test(source)) return source;
      let absolute;
      try {
        const url = new URL(source, `file://${encodeURI(cwd)}/`);
        if (url.protocol !== 'file:' || url.host) return null;
        absolute = decodeURIComponent(url.pathname);
      } catch { return null; }
      const own = trim(doc.scope.folder);
      const root = [own, ...(doc.folder ? [doc.folder] : []), ...(poly.state.project?.folders || []).filter(item => item.available !== false).map(item => trim(item.path))].find(item => within(item, absolute));
      if (!root) return null;
      return poly.url(kit.api('/api/files/raw', { path: within(root, absolute), folder: root === own ? undefined : root }, doc.scope));
    } };
  }
  const missing = error => error?.status === 404 || /ENOENT|no such file/i.test(error?.message || '');
  // Centered notice in a file tab body (non-text, oversized, memory/decode/load errors), clearing any image zoom classes.
  function placeholder(doc, text, ...controls) {
    doc.zoomControl?.dispose?.();
    doc.zoomControl = null;
    doc.imageEl = null;
    doc.options = null;
    doc.body.classList.remove('wb-doc-picture', 'wb-image-zoomed', 'wb-image-pannable', 'wb-dragging');
    const place = make('div', 'wb-placeholder');
    place.append(make('p', 'wb-placeholder-words', text), ...controls);
    doc.body.replaceChildren(place);
  }
  function failed(doc, error) {
    if (missing(error)) { gone(doc); return; }
    // What could not be shown does not zoom: the foot's control goes with it.
    doc.zoomControl?.dispose?.();
    doc.zoomControl = null;
    doc.imageEl = null;
    doc.options = null;
    doc.pdfWrap = null;
    syncZoomBadge(doc);
    // Browser memory failure fallback: offer opening the file in the system default app.
    if (error?.memory) {
      const item = openIn(doc, '');
      const control = button(item.label, 'btn', () => item.run?.());
      control.disabled = Boolean(item.disabled);
      if (item.title) control.title = item.title;
      placeholder(doc, error.message, control);
      return;
    }
    // Above the large-file confirmation limit, prompt with "Open Anyway" to load regardless of size.
    if (error?.status === 413 && !doc.anyway) {
      const anyway = button('Open Anyway', 'btn', () => { doc.anyway = true; doc.filled = false; fill(doc); });
      placeholder(doc, error.message, anyway);
      return;
    }
    if (error?.status === 415) {
      const item = openIn(doc);
      const control = button(item.label, 'btn', () => item.run?.());
      control.disabled = Boolean(item.disabled);
      if (item.title) control.title = item.title;
      placeholder(doc, PDF.test(doc.path) ? 'This PDF can’t be shown.' : 'This file is not text.', control);
      return;
    }
    placeholder(doc, error.message);
  }
  // Show a concise notice when a linked file no longer exists instead of raw system error text.
  function gone(doc) {
    poly.ui.toast(`${doc.path} no longer exists`);
    doc.leaving = true;
    poly.tabs.close(doc.id, { forget: true });
    open = open.filter(item => item !== doc);
    saveTabs();
    drop(doc);
  }
  // Detect non-LF line endings (`CRLF` or `CR`) matching `editor.js`'s line-ending preservation rule; null for LF.
  const lineEnding = text => (typeof text === 'string' && text.includes('\r\n') ? 'CRLF' : typeof text === 'string' && text.includes('\r') ? 'CR' : null);
  // "{size} · {lines} lines"; untitled docs show line count alone until saved; CSV Table & SVG Preview show table/dimensions.
  function facts(doc) {
    if (!doc.editor) return;
    const lines = doc.editor.lines();
    if (doc.untitled) {
      doc.facts.textContent = `${lines} ${lines === 1 ? 'line' : 'lines'}`;
      return;
    }
    // Show encoding where it is not plain UTF-8 ("UTF-8 with BOM") and line ending only when not LF (`CRLF` / `CR`).
    const eol = lineEnding(doc.saved);
    const meta = [doc.readOnly ? `${doc.readOnly}, read-only` : doc.bom ? 'UTF-8 with BOM' : '', eol || ''].filter(Boolean);
    const shown = meta.length ? ` · ${meta.join(' · ')}` : '';
    if (CSV.test(doc.path) && doc.view === 'preview' && doc.csvMeta) {
      const { rows, cols, truncated } = doc.csvMeta;
      doc.facts.textContent = `${size(doc.bytes ?? 0)} · ${rows.toLocaleString()}${truncated ? '+' : ''} ${rows === 1 ? 'row' : 'rows'} × ${cols} ${cols === 1 ? 'col' : 'cols'}${shown}`;
      return;
    }
    if (JSON_FILE.test(doc.path) && doc.view === 'preview' && doc.jsonMeta) {
      doc.facts.textContent = `${size(doc.bytes ?? 0)} · ${doc.jsonMeta.summary}${shown}`;
      return;
    }
    if (SVG.test(doc.path) && doc.view === 'preview' && doc.svgSize) {
      doc.facts.textContent = `${doc.svgSize} · ${size(doc.bytes ?? 0)}${shown}`;
      return;
    }
    doc.facts.textContent = `${size(doc.bytes ?? 0)} · ${lines} ${lines === 1 ? 'line' : 'lines'}${shown}`;
  }

  // Edit tracking and saving: when Auto save is enabled (`files.js` `autoSaveOn`), saves one second after the last
  // keystroke and immediately on ⌘S or tab close (large files save only on ⌘S, tab close, or tab switch to avoid
  // repeatedly writing huge buffers). When Auto save is off (the default), files save only on ⌘S and closing prompts
  // first (`closeDoc`). Unsaved tabs show a dirty indicator dot.
  const markTab = doc => { if (poly.tabs.has(doc.id)) poly.tabs.update(doc.id, { dirty: Boolean(doc.dirty) }); };
  function edited(doc) {
    // An untitled document is dirty while it holds any text, and clean again when emptied (VS Code's), and Auto save never
    // writes it: only its Save As does.
    if (doc.untitled) { doc.dirty = doc.editor.text() !== ''; markTab(doc); facts(doc); backUpSoon(doc); return; }
    doc.dirty = true;
    // Editing promotes a preview tab into a persistent tab.
    poly.tabs.keep?.(doc.id);
    doc.edits = true;
    if (doc.bar?.hidden && workingHere(doc)) showBar(doc);
    clearTimeout(doc.timer);
    doc.timer = null;
    markTab(doc);
    if (!doc.big && !doc.savingAs && autoSaveOn(poly)) doc.timer = setTimeout(() => save(doc), SAVE_AFTER);
    if (doc.view === 'split' || (doc.view === 'preview' && MARKDOWN.test(doc.path))) {
      clearTimeout(doc.previewTimer); doc.previewTimer = setTimeout(() => { if (doc.editor) drawPreview(doc); }, 180);
    }
  }
  async function save(doc, { force = false, closing = false } = {}) {
    if (doc.untitled) { await saveAs(doc, { closing }); return; }
    clearTimeout(doc.timer);
    doc.timer = null;
    if (!doc.editor || doc.readOnly || (doc.conflict && !force)) return;
    if (doc.saving) { doc.again = true; await doc.saving; return; }
    const text = doc.editor.text();
    if (text === doc.saved && !force) { doc.dirty = false; markTab(doc); return; }
    doc.saving = (async () => {
      try {
        // Send `mtime` and `hash` so the engine rejects writes over externally modified files without falsely rejecting
        // files whose mtime changed with identical content.
        const written = doc.bom ? `\ufeff${text}` : text;
        const result = await poly.post(kit.api('/api/files/write', { folder: doc.folder || undefined }, doc.scope), { path: doc.path, text: written, ...(force ? {} : { mtime: doc.mtime, ...(doc.hash ? { hash: doc.hash } : {}) }) });
        doc.mtime = result.mtime;
        doc.hash = result.hash ?? null;
        doc.saved = text;
        doc.failure = null;
        doc.bytes = new TextEncoder().encode(written).length;
        doc.conflict = false;
        doc.dirty = Boolean(doc.editor) && doc.editor.text() !== text;
        markTab(doc);
        showBar(doc);
        facts(doc);
        if (!poly.browser?.available && HTML.test(doc.path) && doc.view === 'preview') drawHtml(doc);
        else if (JSON_FILE.test(doc.path) && doc.view === 'preview') { drawJson(doc); facts(doc); }
        kit.emit('saved', doc.path);
      } catch (error) {
        if (error?.status === 409 && (await changedOnDisk(doc))) conflict(doc);
        else { doc.failure = error.message; shell.fail(`Couldn't save. ${error.message}`); }
        if (!doc.editor) unsaved.set(doc.key, keepOf(doc, text));
      } finally {
        doc.saving = null;
        if (doc.again) { doc.again = false; if (doc.dirty && !doc.conflict) save(doc); }
      }
    })();
    const saving = doc.saving;
    inFlight.add(saving);
    saving.finally(() => inFlight.delete(saving));
    await saving;
  }
  // Flush every dirty tab (large files, pending auto-save timers, and backgrounded chats) on Quit or window close
  // (`files.js` `saveAll` / `files.save-all`), sequentially and then awaiting in-flight saves. Returns `{ name, path,
  // why }` for anything still unsaved (disk conflicts, write errors, or unbacked-up untitled docs).
  const inFlight = new Set();
  // Count how many files `saveAll` would write, for the app's "Saving N files…" status (`files.unsaved`); saves nothing.
  // With Auto save off and `force` unset, dirty files report as unsaved so Quit prompts before discarding edits rather
  // than writing unasked. Untitled documents count only if hot-exit backup failed (`untitledUnkept`); backed-up ones
  // restore automatically after Quit.
  const unsavedCount = () => open.filter(doc => !doc.untitled && doc.editor && !doc.readOnly && (doc.timer || doc.dirty || doc.saving)).length
    + (ownsShared() ? unsaved.size : 0) + untitledUnkept().length;
  // The files whose edits are not on disk, by name and path, for the app's question at Quit (`files.unsaved`).
  const unsavedList = () => [
    ...open.filter(doc => !doc.untitled && doc.editor && !doc.readOnly && (doc.timer || doc.dirty)).map(doc => ({ name: kit.base(doc.path), path: pathOf(doc) })),
    ...(ownsShared() ? [...unsaved.keys()].map(key => { const ref = key.slice(key.indexOf('|') + 1); return { name: kit.base(ref), path: ref }; }) : []),
    ...untitledUnkept().map(name => ({ name, path: '' })),
  ];
  // An edit kept aside, its tab gone with its chat, written as its tab would write it: to that chat's file, refused where
  // the file changed on disk since it was read (its `mtime` and `hash`), so that a conflict stays one. Answers why it is
  // still not on disk, or null once it is.
  async function writeKept(key, entry) {
    try {
      await poly.post(kit.api('/api/files/write', { folder: entry.folder || undefined }, entry.scope), {
        path: entry.path, text: entry.bom ? `\ufeff${entry.text}` : entry.text, mtime: entry.mtime, ...(entry.hash ? { hash: entry.hash } : {}),
      });
      if (unsaved.get(key) === entry) unsaved.delete(key);
      kit.emit('saved', entry.path);
      return null;
    } catch (error) {
      if (error?.status === 409) { delete entry.kept; return 'It changed on disk since it was opened.'; }
      return error?.message || 'It could not be saved.';
    }
  }
  async function saveAll({ force = false } = {}) {
    const saving = force || autoSaveOn(poly);
    if (saving) for (const doc of [...open]) if (!doc.untitled && (doc.timer || doc.dirty)) await save(doc);
    while (inFlight.size) await Promise.allSettled([...inFlight]);
    const left = open.filter(doc => !doc.untitled && doc.editor && !doc.readOnly && (doc.conflict || doc.dirty)).map(doc => ({
      name: kit.base(doc.path), path: pathOf(doc), why: doc.conflict ? 'It changed on disk since it was opened.' : doc.failure || (saving ? 'It could not be saved.' : 'Auto save is off and it is not saved.'),
    }));
    // The edits kept from chats no longer on screen are saved too, wherever they are, as VS Code's Save All writes every
    // dirty model whether its editor is shown or not.
    if (ownsShared()) {
      for (const [key, entry] of [...unsaved]) {
        const ref = key.slice(key.indexOf('|') + 1);
        const why = saving && entry.scope ? await writeKept(key, entry) : entry.kept ? 'Auto save is off and it is not saved.' : 'It changed on disk since it was opened.';
        if (why) left.push({ name: kit.base(ref), path: ref, why });
      }
    }
    // An untitled document with text, here or kept with its chat, is never written at Quit: it has no name until the
    // person gives it one (`saveAs`). Kept by the storage, it comes back after Quit; else it is answered as not saved
    // (`untitledUnkept`), and Quit says so before its text is lost.
    for (const name of untitledUnkept()) left.push({ name, path: '', why: UNTITLED_WHY });
    return left;
  }
  // Auto save turned on (`files.js` `toggleAutoSave`): what waits for a save is saved now, as it would have been.
  function autoSaveChanged(on) {
    if (on) for (const doc of open) if (!doc.untitled && !doc.savingAs && doc.dirty && !doc.big && !doc.conflict) save(doc);
  }
  // Closing a tab whose edits are not saved, with Auto save off, asks Save, Don't Save or Cancel (core.js `askToSave`),
  // as Orca asks (`TerminalWorkspaceDialogs.tsx`, "Unsaved Changes") and a Mac app asks. An untitled document asks
  // whenever it holds text, Auto save on or off, as VS Code asks of one (`abstractFileDialogService.ts`
  // `showSaveConfirm`); its Save is its Save As.
  const asksToClose = doc => (doc.untitled ? Boolean(doc.dirty) : Boolean(doc.dirty && !doc.conflict && doc.editor && !doc.readOnly && !autoSaveOn(poly)));
  // A chat beside the middle's closed with such tabs (core.js `closeChatTab`): asked about once, then saved or let go.
  const unsavedFiles = () => open.filter(asksToClose).map(doc => kit.base(doc.path));
  async function settleUnsaved(choice) {
    const asked = open.filter(asksToClose);
    if (choice === 'discard') {
      for (const doc of asked) {
        // Don't Save lets an untitled document's text go: it is not kept with its chat for later.
        if (doc.untitled) { closeUntitled(doc); continue; }
        clearTimeout(doc.timer); doc.timer = null; doc.dirty = false; markTab(doc);
      }
      return true;
    }
    for (const doc of asked) await save(doc, { closing: true });
    return !asked.some(doc => doc.untitled || doc.dirty || doc.conflict);
  }
  // A file only touched since it was read (its `hash` the same) has not changed.
  const same = (doc, file) => file.mtime === doc.mtime || Boolean(file.hash && doc.hash && file.hash === doc.hash);
  async function changedOnDisk(doc) {
    const stop = new AbortController();
    try {
      const file = await readFile(query(doc, '/api/files/read'), stop.signal);
      return !same(doc, file);
    } catch { return true; } finally { stop.abort(); }
  }
  // Conflict state: the file changed on disk while holding unsaved user edits.
  function conflict(doc) {
    doc.conflict = true;
    showBar(doc);
  }
  // True when an agent turn is actively running in this file's folder, so the tab can show a concurrent-edit warning.
  function workingHere(doc) {
    if (outside(doc) || (doc.folder && !ofProject(doc.folder))) return false;
    const folder = doc.folder || doc.scope.folder;
    const chat = poly.state.chat && poly.state.chat.id === poly.state.chatId ? poly.state.chat : null;
    if (chat?.status === 'running' && trim(chat.cwd) === folder) return true;
    const project = poly.state.project;
    return Boolean(project && trim(project.path) === folder && (project.chats || []).some(item => !item.worktree && item.status === 'running'));
  }
  // Conflict bar and tab warning icon when edits cannot save cleanly: offers Compare, Reload, or Save anyway, plus a
  // notice when an agent is currently working in the same folder.
  function showBar(doc) {
    if (poly.tabs.has(doc.id)) poly.tabs.update(doc.id, { warning: doc.conflict });
    if (!doc.bar) return;
    const working = !doc.conflict && doc.edits && workingHere(doc);
    const csvBanner = !doc.conflict && !working && doc.csvNote && doc.view === 'source';
    doc.bar.hidden = !doc.conflict && !working && !csvBanner;
    doc.bar.classList.toggle('wb-doc-bar-note', working || csvBanner);
    if (doc.conflict) {
      doc.bar.replaceChildren(
        make('span', 'wb-doc-bar-words', 'This file changed on disk.'),
        button('Compare', 'btn', () => compare(doc)),
        button('Reload', 'btn', () => reload(doc)),
        button('Save anyway', 'btn', () => save(doc, { force: true })),
      );
    } else if (working) {
      doc.bar.replaceChildren(kit.icon('warning'), make('span', 'wb-doc-bar-words', 'An agent is working in this folder and may change this file too.'));
    } else if (csvBanner) {
      const words = doc.csvNote === 'rows'
        ? `This table has over ${CSV_MAX_ROWS.toLocaleString()} rows — opened as Source.`
        : 'This table is over 2 MB — opened as Source.';
      const actionLabel = doc.csvNote === 'rows' ? `Show first ${CSV_MAX_ROWS.toLocaleString()} rows` : 'Open table';
      doc.bar.replaceChildren(
        make('span', 'wb-doc-bar-words', words),
        button(actionLabel, 'btn', () => view(doc, 'preview', { explicit: true })),
      );
    } else doc.bar.replaceChildren();
  }
  poly.on('chat', () => { for (const doc of open) if (doc.edits) showBar(doc); });
  poly.on('index', () => { for (const doc of open) if (doc.edits) showBar(doc); });
  // ---- Compare: side-by-side diff of disk contents vs. unsaved buffer ----------------------------------------------------
  async function compare(doc) {
    let disk;
    try { disk = await readFile(query(doc, '/api/files/read')); disk.text = await disk.text(); } catch (error) { if (missing(error)) gone(doc); else shell.fail(error); return; }
    if (!doc.editor) return;
    const rows = lineDiff(disk.text.replace(/\r\n?/g, '\n').split('\n'), doc.editor.text().replace(/\r\n?/g, '\n').split('\n'));
    const id = `compare:${doc.id}`;
    const draw = host => {
      const bar = make('div', 'wb-doc-bar');
      const done = run => () => { run(); poly.tabs.close(id, { forget: true }); };
      bar.append(make('span', 'wb-doc-bar-words', `${kit.base(doc.path)}: on disk, then yours`),
        button('Reload', 'btn', done(() => reload(doc))), button('Save anyway', 'btn', done(() => save(doc, { force: true }))));
      const lines = make('div', 'wb-diff-lines');
      const CONTEXT = 3;
      const changed = rows.map(row => row.kind !== 'same');
      const near = index => changed.slice(Math.max(0, index - CONTEXT), index + CONTEXT + 1).some(Boolean);
      const lineOf = row => {
        const node = make('div', `wb-diff-line ${row.kind === 'same' ? '' : row.kind}`);
        node.append(make('span', 'wb-diff-comment'), make('span', 'wb-diff-number', row.left ? String(row.left) : ''), make('span', 'wb-diff-number', row.right ? String(row.right) : ''),
          make('span', 'wb-diff-sign', row.kind === 'add' ? '+' : row.kind === 'del' ? '−' : ''), make('span', 'wb-diff-text', row.text));
        return node;
      };
      // Unchanged lines away from a change fold into one row, opened by a click, as Changes' diff folds them.
      for (let index = 0; index < rows.length;) {
        if (near(index)) { lines.append(lineOf(rows[index])); index++; continue; }
        let end = index;
        while (end < rows.length && !near(end)) end++;
        const hidden = rows.slice(index, end);
        const gap = button(null, 'wb-diff-line hunk wb-diff-gap', () => gap.replaceWith(...hidden.map(lineOf)));
        gap.append(make('span', 'wb-diff-comment'), make('span', 'wb-diff-number'), make('span', 'wb-diff-number'), make('span', 'wb-diff-sign'), make('span', 'wb-diff-text', `Show ${hidden.length} unchanged ${hidden.length === 1 ? 'line' : 'lines'}`));
        lines.append(gap);
        index = end;
      }
      if (!changed.some(Boolean)) lines.append(line('No differences'));
      const scroll = make('div', 'wb-scroll wb-diff');
      scroll.append(lines);
      const page = make('div', 'wb-doc');
      page.append(bar, scroll);
      host.append(page);
    };
    poly.tabs.close(id, { forget: true });
    poly.tabs.open({ id, kind: 'diff', title: `${kit.base(doc.path)} ↔ disk`, tooltip: `${doc.folder ? doc.ref : doc.path}\nOn disk and yours`, mount: draw });
  }
  function refreshDualView(doc) {
    if ((doc.view === 'split' || doc.view === 'preview') && MARKDOWN.test(doc.path)) drawPreview(doc);
    else if (doc.view === 'preview' && SVG.test(doc.path)) drawSvg(doc);
    else if (doc.view === 'preview' && CSV.test(doc.path)) { drawCsv(doc, { explicit: true }); facts(doc); }
    else if (doc.view === 'preview' && JSON_FILE.test(doc.path)) { drawJson(doc); facts(doc); }
    else if (doc.view === 'preview' && HTML.test(doc.path) && !poly.browser?.available) drawHtml(doc);
  }
  async function reload(doc) {
    try {
      const file = await readFile(query(doc, '/api/files/read'));
      const text = await file.text();
      clearTimeout(doc.timer);
      doc.editor?.replace(text);
      hideBlame(doc);
      Object.assign(doc, { mtime: file.mtime, hash: file.hash, saved: text, bytes: file.size, dirty: false, conflict: false, edits: false, readOnly: readOnlyOf(file), bom: file.bom });
      doc.editor?.readOnly(doc.readOnly);
      markTab(doc);
      showBar(doc);
      facts(doc);
      refreshDualView(doc);
    } catch (error) {
      if (missing(error)) gone(doc); else shell.fail(error);
    }
  }
  // Refresh from disk: apply directly when the tab has no unsaved edits, otherwise show the conflict bar.
  async function recheck(doc) {
    if (doc.untitled || !doc.editor || doc.saving || doc.checking || doc.conflict) return;
    doc.checking = true;
    // Its facts come before its bytes: a file the same as it was is not read past them.
    const stop = new AbortController();
    try {
      const file = await readFile(query(doc, '/api/files/read'), stop.signal);
      if (!doc.editor) return;
      if (same(doc, file)) { doc.mtime = file.mtime; return; }
      if (doc.dirty || doc.timer) { conflict(doc); return; }
      const text = await file.text();
      if (!doc.editor) return;
      doc.editor.replace(text);
      hideBlame(doc);
      Object.assign(doc, { mtime: file.mtime, hash: file.hash, saved: text, bytes: file.size, readOnly: readOnlyOf(file), bom: file.bom });
      doc.editor.readOnly(doc.readOnly);
      facts(doc);
      refreshDualView(doc);
    } catch (error) {
      if (missing(error)) gone(doc);
    } finally {
      stop.abort();
      doc.checking = false;
    }
  }
  function drop(doc) {
    doc.unnotice?.();
    doc.unfollow?.();
    clearTimeout(doc.timer);
    clearTimeout(doc.previewTimer);
    clearDualView(doc);
    doc.zoomControl?.dispose?.();
    doc.zoomControl = null;
    doc.imageEl = null;
    doc.pdfWrap = null;
    doc.editor?.destroy();
    doc.editor = null;
    doc.el?.remove();
  }
  // Closing a tab saves first (when Auto save is on) and prompts on disk conflicts. With Auto save off, dirty tabs ask
  // Save / Don't Save / Cancel (`askToSave`); failed saves keep the tab open. Non-empty untitled docs prompt the same
  // way (Save runs Save As); empty untitled docs close immediately.
  async function closeDoc(doc, asked = null) {
    if (asksToClose(doc)) {
      const choice = asked || await shell.askToSave([kit.base(doc.path)]);
      if (!choice) return false;
      if (choice === 'save') { await save(doc, { closing: true }); if (doc.untitled || doc.dirty || doc.conflict) return false; }
    } else if (!doc.untitled) {
      if (doc.timer || doc.dirty) await save(doc);
      const lost = doc.conflict || unsaved.has(doc.key);
      if (lost && !(await poly.ui.confirm({ title: `Close ${kit.base(doc.path)}?`, body: 'Your edits are not saved: the file changed on disk.', confirm: 'Close', danger: true }))) return false;
    }
    if (doc.untitled) { untitledNames.delete(doc.untitled); forgetUntitled(doc); }
    unsaved.delete(doc.key);
    open = open.filter(item => item !== doc);
    drop(doc);
    queueMicrotask(saveTabs);
    return true;
  }
  // An untitled document taken out by this code, its text let go: Don't Save for a chat beside the middle's, or one
  // saved to a file already open in another tab (`becomeFile`).
  function closeUntitled(doc) {
    untitledNames.delete(doc.untitled);
    forgetUntitled(doc);
    doc.untitled = null;
    doc.dirty = false;
    doc.leaving = true;
    open = open.filter(item => item !== doc);
    if (poly.tabs.has(doc.id)) Promise.resolve(poly.tabs.close(doc.id, { forget: true })).finally(() => drop(doc)); else drop(doc);
  }
  // ---- Save As: untitled first save and existing files saved to a new path ----------------------------------------------
  // VS Code's Save As asks where (`textFileService.ts` `save`, `pickFileToSave`), in the system's own dialog by
  // default (`files.simpleDialog.enable` off), and offers a name (`suggestSavePath`). In the app, for a local chat of this
  // Mac, the Mac's own save panel (`pickWhere`). In a browser, which has no panel that answers a path, and for a chat of
  // another machine, whose folder no panel of this Mac can see, Poly's dialog asks for one path (`askWhere`), resolved
  // against the file's own folder (`locateForSave`, supporting secondary project folders). Directories are rejected before
  // offering Replace (`entryKind`), missing parent folders ask to be created (`makeFolders`), and no 0-byte orphan file is
  // pre-created before `/api/files/write`. Auto save is paused while Save As is open so the original file is never mutated
  // mid-dialog. The tab promotes in place (`becomeFile`), clearing Git blame and updating syntax highlighting, Markdown
  // preview, footer and Files tree cleanly.
  function activeDoc() {
    const focused = open.find(item => item.editor && item.el?.contains(document.activeElement));
    if (focused) return focused;
    const id = poly.tabs.active('file');
    const doc = id ? open.find(item => item.id === id) : null;
    return doc && poly.tabs.isShown(doc.id) && (doc.editor || doc.untitled) ? doc : null;
  }
  function locateForSave(raw, scope, folder = null) {
    let value = normalize(raw);
    if (!value || value.endsWith('/')) return null;
    const sameScope = scope.key === kit.scope()?.key;
    if (isAbsolute(value)) {
      value = resolveDots(value) || '';
      if (!cleanAbsolute(value)) return null;
      if (sameScope) {
        if (value.startsWith('/')) {
          const other = otherPlace(value) || cliPlace(value);
          if (other) return other;
          const rel = kit.relative(value);
          if (rel) return { folder: null, path: rel };
        }
        return { folder: null, path: value };
      }
      const rel = scope.folder ? within(scope.folder, value) : null;
      return { folder: null, path: rel || value };
    }
    const base = trim(folder || scope.folder || '');
    if (!base) return sameScope ? locate(value) : null;
    const full = resolveDots(`${base}/${value}`);
    if (!full || !cleanAbsolute(full)) return null;
    if (sameScope) {
      const other = otherPlace(full) || cliPlace(full);
      if (other) return other;
      const rel = kit.relative(full);
      if (rel) return { folder: null, path: rel };
      return { folder: null, path: full };
    }
    const rel = scope.folder ? within(scope.folder, full) : null;
    return { folder: null, path: rel || full };
  }
  const dirOf = value => {
    const slash = value.lastIndexOf('/');
    if (slash < 0) return '';
    return slash === 0 ? '/' : value.slice(0, slash);
  };
  async function entryKind(scope, target) {
    const dir = dirOf(target.path);
    const wanted = kit.base(target.path);
    const fold = value => (shell.isMac && !remoteNameFor(scope) ? value.toLowerCase() : value);
    const targetName = fold(wanted);
    let offset = 0;
    for (;;) {
      const page = await poly.get(kit.api('/api/files', { path: dir, offset: offset || undefined, folder: target.folder || undefined }, scope));
      const hit = (page.entries || []).find(entry => fold(entry.name) === targetName);
      if (hit) return hit.kind;
      if (page.nextOffset === null || page.nextOffset === undefined) return null;
      offset = page.nextOffset;
    }
  }
  function saveAs(doc, { closing = false } = {}) {
    if (!doc || doc.readOnly || (!doc.editor && !doc.untitled)) return Promise.resolve(false);
    if (doc.savingAs) return doc.savingAs;
    const run = (async () => {
      clearTimeout(doc.timer);
      doc.timer = null;
      if (doc.saving) await doc.saving;
      if (!doc.leaving && poly.tabs.has(doc.id)) poly.tabs.front(doc.id);
      const useNative = poly.app.canPickSave && !doc.scope?.foreign && !machine();
      return useNative ? pickWhere(doc, { closing }) : askWhere(doc, { closing });
    })();
    doc.savingAs = run;
    return run.finally(() => {
      if (doc.savingAs === run) doc.savingAs = null;
      if (!doc.untitled && !doc.leaving && doc.editor && !doc.readOnly && doc.dirty && !doc.big && !doc.conflict && !doc.timer && autoSaveOn(poly)) {
        doc.timer = setTimeout(() => save(doc), SAVE_AFTER);
      }
    });
  }
  // The name offered: for an existing file its basename; for an untitled document its first line (VS Code's
  // `updateNameFromFirstLine`: trimmed, spaces collapsed, at most 40 chars, holding a letter or digit) or "Untitled-N",
  // with the picked syntax mode's extension (`.txt` for plain text) where it has no extension of its own.
  function suggestName(doc) {
    if (!doc.untitled) return kit.base(doc.path);
    const first = untitledText(doc).split(/\r\n?|\n/, 1)[0].replace(/\u202E/g, '').trim().replace(/\s+/g, ' ');
    const words = Array.from(first).slice(0, 40).join('').replace(/[\s.]+$/, '');
    const name = /[\p{L}\p{N}]/u.test(words) && !/[/\\]/.test(words) ? words : doc.untitled;
    return /\.[^.\s]+$/.test(name) ? name : `${name}.${languageExt(doc.language || '')}`;
  }
  function startFolderFor(doc) {
    if (doc.untitled) return doc.scope.folder || '';
    if (outside(doc)) return doc.path.startsWith('/') ? dirOf(doc.path) : (doc.scope.folder || '');
    const base = trim(doc.folder || doc.scope.folder || '');
    const sub = parentOf(doc.path);
    return base && sub ? `${base}/${sub}` : base;
  }
  async function writeDocText(doc, place) {
    const text = untitledText(doc);
    const written = doc.bom ? `\ufeff${text}` : text;
    const result = await poly.post(kit.api('/api/files/write', { folder: place.folder || undefined }, doc.scope), { path: place.path, text: written });
    return { mtime: result.mtime, hash: result.hash ?? null, text, bytes: new TextEncoder().encode(written).length };
  }
  // The Mac's save panel, in the file's folder: it asks about a file already there itself (Replace), and its New Folder
  // makes a folder, so the file is written as it answers.
  async function pickWhere(doc, { closing = false } = {}) {
    let path;
    try {
      path = await poly.app.pickSaveFile({ folder: startFolderFor(doc), name: suggestName(doc) });
    } catch (error) {
      shell.fail(error);
      return false;
    }
    if (!path) return false;
    const place = locateForSave(path, doc.scope, doc.folder);
    if (!place) { shell.fail(new Error(`A file can't be saved at ${path}.`)); return false; }
    if (!doc.untitled && place.folder === doc.folder && place.path === doc.path) {
      await save(doc);
      return !doc.dirty && !doc.conflict;
    }
    let written;
    try { written = await writeDocText(doc, place); } catch (error) { shell.fail(error); return false; }
    await becomeFile(doc, place, written, { closing });
    return true;
  }
  // The folders a file's path names that are not there yet, made one by one from the top, those there already passed.
  async function makeFolders(doc, place) {
    const parts = parentOf(place.path).split('/');
    for (let count = 1; count <= parts.length; count += 1) {
      const path = parts.slice(0, count).join('/');
      if (!path) continue;
      try { await poly.post(kit.api('/api/files/mkdir', { folder: place.folder || undefined }, doc.scope), { path }); }
      catch (error) { if (error?.status !== 409) throw error; }
    }
  }
  async function askWhere(doc, { closing = false } = {}) {
    let value = doc.untitled ? suggestName(doc) : doc.path;
    const baseFolder = doc.folder || doc.scope?.folder || '';
    const baseName = kit.base(baseFolder);
    for (;;) {
      const field = make('input', 'input');
      field.value = value;
      field.placeholder = 'Filename or path';
      field.spellcheck = false;
      field.autocomplete = 'off';
      field.setAttribute('aria-label', 'File path');
      const bodyNodes = [];
      if (baseFolder) {
        const where = make('p', 'wb-save-where', `Save in ${baseName || baseFolder}`);
        where.title = baseFolder;
        bodyNodes.push(where);
      }
      bodyNodes.push(field);
      const answer = await shell.dialog({
        title: doc.untitled ? `Save ${doc.untitled} As` : 'Save As',
        body: bodyNodes,
        submit: 'Save',
        // After the dialog's own focus, which chooses the whole field, select just the basename before its extension.
        onOpen: () => queueMicrotask(() => {
          const start = field.value.lastIndexOf('/') + 1;
          const dot = field.value.lastIndexOf('.');
          field.setSelectionRange(start, dot > start ? dot : field.value.length);
        }),
        onSubmit: async () => {
          const typed = field.value.trim();
          if (!typed) throw new Error('Enter a file name or path.');
          const place = locateForSave(typed, doc.scope, doc.folder);
          if (!place) throw new Error(`A file can't be saved at ${typed}.`);
          if (!doc.untitled && place.folder === doc.folder && place.path === doc.path) return { typed, place, same: true };
          let kind;
          try {
            kind = await entryKind(doc.scope, place);
          } catch (error) {
            // The engine's 404: a folder of the path is not there (`resolveInside`).
            if (error?.status === 404 && parentOf(place.path)) return { typed, place, missing: true };
            throw error;
          }
          if (kind === 'directory') throw new Error(`${typed} is a folder.`);
          return { typed, place, exists: kind === 'file' };
        },
      });
      if (!answer) return false;
      value = answer.typed;
      if (answer.same) {
        await save(doc);
        return !doc.dirty && !doc.conflict;
      }
      if (answer.missing) {
        const agreed = await shell.dialog({ title: `The folder “${kit.base(parentOf(answer.place.path))}” doesn’t exist. Do you want to create it?`, submit: 'Create' });
        if (!agreed) continue;
        try { await makeFolders(doc, answer.place); } catch (error) { shell.fail(error); continue; }
      }
      if (answer.exists) {
        const replace = await shell.dialog({ title: `“${kit.base(answer.place.path)}” already exists. Do you want to replace it?`, submit: 'Replace', focusCancel: true });
        if (!replace) continue;
      }
      let written;
      try { written = await writeDocText(doc, answer.place); } catch (error) { shell.fail(error); return false; }
      await becomeFile(doc, answer.place, written, { closing });
      return true;
    }
  }
  // An untitled or existing document saved to a new path: its tab promotes in place (`poly.tabs.rename`) with its editor,
  // text and undo intact, clears any active Git blame overlay, updates language/Markdown preview/footer/Files tree, and
  // cleans up hot-exit untitled storage if it was untitled. Where another open tab already holds the destination path,
  // that duplicate tab closes cleanly so this editor becomes the single tab for that file.
  async function becomeFile(doc, place, { mtime, hash, text, bytes }, { closing = false } = {}) {
    const oldId = doc.id;
    const oldKey = doc.key;
    const wasUntitled = Boolean(doc.untitled);
    const nextRef = refOf(place);
    const nextId = `file:${doc.scope.key}|${nextRef}`;
    const nextKey = `${doc.scope.key}|${nextRef}`;
    const duplicate = open.find(item => item !== doc && item.id === nextId);
    if (duplicate && closing) {
      clearTimeout(duplicate.timer);
      duplicate.timer = null;
      unsaved.delete(duplicate.key);
      if (duplicate.editor) {
        duplicate.editor.replace(text);
        duplicate.editor.readOnly(false);
        hideBlame(duplicate);
      }
      Object.assign(duplicate, { mtime, hash, saved: text, bytes, dirty: false, conflict: false, edits: false, readOnly: null, failure: null });
      markTab(duplicate);
      showBar(duplicate);
      facts(duplicate);
      if (duplicate.editor) refreshDualView(duplicate);
      if (wasUntitled) {
        untitledNames.delete(doc.untitled);
        forgetUntitled(doc);
      }
      unsaved.delete(oldKey);
      Object.assign(doc, { untitled: null, dirty: false, conflict: false, failure: null });
      tree.lists.delete(listKey(place.folder, parentOf(place.path)));
      if (visible) {
        if (mode === 'names' && filteringTree()) filterTree();
        else render();
      } else if (tree.key && tree.key === kit.scope()?.key) render();
      kit.emit('saved', place.path);
      return;
    }
    if (duplicate) {
      duplicate.leaving = true;
      unsaved.delete(duplicate.key);
      await poly.tabs.close(duplicate.id, { forget: true });
      open = open.filter(item => item !== duplicate);
      drop(duplicate);
    }
    if (wasUntitled) {
      untitledNames.delete(doc.untitled);
      forgetUntitled(doc);
    }
    Object.assign(doc, {
      untitled: null, language: null, initial: null,
      path: place.path, folder: place.folder, ref: nextRef, id: nextId, key: nextKey,
      mtime, hash, saved: text, bytes, readOnly: null, conflict: false, edits: false, failure: null,
    });
    doc.dirty = Boolean(doc.editor) && doc.editor.text() !== text;
    unsaved.delete(oldKey);
    unsaved.delete(nextKey);
    hideBlame(doc);
    if (doc.editor) {
      doc.editor.readOnly(false);
      clearDualView(doc);
      if (!isDualMode(doc)) doc.view = undefined;
      doc.editor.setPath(doc.path);
    }
    const { title, tooltip } = tabOf(doc);
    if (oldId !== nextId) {
      const renamed = poly.tabs.rename(oldId, nextId);
      if (renamed) {
        poly.tabs.update(nextId, { title, tooltip, dirty: Boolean(doc.dirty), warning: false });
      } else if (!closing && poly.tabs.has(oldId)) {
        const oldEntry = poly.tabs.list().find(tab => tab.id === oldId);
        doc.leaving = true;
        await poly.tabs.close(oldId, { forget: true });
        doc.leaving = false;
        poly.tabs.open({ ...tabOf(doc), pane: oldEntry?.pane });
        markTab(doc);
      }
    } else {
      poly.tabs.update(doc.id, { title, tooltip, dirty: Boolean(doc.dirty), warning: false });
    }
    if (!closing) poly.tabs.keep?.(doc.id);
    if (doc.foot && doc.editor) {
      syncFooter(doc, { initialView: wasUntitled && !doc.view ? 'source' : undefined });
    }
    showBar(doc);
    facts(doc);
    saveTabs();
    tree.lists.delete(listKey(place.folder, parentOf(place.path)));
    if (visible) {
      if (mode === 'names' && filteringTree()) filterTree();
      else render();
    } else if (tree.key && tree.key === kit.scope()?.key) render();
    kit.emit('saved', doc.path);
    if (!closing && doc.editor) doc.editor.focus();
  }
  // Edits not yet saved and not about to be (a large file's, or any with Auto save off, or kept from another chat, or an
  // untitled document's text the storage could not keep) hold the page, as a browser asks before a page with unsaved
  // changes goes; an untitled document kept comes back after the reload, as VS Code's web hot exit vetoes no unload for
  // a backed-up one (`browser/workingCopyBackupTracker.ts` `onFinalBeforeShutdown`). Reload Window has asked already
  // (`files.js` `reloading`).
  const willPromptUnload = () => !reloading() && Boolean(
    open.some(doc => doc.dirty && !doc.untitled && (doc.big || !autoSaveOn(poly)))
    || (ownsShared() && unsaved.size)
    || untitledUnkept().length,
  );
  shell.addUnloadVeto(willPromptUnload);
  window.addEventListener('beforeunload', event => {
    if (willPromptUnload()) event.preventDefault();
  });

  // ---- Folder navigation & built-in Folder Browser tab -----------------------------------------------------------------
  const folderIdFor = (scope, absPath) => `folder:${scope.key}|${absPath}`;
  function nextFolderId(scope, absPath, taken = new Set(folderTabs.map(item => item.id))) {
    const baseId = folderIdFor(scope, absPath);
    let id = baseId;
    let suffix = 2;
    while (taken.has(id)) {
      id = `${baseId}#${suffix}`;
      suffix += 1;
    }
    taken.add(id);
    return id;
  }
  const folderLabel = absPath => {
    const clean = absPath === '/' || absPath === '~' ? absPath : trim(absPath);
    return clean === '/' || clean === '~' ? clean : clean.split('/').pop() || clean || 'Folder';
  };
  let folderTabModule = null;
  let folderOpsInstance = null;
  const loadFolderTab = () => (folderTabModule ||= Promise.all([import('./folder-tab.js'), import('./folder-ops.js')])
    .then(([tabMod, opsMod]) => ({ createFolderTab: tabMod.createFolderTab, createFolderOps: opsMod.createFolderOps }))
    .catch(error => { folderTabModule = null; throw error; }));

  function cleanDirPath(raw, baseFolder = null) {
    let value = normalize(raw);
    if (!value) return null;
    if (value !== '/' && value !== '~') value = value.replace(/\/+$/, '');
    if (value === '~' || value === '/') return value;
    if (!isAbsolute(value)) {
      const base = trim(baseFolder || kit.scope()?.folder || '');
      if (!base) return null;
      value = `${base}/${value.replace(/^\.\//, '')}`;
    }
    if (value.startsWith('~/') || value.startsWith('/')) {
      const resolved = resolveDots(value);
      if (!resolved) return null;
      if (resolved === '~/' || resolved === '~') return '~';
      return resolved === '/' ? '/' : resolved.replace(/\/+$/, '');
    }
    return null;
  }

  function locateFolder(input, folder = null, chatId = null, connection = null) {
    const activeScope = kit.scope();
    const foreign = typeof chatId === 'string' && chatId && chatId !== activeScope?.param?.[1];
    const scope = foreign
      ? { key: `chat:${chatId}`, param: ['chatId', chatId], folder: trim(folder || ''), name: kit.base(folder || '') || '', foreign: true, connection: connectionOfChat(chatId, connection) }
      : activeScope;
    if (!scope) return null;
    const abs = cleanDirPath(input, folder || scope.folder);
    if (!abs) return null;
    if (!foreign && abs.startsWith('/')) {
      const ownRoot = trim(scope.folder);
      if (ownRoot && (abs === ownRoot || within(ownRoot, abs))) {
        return { inTree: true, folder: null, rel: abs === ownRoot ? '' : within(ownRoot, abs), abs, scope, foreign: false, cli: false };
      }
      for (const other of otherFolders(poly, ownRoot)) {
        const rootPath = trim(other.path);
        if (rootPath && (abs === rootPath || within(rootPath, abs))) {
          return { inTree: true, folder: rootPath, rel: abs === rootPath ? '' : within(rootPath, abs), abs, scope, foreign: false, cli: false };
        }
      }
      for (const cliRoot of cliRoots()) {
        const rootPath = trim(cliRoot);
        if (rootPath && (abs === rootPath || within(rootPath, abs))) {
          return { inTree: true, folder: cliRoot, rel: abs === rootPath ? '' : within(rootPath, abs), abs, scope, foreign: false, cli: true };
        }
      }
    }
    return { inTree: false, folder: null, rel: null, abs, scope, foreign, cli: false };
  }

  async function ensureTreeEntry(folder, parentRel, childRel) {
    const key = listKey(folder, parentRel);
    let listing = tree.lists.get(key);
    if (!listing) {
      await load(folder, parentRel);
      listing = tree.lists.get(key);
    } else if (listing.loading && listing.promise) {
      await listing.promise;
    }
    // Load additional pages (capped) if the target child is beyond the first 200 entries.
    let pages = 0;
    while (childRel && listing && !listing.error && !listing.entries.some(entry => entry.path === childRel) && listing.next !== null && pages < 20) {
      pages += 1;
      await load(folder, parentRel, listing.next);
      listing = tree.lists.get(key);
    }
  }

  function flashRow(node) {
    if (!node) return;
    node.classList.remove('wb-row-flash');
    void node.offsetWidth;
    node.classList.add('wb-row-flash');
    const clear = () => node.classList.remove('wb-row-flash');
    node.addEventListener('animationend', clear, { once: true });
    setTimeout(clear, 1400);
  }

  async function revealInTree(resolved, { fallbackToFile = false, pane = undefined } = {}) {
    shown();
    const parts = resolved.rel ? resolved.rel.split('/') : [];
    const chain = [''];
    for (let i = 0; i < parts.length; i += 1) chain.push(parts.slice(0, i + 1).join('/'));
    let targetEntry = null;
    if (resolved.rel) {
      for (let i = 0; i < chain.length - 1; i += 1) {
        await ensureTreeEntry(resolved.folder, chain[i], chain[i + 1]);
      }
      const parentRel = chain[chain.length - 2];
      targetEntry = tree.lists.get(listKey(resolved.folder, parentRel))?.entries?.find(item => item.path === resolved.rel) || null;
      if (targetEntry?.kind === 'file' && fallbackToFile) {
        return openFile(resolved.folder ? resolved.rel : resolved.abs, { pane, folder: resolved.folder, ...(resolved.foreign ? { chatId: resolved.scope.param[1], connection: resolved.scope.connection || null } : {}) });
      }
    }
    panel().open('files');
    if (mode !== 'names') switchTo('names', false);
    if (filtered || treeFilter.value) { filtered = null; filtering += 1; treeFilter.value = ''; }
    if (resolved.cli && poly.store.get('files.agent-folders-open', false) !== true) {
      poly.store.set('files.agent-folders-open', true);
    }
    if (resolved.folder) tree.open.add(listKey(resolved.folder, ''));
    for (let i = 0; i < chain.length - 1; i += 1) tree.open.add(listKey(resolved.folder, chain[i]));
    const isDir = !resolved.rel || targetEntry?.kind === 'directory';
    if (isDir) tree.open.add(listKey(resolved.folder, resolved.rel));
    render();
    if (isDir) await ensureTreeEntry(resolved.folder, resolved.rel, null);
    render();
    requestAnimationFrame(() => {
      const targetKey = listKey(resolved.folder, resolved.rel);
      const targetNode = resolved.folder === null && resolved.rel === ''
        ? body.querySelector('.wb-row')
        : body.querySelector(`.wb-row[data-key="${CSS.escape(targetKey)}"]`);
      if (targetNode) {
        targetNode.scrollIntoView({ block: 'nearest' });
        flashRow(targetNode);
      } else if (resolved.folder === null && resolved.rel === '') {
        body.scrollTop = 0;
      }
    });
    return true;
  }

  function dropFolder(entry) {
    entry.ctrl?.destroy();
    entry.ctrl = null;
    entry.el?.remove();
    entry.el = null;
  }

  function getFolderOps(createFolderOps) {
    return (folderOpsInstance ||= createFolderOps({
      poly, kit, trim, within, otherFolders, cliRoots, outside, listKey, parentDir,
      getTree: () => tree, isVisible: () => visible, showingFound, render, getFolderTabs: () => folderTabs,
      getOpen: () => open, setOpen: next => { open = next; }, drop, save, follow, saveTabs,
      getCopied: () => copied, setCopied: next => { copied = next; }, copyEntry, pathOf, connectionFor, remoteNameFor,
      canOpenTerminalAt, openTerminalAt, openFile, openFolder, locateFolder, locate, chatPlace, refOf, viewerFor, HTML,
      menuReady, viewActions, openWithItem, openWith, copyPath, readFile, say: shell.fail,
    }));
  }

  function folderTabSpec(entry) {
    return {
      id: entry.id,
      kind: 'file',
      title: folderLabel(entry.path),
      tooltip: entry.path,
      mount: host => {
        const shellBox = make('div', 'wb-doc wb-folder-tab');
        shellBox.append(make('p', 'wb-held', 'Loading…'));
        entry.el = shellBox;
        host.append(shellBox);
        host.addEventListener('focusin', () => touch(entry));
        host.addEventListener('pointerdown', () => touch(entry), true);
        loadFolderTab().then(({ createFolderTab, createFolderOps }) => {
          if (entry.leaving || !shellBox.isConnected) return;
          const ops = getFolderOps(createFolderOps);
          const hostName = remoteNameFor(entry.scope);
          const isRemote = Boolean(hostName);
          const foreignArgs = () => (entry.foreign ? { chatId: entry.scope.param[1], connection: entry.scope.connection || null } : {});
          const ctrl = createFolderTab({
            poly, kit, scopeOf: () => entry.scope, path: entry.path, isRemote, hostName,
            canOpenTerminal: canOpenTerminalAt(entry.scope),
            projectRoots: () => (!entry.foreign && Array.isArray(poly.state.project?.folders)
              ? poly.state.project.folders.filter(folder => folder.available !== false).map(folder => ({ name: folder.name || folderLabel(folder.path), path: trim(folder.path) }))
              : []),
            onNavigate: nextPath => {
              entry.path = nextPath;
              const taken = new Set(folderTabs.filter(other => other !== entry).map(other => other.id));
              const wantedId = nextFolderId(entry.scope, nextPath, taken);
              if (wantedId !== entry.id && poly.tabs.rename(entry.id, wantedId)) entry.id = wantedId;
              poly.tabs.update(entry.id, { title: folderLabel(nextPath), tooltip: nextPath });
              saveTabs();
            },
            onNotDirectory: filePath => {
              if (entry.leaving) return;
              const paneId = poly.tabs.list().find(tab => tab.id === entry.id)?.pane;
              entry.leaving = true;
              poly.tabs.close(entry.id, { forget: true });
              folderTabs = folderTabs.filter(item => item !== entry);
              dropFolder(entry);
              saveTabs();
              openFile(filePath, { pane: paneId, ...foreignArgs() });
            },
            openFile: (filePath, opts = {}) => openFile(filePath, { ...opts, ...foreignArgs() }),
            previewFile: filePath => ops.previewFile(entry, filePath, isRemote, foreignArgs()),
            closePreview: tabId => ops.closePreview(entry, tabId),
            canPromote: filePath => !isRedirectViewer(filePath, isRemote),
            fileMenu: (item, helpers) => ops.entryMenu(entry, item, helpers, foreignArgs()),
            folderMenu: (item, helpers) => ops.entryMenu(entry, item, helpers, foreignArgs()),
            revealInFinder: dirPath => openWith('finder', { folder: null, path: dirPath, scope: entry.scope }).catch(shell.fail),
            openTerminal: dirPath => openTerminalAt(dirPath, entry.scope),
            createEntry: (kind, targetDir, name) => ops.createEntry(entry, kind, targetDir, name),
            renameEntry: (absPath, newName) => ops.renameEntry(entry, absPath, newName),
            trashEntries: entryList => ops.trashEntries(entry, entryList),
            duplicateEntry: absPath => ops.duplicateEntry(entry, absPath),
            copyEntry: item => ops.copyItem(entry, item),
            pasteInto: targetDir => ops.pasteInto(entry, targetDir),
            hasCopied: () => ops.canPasteInto(entry),
            downloadEntries: absPaths => ops.downloadEntries(entry, absPaths),
            uploadFiles: (targetDir, localPaths) => ops.uploadFiles(entry, targetDir, localPaths, isRemote),
            attachToChat: absPaths => ops.attachToChat(entry, absPaths),
          });
          entry.ctrl = ctrl;
          entry.el = ctrl.el;
          shellBox.replaceWith(ctrl.el);
        }, error => {
          if (!entry.leaving && shellBox.isConnected) shellBox.replaceChildren(line(`The folder browser could not load: ${error.message}`));
        });
        return () => {
          if (entry.leaving || !folderTabs.includes(entry)) return;
          folderTabs = folderTabs.filter(item => item !== entry);
          dropFolder(entry);
          saveTabs();
        };
      },
      focus: () => entry.ctrl?.focus(),
      closing: () => {
        if (entry.leaving) return true;
        folderTabs = folderTabs.filter(item => item !== entry);
        dropFolder(entry);
        queueMicrotask(saveTabs);
        return true;
      },
      menu: () => folderMenu(entry.ctrl?.path() || entry.path, { ...(entry.foreign ? { chatId: entry.scope.param[1], connection: entry.scope.connection || null } : {}), inTab: true }),
      reopen: () => openFolder(entry.ctrl?.path() || entry.path, { mode: 'tab', ...(entry.foreign ? { chatId: entry.scope.param[1], connection: entry.scope.connection || null } : {}) }),
    };
  }

  function openFolderTab(absPath, { pane = undefined, scope = kit.scope(), foreign = false, front = true, fresh = false } = {}) {
    if (!scope) return null;
    if (!foreign && current !== scope.key) setScope();
    if (!fresh) {
      const existing = folderTabs.find(item => item.foreign === foreign && item.scope.key === scope.key && (item.ctrl?.path() || item.path) === absPath);
      if (existing) {
        touch(existing);
        poly.tabs.open({ ...folderTabSpec(existing), pane, front });
        if (front) existing.ctrl?.refresh();
        return existing.id;
      }
    }
    const id = nextFolderId(scope, absPath);
    const entry = { id, path: absPath, scope, foreign, ctrl: null, el: null, leaving: false };
    touch(entry);
    folderTabs.push(entry);
    if (!foreign) saveTabs();
    poly.tabs.open({ ...folderTabSpec(entry), pane, front });
    return entry.id;
  }

  async function openFolder(input, { mode: openMode = 'auto', pane, folder = null, chatId = null, connection = null, fresh = false } = {}) {
    const resolved = locateFolder(input, folder, chatId, connection);
    if (!resolved) { poly.ui.toast(`${String(input || '').trim() || 'This path'} is not a folder Poly can open`); return null; }
    if (openMode === 'tree' || (openMode === 'auto' && resolved.inTree)) {
      if (resolved.inTree) return revealInTree(resolved, { fallbackToFile: openMode === 'auto', pane });
    }
    return openFolderTab(resolved.abs, { pane, scope: resolved.scope, foreign: resolved.foreign, front: true, fresh });
  }

  function folderMenu(input, { folder = null, chatId = null, connection = null, inTab = false } = {}) {
    const resolved = locateFolder(input, folder, chatId, connection);
    if (!resolved) return null;
    const remoteName = remoteNameFor(resolved.scope);
    const sameHost = canOpenTerminalAt(resolved.scope);
    const openSection = [
      ...(resolved.inTree ? [{ label: 'Reveal in Files', run: () => openFolder(resolved.abs, { mode: 'tree', folder, chatId, connection }) }] : []),
      ...(!inTab ? [{ label: 'Browse in tab', run: () => openFolder(resolved.abs, { mode: 'tab', folder, chatId, connection }) }] : []),
    ];
    const items = [
      ...openSection,
      ...(openSection.length ? ['-'] : []),
      remoteName
        ? { label: 'Reveal in Finder', disabled: true, title: `On ${remoteName}` }
        : { label: 'Reveal in Finder', run: () => openWith('finder', { folder: null, path: resolved.abs, scope: resolved.scope }).catch(shell.fail) },
      sameHost
        ? { label: 'Open terminal here', run: () => openTerminalAt(resolved.abs, resolved.scope) }
        : { label: 'Open terminal here', disabled: true, title: `On ${remoteName || 'another host'}` },
      '-',
      { label: 'Copy path', run: () => navigator.clipboard.writeText(resolved.abs).then(() => poly.ui.toast('Copied'), shell.fail) },
    ];
    return Promise.resolve(items);
  }

  // ---- Toggle preview (⇧⌘V) & In-document zoom (⌃= / ⌃- / ⌃0) ---------------------------------------------------------
  function togglePreview(focusedOnly = false) {
    const focused = open.find(item => item.editor && item.el?.contains(document.activeElement));
    const doc = focusedOnly ? focused : (focused || activeDoc());
    if (!doc || doc.untitled || !poly.tabs.isShown(doc.id)) return false;
    // A Markdown file: the drawn page, or back from it to the view it is edited in, as VS Code's
    // `markdown.togglePreview` goes between a file's preview and its editor (Source unless Live or Split was chosen).
    if (MARKDOWN.test(doc.path)) {
      const next = doc.view === 'preview' ? editViewOf(doc) : 'preview';
      chooseMarkdownView(next);
      view(doc, next, { explicit: true });
      if (next !== 'preview') doc.editor?.focus();
      else if (focused === doc) doc.preview?.focus({ preventScroll: true });
      return true;
    }
    if (SVG.test(doc.path) || CSV.test(doc.path) || JSON_FILE.test(doc.path)) {
      const next = doc.view === 'preview' ? 'source' : 'preview';
      view(doc, next, { explicit: true });
      if (next === 'source') doc.editor?.focus();
      else if (SVG.test(doc.path) && focused === doc) doc.svgStage?.focus({ preventScroll: true });
      else if (JSON_FILE.test(doc.path) && focused === doc) doc.jsonWrap?.focus({ preventScroll: true });
      return true;
    }
    if (HTML.test(doc.path)) {
      if (poly.browser?.available) {
        openHtml(doc, 'tab');
      } else {
        const next = doc.view === 'preview' ? 'source' : 'preview';
        view(doc, next, { explicit: true });
        if (next === 'source') doc.editor?.focus();
      }
      return true;
    }
    return false;
  }

  // A click on a document's or Folder Browser's tab uses it (`touch`), as a click inside it does.
  document.addEventListener('pointerdown', event => {
    const id = event.target?.closest?.('.pane-tab')?.dataset.tab;
    const item = id ? open.find(doc => doc.id === id) || folderTabs.find(entry => entry.id === id) : null;
    if (item) touch(item);
  }, true);
  // What a zoom key acts on here, `{ at, run(step) }`, or null: the document or Folder Browser tab holding the focus;
  // else, unless `focusedOnly`, the tab `tabId`; else, of those on screen that zoom, the one last focused, clicked (it
  // or its tab) or opened (`touch`), the front file tab of the pane last in focus first among equals. `at` ranks it
  // against other chats' Files beside (`files.js` `zoomDoc`).
  function zoomTarget({ focusedOnly = false, tabId = null } = {}) {
    const ofDoc = (doc, at = doc.touched || 0) => ({ id: doc.id, at, run: step => zoomDocTarget(doc, step) });
    const ofFolder = (entry, at = entry.touched || 0) => ({ id: entry.id, at, run: step => entry.ctrl.zoom(step) });
    const activeEl = document.activeElement;
    const focusedDoc = activeEl ? open.find(item => item.el?.contains(activeEl)) : null;
    if (focusedDoc && poly.tabs.isShown(focusedDoc.id)) return ofDoc(focusedDoc, Infinity);
    const focusedFolder = activeEl ? folderTabs.find(item => item.el?.contains(activeEl)) : null;
    if (focusedFolder?.ctrl && poly.tabs.isShown(focusedFolder.id)) return ofFolder(focusedFolder, Infinity);
    if (focusedOnly) return null;
    if (tabId) {
      const byDoc = open.find(item => item.id === tabId);
      if (byDoc && poly.tabs.isShown(byDoc.id)) return ofDoc(byDoc, Infinity);
      const byFolder = folderTabs.find(item => item.id === tabId);
      return byFolder?.ctrl && poly.tabs.isShown(byFolder.id) ? ofFolder(byFolder, Infinity) : null;
    }
    const front = poly.tabs.active('file');
    const shown = [
      ...open.filter(doc => poly.tabs.isShown(doc.id) && zoomOf(doc)).map(doc => ofDoc(doc)),
      ...folderTabs.filter(entry => entry.ctrl && poly.tabs.isShown(entry.id)).map(entry => ofFolder(entry)),
    ];
    return shown.sort((a, b) => (b.at - a.at) || (Number(b.id === front) - Number(a.id === front)))[0] || null;
  }
  function zoomDoc(step, options = {}) {
    const target = zoomTarget(options);
    return target ? target.run(step) : false;
  }

  poly.on('prefs', event => {
    if (event?.key !== 'code-font-size' && event?.key !== 'ui-font-size') return;
    queueMicrotask(() => {
      for (const doc of open) if (doc.editor && doc.zoom !== 100) applyTextZoom(doc);
      for (const item of folderTabs) item.ctrl?.reapplyZoom?.();
    });
  });

  // ---- Switching chats: detach outgoing tabs and restore incoming chat's tabs in their saved slots ----------------------
  function setScope() {
    const scope = kit.scope();
    const key = scope?.key || null;
    if (key === current) return;
    // Keep any file/folder tabs promoted when a new project chat becomes a real chat (`poly.tabs`), updating their ids in
    // place (`docFor`); close any unpromoted tabs.
    const listed = new Set(scope ? poly.tabs.list().map(tab => tab.id) : []);
    const staying = open.filter(doc => !doc.foreign && listed.has(doc.id) && poly.tabs.rename(doc.id, idIn(doc, scope)));
    open = open.filter(doc => !staying.includes(doc));
    const promotedFolderIds = new Set();
    const stayingFolders = [];
    for (const item of folderTabs) {
      if (item.foreign || !listed.has(item.id)) continue;
      const curPath = item.ctrl?.path() || item.path;
      const nextId = nextFolderId(scope, curPath, promotedFolderIds);
      if (poly.tabs.rename(item.id, nextId)) {
        item.nextId = nextId;
        stayingFolders.push(item);
      }
    }
    folderTabs = folderTabs.filter(item => !stayingFolders.includes(item));
    if (current) saveTabs();
    for (const doc of open) {
      // An untitled document goes with its chat and comes back with it where it stood, its text as it was: never written
      // to disk, never lost (`untitledKept`, its edit waiting written now; Quit counts it while the storage does not keep it).
      if (doc.untitled) {
        if (backupsDue.has(doc) || !doc.held) backUp(doc);
        untitledKept.set(current, [...(untitledKept.get(current) || []), { name: doc.untitled, text: untitledText(doc), language: doc.language || '', held: doc.held }]);
        doc.leaving = true;
        if (poly.tabs.has(doc.id)) Promise.resolve(poly.tabs.close(doc.id, { forget: listed.has(doc.id) })).finally(() => drop(doc)); else drop(doc);
        continue;
      }
      // What is unsaved goes on being saved; what cannot be is kept for when this chat is back, and so is what Auto save
      // off leaves for the person to save (`kept`), its tab marked again when it comes back (`edited`).
      if (!autoSaveOn(poly) && doc.dirty && !doc.conflict && doc.editor) unsaved.set(doc.key, keepOf(doc, doc.editor.text(), true));
      else if (doc.timer || doc.dirty) save(doc);
      if (doc.conflict && doc.editor) unsaved.set(doc.key, keepOf(doc, doc.editor.text()));
      doc.leaving = true;
      if (poly.tabs.has(doc.id)) Promise.resolve(poly.tabs.close(doc.id, { forget: listed.has(doc.id) })).finally(() => drop(doc)); else drop(doc);
    }
    for (const item of folderTabs) {
      item.leaving = true;
      if (poly.tabs.has(item.id)) Promise.resolve(poly.tabs.close(item.id, { forget: listed.has(item.id) })).finally(() => dropFolder(item)); else dropFolder(item);
    }
    open = staying;
    folderTabs = stayingFolders;
    current = key;
    if (!scope) return;
    for (const doc of staying) {
      const was = doc.scope.key;
      Object.assign(doc, { id: idIn(doc, scope), scope, key: doc.untitled ? idIn(doc, scope) : `${scope.key}|${doc.ref}` });
      // An untitled document staying with a chat just made moves to that chat's key.
      if (doc.untitled && was !== scope.key) { forgetUntitled(doc, was); backUp(doc); }
    }
    for (const item of stayingFolders) {
      const curPath = item.ctrl?.path() || item.path;
      Object.assign(item, { id: item.nextId || nextFolderId(scope, curPath), scope, path: curPath });
      delete item.nextId;
    }
    const restoredFolderIds = new Set(folderTabs.map(item => item.id));
    for (const ref of poly.store.get(tabsKey(key), []) || []) {
      if (ref && typeof ref === 'object' && ref.kind === 'folder' && typeof ref.path === 'string' && ref.path) {
        const id = nextFolderId(scope, ref.path, restoredFolderIds);
        const entry = { id, path: ref.path, scope, foreign: false, ctrl: null, el: null, leaving: false };
        folderTabs.push(entry);
        poly.tabs.open({ ...folderTabSpec(entry), front: false });
        continue;
      }
      const place = typeof ref === 'string' ? (isAbsolute(ref) ? keptPlace(ref) || (cleanAbsolute(ref) ? { folder: null, path: ref } : null) : { folder: null, path: ref })
        : typeof ref?.folder === 'string' && typeof ref.path === 'string' && within(ref.folder, `${ref.folder}/${ref.path}`) ? { folder: ref.folder, path: ref.path } : null;
      if (!place) continue;
      const doc = docFor(place, scope);
      open.push(doc);
      poly.tabs.open({ ...tabOf(doc), front: false });
    }
    // Its untitled documents, kept while it was off screen, or kept by the storage across a reload or a quit, read as the
    // storage holds them now (another tab of the backup may have written them since this page loaded).
    const kept = untitledKept.get(key) || [];
    const prefix = untitledKey(key, '');
    const stored = poly.store.keys(prefix).map(item => item.slice(prefix.length))
      .filter(name => name && !name.includes(':') && !kept.some(item => item.name === name) && !open.some(doc => doc.untitled === name))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      .map(name => {
        const raw = poly.store.get(untitledKey(key, name), '');
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          return { name, text: typeof raw.text === 'string' ? raw.text : '', language: typeof raw.language === 'string' ? raw.language : '', held: true };
        }
        return { name, text: typeof raw === 'string' ? raw : '', language: '', held: true };
      });
    for (const { name, text, language, held } of [...kept, ...stored]) {
      untitledNames.add(name);
      const doc = untitledDoc(name, scope, text, language);
      doc.held = held;
      open.push(doc);
      poly.tabs.open({ ...tabOf(doc), front: false });
      markTab(doc);
    }
    untitledKept.delete(key);
    if (staying.length || stayingFolders.length) saveTabs();
  }
  const onRoute = () => {
    setScope();
    if (cli.key !== (kit.scope()?.key || null)) readCli();
    if (visible) shown();
  };
  kit.on('route', onRoute);
  // Refresh open tabs and tree after agent edits, turn completion, or window focus.
  kit.on('changed', changed => {
    const refs = new Set(changed.map(path => locate(path)).filter(Boolean).map(refOf));
    for (const doc of open) if (refs.has(doc.ref)) recheck(doc);
  });
  kit.on('disk', () => {
    for (const doc of open) recheck(doc);
    if (visible && !showingFound()) refresh();
  });

  // Initialize for whichever chat is active when this module loads lazily.
  onRoute();
  // Context menu for files referenced outside the tree (changed files, diffs, chat links): Open in a tab first, then the
  // standard file menu. `input`, `folder`, and `chatId` match `openFile` (History session tabs pass their chat so actions
  // target that session's folder and machine). Returns a promise of menu items, or null if not an openable file.
  function fileMenu(input, { line: lineAt, folder, chatId = null, connection = null } = {}) {
    let place;
    if (typeof chatId === 'string' && chatId && chatId !== kit.scope()?.param?.[1]) {
      const found = chatPlace(input, folder, chatId, connection);
      place = found ? { folder: null, path: found.value, scope: found.scope } : null;
    } else {
      const here = locate(input, folder || null);
      place = here && kit.scope() ? { ...here, scope: kit.scope() } : null;
    }
    if (!place) return null;
    return menuReady(place).then(() => {
      const handler = viewerFor(place.path);
      const isExternalViewer = typeof handler === 'string' && handler.startsWith('external:');
      const hasViews = viewActions(place).length > 0;
      const openItem = lineAt || !hasViews || isExternalViewer
        ? [{ label: 'Open', run: () => openFile(input, { line: lineAt, folder, chatId, connection }) }]
        : [];
      return [...openItem, ...entryMenu(place)];
    });
  }
  return {
    // The panel's tab, listed by `files.js` where Changes put it before, is drawn here once this has arrived.
    mount(el) { el.append(root); shown(); },
    saveAll,
    unsavedCount,
    unsavedList,
    unsavedFiles,
    settleUnsaved,
    autoSaveChanged,
    openFile,
    openFolder,
    openTabOf,
    newFile,
    saveAs(doc = null) {
      const targetDoc = doc || activeDoc();
      if (!targetDoc || targetDoc.readOnly || (!targetDoc.editor && !targetDoc.untitled)) return false;
      void saveAs(targetDoc);
      return true;
    },
    saveActive() {
      const targetDoc = activeDoc();
      if (!targetDoc || targetDoc.readOnly || (!targetDoc.editor && !targetDoc.untitled)) return false;
      void save(targetDoc);
      return true;
    },
    quickOpen,
    fileMenu,
    folderMenu,
    togglePreview,
    zoomDoc,
    zoomTarget,
    // ⇧⌘E toggles the Files tab (shows it, or hides the right panel if already active).
    show() {
      if (panel().isOpen() && panel().active() === 'files') panel().toggle();
      else { panel().open('files'); (mode === 'contents' ? field : treeFilter).focus(); }
    },
    // Find in files from ⌘K: activate Files in Contents mode and focus its search input.
    findInFiles() {
      panel().open('files');
      if (mode !== 'contents') switchTo('contents', false);
      field.focus();
      field.select();
    },
    // ⌘L edits the path bar in a focused File Browser tab, or jumps to a line in a focused editor tab; elsewhere return
    // false so the composer handles ⌘L.
    gotoLine() {
      const activeEl = document.activeElement;
      const focusedFolder = activeEl ? folderTabs.find(item => item.el?.contains(activeEl)) : null;
      if (focusedFolder?.ctrl && poly.tabs.isShown(focusedFolder.id)) {
        focusedFolder.ctrl.focusPath?.();
        return true;
      }
      const doc = open.find(item => item.id === poly.tabs.active('file'));
      if (!doc?.editor || !poly.tabs.isShown(doc.id) || !doc.el?.contains(document.activeElement)) return false;
      if (doc.view === 'preview' || doc.view === 'live') view(doc, 'source');
      doc.editor.gotoLine();
      return true;
    },
  };
}
