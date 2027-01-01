// Poly's browser tab: a web page, a dev server on localhost, or an HTML file (local on this Mac or on a connected SSH
// host), in a tab of the middle's panes like any other tab, with a browser's own controls. The page itself is drawn by
// a web view of the app's own, laid over the tab's stage (`macos/Poly/Browser.swift`, `BrowserHost`), which loads local
// files via `loadFileURL` and remote files via its `poly-remote://` scheme handler so relative styles, scripts, modules,
// pictures, and `fetch` load as in a browser. Only in the Mac app: in the browser backup Poly's page is itself in a
// browser, and HTML files render inline in a sandboxed preview tab (`final-files/pane.js`).
//
// The chrome copies Orca's browser pane (`browser-pane/assemble-chrome/toolbar/browser-navigation-control-row.tsx`,
// `browser-reload-control.tsx`, `address-bar/browser-load-progress.tsx`, `navigate/browser-load-failure-overlay.tsx`,
// `shared/browser/navigation/browser-url.ts` and `browser-load-failure.ts`), re-implemented: Back, Forward, Reload (Stop
// while loading) as icons, the address filling the row with a thin line of the load's progress along its foot, Open in
// default browser; a load that failed says so in the tab, with Retry. Intentionally omits bookmarks, history list, and
// device-size presets.
import { poly, shell } from './core.js';

const { el } = poly.ui;
const call = (action, fields = {}) => window.webkit.messageHandlers.browser.postMessage({ action, ...fields });
const tabs = new Map();
const ZOOM_MIN = 50;
const ZOOM_MAX = 300;
const ZOOM_STEP = 10;
const clampZoom = value => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(Number(value) || 100)));
let lastFocusedId = null;

// ---- Addresses ----------------------------------------------------------------------------------------------------------
// What the address field takes, by Orca's rules (`browser-url.ts`, `normalizeBrowserNavigationUrl`): a dev server
// (`localhost:5173`) over http; a whole path (`/…`, `~/…`, `file:`) as a file of this Mac; a host with a port, or a
// dotted name, over https; any other words a search, with Orca's default engine.
const LOCAL = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[[0-9a-f:]+\])(?::\d+)?(?:[/?#].*)?$/i;
const HOST_PORT = /^([^\s/\\:@?#]+):\d+(?:[/?#].*)?$/;
const URL_LIKE = /^[^\s]+\.[a-z]{2,}(\/.*)?$/i;
const SEARCH = 'https://www.google.com/search?q=';
function stripPathQuotes(value) {
  if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
    const inner = value.slice(1, -1).trim();
    if (inner.startsWith('/') || inner === '~' || inner.startsWith('~/') || /^file:/i.test(inner)) return inner;
  }
  return value;
}
function target(text) {
  const value = stripPathQuotes(String(text || '').trim());
  if (!value) return null;
  if (value.startsWith('/') || value === '~' || value.startsWith('~/')) return { file: value };
  if (LOCAL.test(value)) return { url: new URL(`http://${value}`).href };
  const port = HOST_PORT.exec(value);
  if (port && port[1].includes('.')) {
    try { return { url: new URL(`${/\.localhost$/i.test(port[1]) ? 'http' : 'https'}://${value}`).href }; } catch { /* below */ }
  }
  try {
    const url = new URL(value);
    if (url.protocol === 'http:' || url.protocol === 'https:') return { url: url.href };
    if (url.protocol === 'file:') return { file: decodeURIComponent(url.pathname), explicitLocal: true };
    return null;
  } catch {
    const search = /\s/.test(value) || !(URL_LIKE.test(value) || value.includes('.') || value.includes(':'));
    if (!search) { try { return { url: new URL(`https://${value}`).href }; } catch { /* a search */ } }
    return { url: SEARCH + encodeURIComponent(value) };
  }
}
const trimmed = path => String(path || '').replace(/\/+$/, '');
function ownFor(tab) {
  return (tab && shell.chatTabs.all().find(chat => keyOf(chat.own) === tab.key)?.own) || poly.state;
}
function folderRootFor(file, own = poly.state) {
  const project = own?.project;
  if (!project) return null;
  const chat = own.chat && own.chat.id === own.chatId ? own.chat : null;
  const folders = [chat?.cwd, project.path, ...(Array.isArray(project.folders) ? project.folders.map(folder => folder.path) : [])].map(trimmed).filter(Boolean);
  return folders.filter(folder => file.startsWith(`${folder}/`)).sort((a, b) => b.length - a.length)[0] || null;
}
// The folder a file's page may read in: the project's folder that holds it (the deepest, a worktree's before its
// repository's), as the Codex app's file preview takes the workspace's; else the app takes the file's own folder.
function rootFor(file, own = poly.state) {
  if (!own?.project || own.project.connection) return null;
  return folderRootFor(file, own);
}
// Remote SSH scope for resolving POSIX paths typed into a browser tab: reuse the tab's active remote scope when
// present, or inherit the tab's own SSH chat/project scope so `/…` and `~/…` work in fresh (`⌘T`) tabs too.
function remoteContextFor(tab) {
  const own = ownFor(tab);
  if (tab.remote?.file) return { base: tab.remote, own };
  const project = own?.project || null;
  if (!project?.connection) return null;
  const scopeParam = own.chatId ? 'chatId' : 'projectId';
  const scopeValue = own.chatId || project.id;
  if (!scopeValue) return null;
  const hostName = (poly.state.connections || []).find(item => item.id === project.connection)?.name || project.connection;
  return { base: { root: null, scopeParam, scopeValue, folder: null, connection: project.connection, hostName }, own };
}
const where = tab => (tab.remote?.file ? { remote: tab.remote } : tab.file ? { file: tab.file, ...(tab.root ? { root: tab.root } : {}) } : { url: tab.url });
const shown = tab => tab.remote?.file || tab.file || tab.url || '';
const fileName = path => path.split('/').filter(Boolean).pop() || path;
const tooltipOf = tab => (tab.remote?.file ? `${tab.remote.file} (${tab.remote.hostName || 'remote'})` : shown(tab) || 'New tab');
function titleOf(tab) {
  if (tab.title) return tab.title;
  if (tab.remote?.file) return fileName(tab.remote.file);
  if (tab.file) return fileName(tab.file);
  try { return new URL(tab.url).host || tab.url; } catch { return tab.url || 'New tab'; }
}

// ---- Kept per chat ------------------------------------------------------------------------------------------------------
// Each chat's browser tabs, by its key, as Files keeps its tabs (`final-files/pane.js`, `saveTabs`): what each shows,
// opened again when the page loads again. A tab stays the chat's it was opened for: two chats side by side each have
// their own, and the focus going to the other gives none away. While Poly runs, a tab that leaves with its chat keeps its
// page loaded, only hidden (`away`), and shows it as it was when the chat is back (`setScope`), as VS Code's browser does
// for its sessions (`sessionBrowserView.ts`, `_attachLifecycle`), T3 Code's for its threads (`ElectronBrowserHost.tsx`) and
// Orca's for its worktrees; it ends with its tab, or once its chat is deleted or archived (`endGone`).
const keyOf = ({ chatId, project }) => (chatId ? `chat:${chatId}` : project ? `project:${project.id}` : null);
const storeKey = key => `browser.tabs.${key}`;
function save(key) {
  const list = [...tabs.values()].filter(tab => tab.key === key && shown(tab))
    .map(tab => ({
      id: tab.id,
      ...(tab.remote?.file ? { remote: tab.remote } : tab.file ? { file: tab.file, root: tab.root || null } : { url: tab.url }),
      title: tab.title || '',
      ...(tab.zoom && tab.zoom !== 100 ? { zoom: tab.zoom } : {}),
    }));
  poly.store.set(storeKey(key), list);
}
function editSource(tab) {
  if (tab.remote?.file) {
    const r = tab.remote;
    const foreignChat = r.scopeParam === 'chatId' && r.scopeValue && r.scopeValue !== poly.state.chatId;
    const opts = {
      view: 'source',
      ...(foreignChat
        ? { folder: r.folder || r.root || undefined, chatId: r.scopeValue, connection: r.connection || null }
        : r.folder ? { folder: r.folder } : {}),
    };
    Promise.resolve(poly.workbench?.openFile?.(r.file, opts)).catch(shell.fail);
    return true;
  }
  if (tab.file) {
    Promise.resolve(poly.workbench?.openFile?.(tab.file, { view: 'source' })).catch(shell.fail);
    return true;
  }
  return false;
}
async function downloadRemote(remote) {
  if (!remote?.file || !remote.scopeParam || !remote.scopeValue) return;
  const query = new URLSearchParams({ [remote.scopeParam]: remote.scopeValue });
  if (remote.folder) query.set('folder', remote.folder);
  await poly.app.downloadRemote([{ url: `/api/files/download?${query}`, path: remote.file, name: remote.file }]);
}
function tabMenuItems(tab) {
  if (tab.remote?.file) {
    return [
      { label: 'Edit source', key: '⇧⌘V', run: () => editSource(tab) },
      { label: 'Download', run: () => downloadRemote(tab.remote).catch(shell.fail) },
      '-',
      { label: 'Copy path', run: () => navigator.clipboard.writeText(tab.remote.file).then(() => poly.ui.toast('Copied'), shell.fail) },
    ];
  }
  if (tab.file) {
    return [
      { label: 'Edit source', key: '⇧⌘V', run: () => editSource(tab) },
      { label: 'Open in default browser', run: () => poly.browser.external(where(tab)).catch(shell.fail) },
      { label: 'Reveal in Finder', run: () => poly.open('finder', { path: tab.file }).catch(shell.fail) },
      '-',
      { label: 'Copy path', run: () => navigator.clipboard.writeText(tab.file).then(() => poly.ui.toast('Copied'), shell.fail) },
    ];
  }
  if (tab.url) {
    return [
      { label: 'Open in default browser', run: () => poly.browser.external(where(tab)).catch(shell.fail) },
      '-',
      { label: 'Copy address', run: () => navigator.clipboard.writeText(tab.url).then(() => poly.ui.toast('Copied'), shell.fail) },
    ];
  }
  return [];
}

// ---- A tab ------------------------------------------------------------------------------------------------------------
const iconButton = (name, label, run) => el('button', {
  class: 'icon-btn', type: 'button', title: label, 'aria-label': label, dataset: { icon: name },
  onclick: event => Promise.resolve().then(() => run(event)).catch(shell.fail),
}, poly.ui.icon(name));
function setIcon(button, name, label) {
  if (button.dataset.icon !== name) {
    button.dataset.icon = name;
    button.replaceChildren(poly.ui.icon(name));
  }
  if (button.title !== label) button.title = label;
  if (button.getAttribute('aria-label') !== label) button.setAttribute('aria-label', label);
}
let sheetAdded = false;
function sheet() {
  if (sheetAdded) return;
  sheetAdded = true;
  document.head.append(el('link', { rel: 'stylesheet', href: './browser.css' }));
}

function mount(tab, host) {
  sheet();
  tab.address = el('input', {
    class: 'browser-address', type: 'text', 'aria-label': 'Address', placeholder: 'Search or enter an address or a file path',
    spellcheck: false, autocomplete: 'off', value: shown(tab),
  });
  tab.address.addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); go(tab, tab.address.value).catch(shell.fail); }
    else if (event.key === 'Escape') { tab.address.value = shown(tab); tab.address.select(); }
  });
  // The click that puts the focus in the field selects the address whole, as a browser's does; the next places the caret.
  let focusing = false;
  tab.address.addEventListener('mousedown', () => { focusing = document.activeElement !== tab.address; });
  tab.address.addEventListener('mouseup', event => {
    if (focusing && tab.address.selectionStart === tab.address.selectionEnd) { event.preventDefault(); tab.address.select(); }
    focusing = false;
  });
  tab.address.addEventListener('blur', () => { tab.address.value = shown(tab); });
  tab.progress = el('div', { class: 'browser-progress', 'aria-hidden': 'true' });
  tab.back = iconButton('arrow-left', 'Back', () => call('back', { id: tab.id }));
  tab.forward = iconButton('arrow-right', 'Forward', () => call('forward', { id: tab.id }));
  tab.reload = iconButton('refresh', 'Reload', () => reload(tab));
  tab.back.disabled = true;
  tab.forward.disabled = true;
  tab.zoomBadge = el('button', {
    class: 'browser-zoom-badge', type: 'button', hidden: true,
    title: 'Reset document zoom (⌃0)', 'aria-label': 'Reset document zoom',
    onclick: () => zoomTab(tab, 0),
  });
  tab.editSource = el('button', {
    class: 'browser-edit-source', type: 'button', hidden: !(tab.file || tab.remote?.file),
    title: 'Edit source (⇧⌘V)', 'aria-label': 'Edit source',
    onclick: () => { editSource(tab); },
  }, poly.ui.icon('code'), el('span', null, 'Edit source'));
  const outside = iconButton('external', 'Open in default browser', () => (shown(tab) && !tab.remote?.file ? poly.browser.external(where(tab)) : null));
  const toolbar = el('div', { class: 'browser-toolbar', role: 'toolbar', 'aria-label': 'Browser' },
    tab.back, tab.forward, tab.reload, el('div', { class: 'browser-address-box' }, tab.address, tab.progress),
    tab.zoomBadge, tab.editSource, outside);
  tab.outside = outside;
  // Find in page (⌘F), in the look of the chat's own find bar.
  tab.find = el('input', { class: 'browser-find-input', type: 'text', 'aria-label': 'Find in page', placeholder: 'Find in page' });
  tab.findState = el('span', { class: 'browser-find-state', role: 'status' });
  tab.findBar = el('div', { class: 'browser-find', role: 'search', hidden: true }, tab.find, tab.findState,
    iconButton('chevron-up', 'Previous match', () => find(tab, true)), iconButton('chevron-down', 'Next match', () => find(tab)),
    iconButton('close', 'Close find', () => hideFind(tab)));
  tab.findBar.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if (event.key === 'Escape' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      event.stopPropagation();
      hideFind(tab);
    }
  });
  tab.find.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if (event.key === 'Enter') { event.preventDefault(); find(tab, event.shiftKey).catch(shell.fail); }
  });
  // The stage the app's view is laid over; under it, a still picture of the page, kept ready for when something is drawn
  // over it (`takePicture`), and a load's failure.
  tab.picture = el('img', { class: 'browser-picture', alt: '', hidden: true });
  tab.failTitle = el('h2', { class: 'browser-fail-title' });
  tab.failText = el('p', { class: 'browser-fail-text' });
  tab.failWhere = el('p', { class: 'browser-fail-where' });
  tab.failActions = el('div', { class: 'browser-fail-actions' });
  tab.fail = el('div', { class: 'browser-fail', role: 'alert', hidden: true }, tab.failTitle, tab.failText, tab.failWhere, tab.failActions);
  tab.stage = el('div', { class: 'browser-stage' }, tab.picture, tab.fail);
  tab.page = el('div', { class: 'browser-page', dataset: { tab: tab.id } }, toolbar, tab.findBar, tab.stage);
  host.append(tab.page);
  tab.watch = new ResizeObserver(schedule);
  tab.watch.observe(tab.stage);
  Object.assign(tab, { geometry: null, pictureAt: null, pictured: false, blocked: false, input: false });
  watch();
  draw(tab);
  // A new tab waits for an address, its field taking the focus, as a browser's new tab does (⌘T). A page kept while its
  // chat was away is there already.
  if (!shown(tab)) requestAnimationFrame(() => tab.address?.focus()); else if (!tab.opened) start(tab);
  return () => {
    tab.watch.disconnect();
    clearTimeout(tab.pictureTimer);
    tab.page = null;
    tab.visible = false;
    if (lastFocusedId === tab.id) lastFocusedId = null;
    watch();
    // Off screen with its chat, its page stays loaded; one that failed is loaded again when the chat is back.
    if (tab.away && !tab.error && !tab.failure) { if (tab.opened) call('layout', { id: tab.id, visible: false }).catch(() => {}); } else end(tab);
    if (tab.away && shown(tab)) return;
    tabs.delete(tab.id);
    if (!tab.away) save(tab.key);
  };
}
// Ends a tab's page: the tab, if it is still kept for its chat, loads it again as it is next shown.
function end(tab) {
  if (tab.opened) call('close', { id: tab.id }).catch(() => {});
  Object.assign(tab, { opened: false, loading: false, canBack: false, canForward: false, error: null, failure: null, asked: null });
}

// Its first address loads its page; the app makes its view then.
function start(tab) {
  tab.failure = null;
  call('open', { id: tab.id, ...where(tab) }).then(() => {
    tab.opened = true;
    tab.geometry = null;
    if (!tab.page) { call('close', { id: tab.id }).catch(() => {}); tab.opened = false; return; }
    if (tab.zoom && tab.zoom !== 100) call('zoom', { id: tab.id, percent: tab.zoom }).catch(() => {});
    schedule();
  }, error => { tab.failure = { text: error.message, url: shown(tab) }; draw(tab); });
}
async function go(tab, text) {
  const raw = String(text || '').trim();
  const next = target(raw);
  if (!next) { tab.failure = { title: 'Not an address', text: 'Enter a web address, a file path or words to search for.', url: raw }; draw(tab); return; }
  tab.failure = null;
  if (next.file) {
    const remoteCtx = !next.explicitLocal && (next.file.startsWith('/') || next.file === '~' || next.file.startsWith('~/'))
      ? remoteContextFor(tab) : null;
    if (remoteCtx) {
      const { base, own } = remoteCtx;
      const sameHost = Boolean(base.connection && own?.project?.connection === base.connection);
      let remoteFile = next.file;
      let nextRoot = base.root;
      if (remoteFile === '~' || remoteFile.startsWith('~/')) {
        if (!base.scopeParam || !base.scopeValue) {
          tab.failure = { title: 'Can’t open this file', text: 'Give the remote file’s whole path.', url: raw };
          draw(tab);
          return;
        }
        try {
          const query = new URLSearchParams({ [base.scopeParam]: base.scopeValue, path: '~' });
          if (base.folder) query.set('folder', base.folder);
          const homeListing = await poly.get(`/api/files?${query}`);
          const remoteHome = trimmed(homeListing?.folder || homeListing?.path || '');
          if (!remoteHome || !remoteHome.startsWith('/')) throw new Error(`Could not resolve home folder on ${base.hostName || 'remote host'}.`);
          remoteFile = remoteFile === '~' ? remoteHome : `${remoteHome}/${remoteFile.slice(2)}`;
          const cut = remoteFile.lastIndexOf('/');
          const parent = cut <= 0 ? '/' : remoteFile.slice(0, cut);
          const matched = sameHost ? folderRootFor(remoteFile, own) : null;
          nextRoot = parent === remoteHome ? remoteFile : (matched || (nextRoot && remoteFile.startsWith(`${trimmed(nextRoot)}/`) ? nextRoot : null));
        } catch (error) {
          tab.failure = { text: error.message, url: raw };
          draw(tab);
          return;
        }
      } else {
        const matched = sameHost ? folderRootFor(remoteFile, own) : null;
        nextRoot = matched || (nextRoot && remoteFile.startsWith(`${trimmed(nextRoot)}/`) ? nextRoot : null);
      }
      Object.assign(tab, { remote: { ...base, file: remoteFile, root: nextRoot }, file: null, root: null, url: '' });
    } else {
      Object.assign(tab, { file: next.file, root: rootFor(next.file, ownFor(tab)), remote: null, url: '' });
    }
  } else {
    Object.assign(tab, { url: next.url, file: null, root: null, remote: null });
  }
  tab.title = '';
  tab.address.value = shown(tab);
  tab.address.blur();
  if (!tab.opened) { start(tab); draw(tab); return; }
  try { await call('navigate', { id: tab.id, ...where(tab) }); } catch (error) { tab.failure = { text: error.message, url: shown(tab) }; }
  draw(tab);
}
async function reload(tab) {
  if (tab.loading) { await call('stop', { id: tab.id }); return; }
  if (!tab.opened) { if (shown(tab)) start(tab); return; }
  if (tab.failure) { tab.failure = null; await call('navigate', { id: tab.id, ...where(tab) }).catch(error => { tab.failure = { text: error.message, url: shown(tab) }; }); draw(tab); return; }
  await call('reload', { id: tab.id });
}
function showFind(tab) {
  if (!tab.findBar) return;
  tab.findBar.hidden = false;
  tab.find.focus();
  tab.find.select();
  if (tab.opened) call('focusParent', { id: tab.id }).catch(() => {});
  schedule();
}
function hideFind(tab) {
  tab.findBar.hidden = true;
  tab.findState.textContent = '';
  schedule();
  if (tab.opened) call('focus', { id: tab.id }).catch(() => {});
}
async function find(tab, backwards = false) {
  const text = tab.find.value;
  if (!text || !tab.opened) { tab.findState.textContent = ''; return; }
  const answer = await call('find', { id: tab.id, text, backwards });
  tab.findState.textContent = answer?.found ? '' : 'No match';
}
function stepFind(tab, backwards = false) {
  const hadQuery = Boolean(tab.find?.value);
  if (tab.findBar.hidden || !hadQuery) showFind(tab);
  if (hadQuery) find(tab, backwards).catch(shell.fail);
}

// What failed, in Orca's words for it (`browser-load-failure.ts`): a dev server not yet running, a host not found, no
// network; else WebKit's own sentence.
const DEV = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}|.+\.(?:localhost|local|test|internal|lan))$/i;
function failureWords(tab) {
  if (tab.failure) return { title: tab.failure.title || (tab.file || tab.remote?.file ? 'Can’t open this file' : 'Can’t open this address'), text: tab.failure.text, url: tab.failure.url };
  const error = tab.error;
  let host = '', name = '';
  try { ({ host, hostname: name } = new URL(error.url)); } catch { /* none */ }
  const url = error.url?.startsWith('file:') ? decodeURIComponent(new URL(error.url).pathname)
    : error.url?.startsWith('poly-remote:') ? shown(tab)
    : error.url || shown(tab);
  const own = text => ({ title: text, text: null, url });
  if (error.domain === 'PolyBrowser' && error.code === 413) return { title: 'Large file', text: error.text, url, ticket: error.ticket };
  if (error.domain === 'PolyBrowser' && error.code === 3) return { title: 'This page stopped', text: error.text, url };
  // A file outside the folder the page was opened with: refused by Poly's policy (`Browser.swift`), or by WebKit's
  // sandbox before it, whose refusal ("WebKitInternal", "…outside the sandbox") names no address.
  const outside = `Pages here may open files only inside ${tab.remote?.root || tab.root || 'the folder they were opened from'}.`;
  if (error.domain === 'PolyBrowser') return { title: 'Can’t open this file here', text: outside, url };
  if (error.domain === 'WebKitInternal' && /sandbox/i.test(error.text || '')) return { title: 'Can’t open this file here', text: outside, url: null };
  if (error.domain === 'NSURLErrorDomain') {
    // WebKit answers a port nothing listens on with -1004 (by address) or -1005 (by `localhost`, tried both ways).
    if ((error.code === -1004 || error.code === -1005) && DEV.test(name)) return { title: `Nothing is running on ${host} yet`, text: 'Start the dev server for this address.', url };
    switch (error.code) {
      case -1004: return { title: `${host || 'The site'} refused to connect`, text: 'The site may be down, or the address may be wrong.', url };
      case -1003: case -1006: return { title: `Couldn’t find ${host || 'this site'}`, text: 'Check the address for typos.', url };
      case -1009: return own('You’re offline');
      case -1001: return own(`${host || 'The site'} took too long to respond`);
      case -1005: return own(`The connection to ${host || 'the site'} was interrupted`);
      case -1100: return { title: 'Can’t find this file', text: error.text, url };
      case -1102: return { title: 'Poly can’t read this file', text: error.text, url };
      default:
        if (error.code <= -1200 && error.code >= -1206) return { title: 'Connection isn’t secure', text: error.text, url };
    }
  }
  return { title: host ? `Can’t reach ${host}` : 'Can’t load this page', text: error.text, url };
}

function updateZoomBadge(tab) {
  if (!tab.zoomBadge) return;
  const percent = clampZoom(tab.zoom);
  tab.zoomBadge.textContent = `${percent}%`;
  tab.zoomBadge.hidden = percent === 100;
}
function zoomTab(tab, step) {
  if (!tab) return false;
  const next = step === 0 ? 100 : clampZoom((tab.zoom || 100) + ZOOM_STEP * Math.sign(step));
  tab.zoom = next;
  updateZoomBadge(tab);
  if (tab.opened) call('zoom', { id: tab.id, percent: next }).catch(shell.fail);
  save(tab.key);
  return true;
}

function draw(tab) {
  if (!tab.page) return;
  tab.back.disabled = !tab.canBack;
  tab.forward.disabled = !tab.canForward;
  setIcon(tab.reload, tab.loading ? 'close' : 'refresh', tab.loading ? 'Stop' : 'Reload');
  const isRemote = Boolean(tab.remote?.file);
  tab.outside.disabled = !shown(tab) || isRemote;
  tab.outside.title = isRemote ? `On ${tab.remote.hostName || 'remote host'}` : 'Open in default browser';
  tab.outside.setAttribute('aria-label', isRemote ? `Open in default browser (on ${tab.remote.hostName || 'remote host'})` : 'Open in default browser');
  tab.address.title = isRemote ? `On ${tab.remote.hostName || 'remote host'}` : '';
  if (tab.editSource) tab.editSource.hidden = !(tab.file || isRemote);
  updateZoomBadge(tab);
  if (document.activeElement !== tab.address) tab.address.value = shown(tab);
  // Orca's line along the address's foot: nothing for a load quicker than 200 ms (a local file, most dev servers).
  clearTimeout(tab.progressTimer);
  if (tab.loading) {
    tab.progress.style.setProperty('--progress', `${Math.round(Math.max(0.1, tab.progressValue || 0) * 100)}%`);
    if (!tab.progress.classList.contains('on')) tab.progressTimer = setTimeout(() => tab.progress.classList.add('on'), 200);
  } else if (tab.progress.classList.contains('on')) {
    tab.progress.style.setProperty('--progress', '100%');
    tab.progressTimer = setTimeout(() => tab.progress.classList.remove('on'), 250);
  }
  const failed = Boolean(tab.failure || tab.error);
  tab.fail.hidden = !failed;
  if (failed) {
    const words = failureWords(tab);
    tab.failTitle.textContent = words.title;
    tab.failText.textContent = words.text || '';
    tab.failText.hidden = !words.text;
    tab.failWhere.textContent = words.url || '';
    tab.failWhere.hidden = !words.url;
    // A confirmation belongs to the displayed response. Replacing its button prevents a click on an older
    // warning from approving a different page. Ordinary Retry and toolbar Reload never send a ticket.
    const ticket = words.ticket || '';
    if (tab.failActions.dataset.ticket !== ticket) {
      tab.failActions.dataset.ticket = ticket;
      const run = ticket ? () => call('openAnyway', { id: tab.id, ticket }) : () => reload(tab);
      tab.failActions.replaceChildren(el('button', {
        class: 'btn btn-primary', type: 'button', onclick: () => run().catch(shell.fail),
      }, ticket ? 'Open Anyway' : 'Retry'));
    }
    tab.failActions.firstElementChild.disabled = Boolean(ticket && tab.loading);
  }
  poly.tabs.update(tab.id, { title: titleOf(tab), tooltip: tooltipOf(tab), busy: Boolean(tab.loading), warning: failed });
  schedule();
}

// ---- What the app says --------------------------------------------------------------------------------------------------
function remoteFromEvent(event, fallback = null) {
  if (!event?.remoteFile) return null;
  const base = event.scopeParam && event.scopeValue ? {} : (fallback || {});
  return {
    file: String(event.remoteFile),
    root: event.remoteRoot ? String(event.remoteRoot) : (base.root || null),
    scopeParam: event.scopeParam ? String(event.scopeParam) : (base.scopeParam || null),
    scopeValue: event.scopeValue ? String(event.scopeValue) : (base.scopeValue || null),
    folder: event.folder ? String(event.folder) : (base.folder || null),
    connection: event.connection ? String(event.connection) : (base.connection || null),
    hostName: event.hostName ? String(event.hostName) : (base.hostName || null),
  };
}
function heard(raw) {
  const event = JSON.parse(raw);
  if (event.kind === 'open') {
    const from = tabs.get(event.from);
    if (from?.away) return;
    if (from) takeFocus(from);
    if (event.remoteFile) {
      const remote = remoteFromEvent(event, from?.remote);
      if (remote?.scopeParam && remote?.scopeValue) return openBrowser({ remote, beside: from?.id });
    }
    return openBrowser({ ...(event.file ? { file: event.file, root: event.root } : { url: event.url }), beside: from?.id });
  }
  const tab = tabs.get(event.id);
  if (!tab) return;
  if (event.kind === 'focus') { lastFocusedId = tab.id; tab.focusThen = document.activeElement; tab.pressed = false; return; }
  if (event.kind === 'input') {
    tab.input = Boolean(event.on);
    // The picture shows the page before this scroll, click or key: what covers the page now waits for a new one. A
    // scroll's last momentum reaching a view already covered never brings it back over what covers it.
    if (!tab.input) pictureIn(tab, 0);
    else if (!tab.blocked) { tab.pictured = false; clearTimeout(tab.pictureTimer); }
    return;
  }
  if (event.kind === 'press') { takeFocus(tab); return; }
  if (event.kind === 'key') { takeFocus(tab); return keyed(tab, event.key); }
  const url = String(event.url || '');
  if (event.remoteFile) {
    Object.assign(tab, {
      remote: remoteFromEvent(event, tab.remote),
      file: null, root: null, url: '',
    });
  } else if (url.startsWith('file:')) {
    try { Object.assign(tab, { file: decodeURIComponent(new URL(url).pathname), root: event.root || tab.root, remote: null, url: '' }); } catch { /* kept */ }
  } else if (/^https?:/i.test(url)) Object.assign(tab, { url, file: null, root: null, remote: null });
  if (event.kind === 'visited') { save(tab.key); return; }
  if (tab.loading !== Boolean(event.loading)) { pictureIn(tab, event.loading ? PICTURE_WAIT : 0); schedule(); }
  Object.assign(tab, { loading: Boolean(event.loading), progressValue: Number(event.progress) || 0, canBack: Boolean(event.back), canForward: Boolean(event.forward), error: event.error || null });
  if (event.loading) tab.failure = null;
  if (typeof event.title === 'string') tab.title = event.title;
  // Its load failed, or macOS ended its process, while its chat was away: loaded again when the chat is back.
  if (tab.away && tab.error) end(tab);
  draw(tab);
}
// A press in a page gives its chat the focus, as one anywhere in a chat's tabs does (`core.js` `beginScopes`), so that
// what the page opens and its keys are that chat's. The app's view takes the press, so Poly's page is given one, as T3
// Code's is (`HostedBrowserWebview.tsx`, `dismissHostPopups`); the other chat's message box lets go of its caret.
function takeFocus(tab) {
  if (!inView(tab.id)) return;
  if (poly.tabs.isShown(tab.id) && poly.tabs.active() === tab.id) return;
  document.activeElement?.blur();
  tab.page.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
  tab.pressed = false;
}
// A key the app's view had (`Browser.swift`, `key`): the address, find, a new tab beside it, reopen, its close, zoom, toggle preview.
function keyed(tab, key) {
  if (key === 'l') { tab.address?.focus(); tab.address?.select(); }
  else if (key === 'f') showFind(tab);
  else if (key === 'find-next') stepFind(tab, false);
  else if (key === 'find-prev') stepFind(tab, true);
  else if (key === 't') openBrowser({ beside: tab.id }).catch(shell.fail);
  else if (key === 'reopen') poly.commands.run('tab.reopen');
  else if (key === 'w') { poly.tabs.front(tab.id); tab.address?.focus(); poly.commands.run('tab.close'); }
  else if (key === 'zoom-in') zoomTab(tab, 1);
  else if (key === 'zoom-out') zoomTab(tab, -1);
  else if (key === 'zoom-reset') zoomTab(tab, 0);
  else if (key === 'toggle-preview') editSource(tab);
}

// ---- The view over the stage --------------------------------------------------------------------------------------------
// The app's view is drawn over Poly's page, so nothing of the page can be drawn over it. While something is (a menu, a
// tooltip, a toast, ⌘K or any dialog, Settings, the sidebar's drawer, a tab being dragged to a pane, a drag of the
// page's own), and only where it covers this tab's stage, the view is hidden and the still picture kept under it stands in
// its place, under what is drawn there. The top layer (every menu and popover, every dialog) is taken whole, whatever
// draws it; the rest are the page's own floating layers.
const FLOATING = 'dialog[open], :popover-open, .poly-tooltip:not([hidden]), .toast, .tab-drop-zone:not([hidden]), .tab-drop-line:not([hidden]), .settings-page, .sidebar-scrim, .shell.sidebar-drawer > .sidebar';
let dragging = false;
function covered(rect) {
  if (dragging) return true;
  for (const node of document.querySelectorAll(FLOATING)) {
    if (node.matches('dialog:modal')) return true;
    const box = node.getBoundingClientRect();
    if (box.width > 0 && box.height > 0 && box.left < rect.right && box.right > rect.left && box.top < rect.bottom && box.bottom > rect.top) return true;
  }
  return false;
}
// The view takes every press over it, and a divider's 7 px grab strip lies 3 or 4 px over the pane beside it
// (`styles.css` `.divider`; between panes, by the sidebar and by the right panel): the view is laid over the stage clear
// of each divider it meets, its edge pulled back to the strip's, so that a press anywhere on a divider moves it.
function clearOfDividers(stage) {
  let { left, top, right, bottom } = stage;
  for (const node of document.querySelectorAll('.divider')) {
    const box = node.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0 || box.left >= right || box.right <= left || box.top >= bottom || box.bottom <= top) continue;
    if (node.classList.contains('divider-x')) {
      if (box.left + box.right < left + right) left = box.right; else right = box.left;
    } else if (box.top + box.bottom < top + bottom) top = box.bottom; else bottom = box.top;
  }
  return new DOMRect(left, top, right - left, bottom - top);
}
// Whether a tab is in front of a pane on screen, whichever of two chats side by side has the focus: `poly.tabs.isShown`
// answers for the tabs of the chat in focus alone, and hid the page beside it.
const inView = id => poly.tabs.list().some(item => item.id === id && item.shown);
let frame = 0;
function schedule() { if (!frame && watching) frame = requestAnimationFrame(layout); }
function layout() {
  frame = 0;
  for (const tab of tabs.values()) {
    if (!tab.page || !tab.opened) continue;
    const stage = tab.stage.getBoundingClientRect();
    const rect = clearOfDividers(stage);
    // The still picture stands where the view does.
    const place = `left:${rect.left - stage.left}px;top:${rect.top - stage.top}px;width:${rect.width}px;height:${rect.height}px`;
    if (tab.pictureAt !== place) { tab.pictureAt = place; tab.picture.style.cssText = place; }
    const wanted = inView(tab.id) && rect.width > 1 && rect.height > 1 && !tab.failure && !tab.error;
    const blocked = wanted && covered(rect);
    // A last look at the page as it is covered, asked for before the view is hidden: it takes the kept one's place.
    if (blocked && !tab.blocked) takePicture(tab);
    tab.blocked = blocked;
    // Written only as it changes: WebKit tells the watcher below of `hidden` written again too, which would lay out for ever.
    const away = !wanted || !tab.picture.getAttribute('src');
    if (tab.picture.hidden !== away) tab.picture.hidden = away;
    // While a page loads, a picture kept from before may be the last page's: what covers it waits for a new one.
    if (!blocked && tab.loading) tab.pictured = false;
    // With a picture ready the view goes in this same frame; with none, or one from before the person's last input, as
    // soon as the new one is in.
    const visible = wanted && !(blocked && tab.pictured);
    const geometry = { id: tab.id, visible, covered: blocked, inFocus: poly.tabs.isShown(tab.id), x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    const key = JSON.stringify(geometry);
    if (key === tab.geometry) continue;
    tab.geometry = key;
    // `keep`: since the site took the keys the person pressed something in Poly's page, or its focus moved, so the keys
    // stay here. The message box is still the page's focus while the site has them, so that alone says nothing.
    const at = document.activeElement;
    call('layout', { ...geometry, keep: tab.pressed || (at !== document.body && at !== tab.focusThen) }).catch(shell.fail);
    if (visible !== tab.visible) {
      tab.visible = visible;
      if (visible) pictureIn(tab, tab.pictured ? PICTURE_WAIT : 0); else clearTimeout(tab.pictureTimer);
    }
  }
}
// The picture is taken ahead of time, as VS Code's browser takes its own (`webContentsViewHost.ts`, `_captureScreenshot`),
// but not every second as there: each costs a heavy page a frame, 5 late ones in 10 s of scrolling. It is taken as a load
// ends, once input in the page has paused (`Browser.swift`, `input`), and every 5 s for what changes by itself; it stands
// in only until the last look (`layout`) is in, 2 or 3 frames later.
const PICTURE_WAIT = 5000;
async function takePicture(tab) {
  clearTimeout(tab.pictureTimer);
  if (tab.taking) { tab.next = 0; return; }
  tab.taking = true;
  tab.next = null;
  // A page busy in a script of its own answers once that ends: past half a second what covers it shows over the picture
  // kept, and the one asked for is waited for, not asked for again.
  tab.asked ||= call('picture', { id: tab.id }).then(answer => answer.image, () => null).finally(() => { tab.asked = null; });
  const image = await Promise.race([tab.asked, new Promise(resolve => setTimeout(resolve, 500, null))]);
  const changed = Boolean(image) && image !== tab.picture.getAttribute('src');
  if (changed) {
    // Put in only once decoded, so that the stage never shows a picture half drawn.
    const next = el('img', { class: 'browser-picture', alt: '', decoding: 'sync', src: image });
    await next.decode().catch(() => {});
    next.hidden = tab.picture.hidden;
    next.style.cssText = tab.picture.style.cssText;
    tab.picture.replaceWith(next);
    tab.picture = next;
  }
  tab.taking = false;
  if (!tab.page) return;
  // One that could not be taken still lets what covers the view show, over an empty stage.
  if (tab.blocked || (image && !tab.input)) tab.pictured = true;
  pictureIn(tab, tab.next ?? PICTURE_WAIT);
  schedule();
}
// The next picture, `wait` ms from now, or from the end of the one being taken; none while the view or Poly is hidden
// or the person is scrolling or typing in it.
function pictureIn(tab, wait) {
  if (tab.taking) { tab.next = Math.min(wait, tab.next ?? wait); return; }
  clearTimeout(tab.pictureTimer);
  if (tab.visible && !tab.input && !document.hidden) tab.pictureTimer = setTimeout(takePicture, wait, tab);
}
// What moves or covers a stage: the panes' own changes, the window's size, a node shown, hidden, added or taken out,
// a popover or a dialog opened or shut, a transition's end (the right panel slides in, its divider with it), a drag of
// the page's own. Watched only while a browser tab is on screen or behind another there.
const changes = new MutationObserver(schedule);
let watching = false;
function watch() {
  const want = [...tabs.values()].some(tab => tab.page);
  if (want === watching) return;
  watching = want;
  if (want) changes.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'open', 'class', 'style'] });
  else changes.disconnect();
}
for (const type of ['toggle', 'close', 'transitionend']) document.addEventListener(type, schedule, true);
document.addEventListener('pointerdown', () => {
  if (dragging) { dragging = false; schedule(); }
  for (const tab of tabs.values()) tab.pressed = true;
}, true);
document.addEventListener('dragstart', () => { dragging = true; schedule(); }, true);
for (const type of ['dragend', 'drop']) document.addEventListener(type, () => { if (dragging) { dragging = false; schedule(); } }, true);
window.addEventListener('blur', () => { if (dragging) { dragging = false; schedule(); } });
window.addEventListener('resize', schedule);
document.addEventListener('visibilitychange', () => { for (const tab of tabs.values()) pictureIn(tab, 0); });
poly.on('layout', schedule);
poly.on('tabs', schedule);

// ---- Opening ----------------------------------------------------------------------------------------------------------
// `{ url }` a web address, `{ file, root? }` a file of this Mac, `{ remote }` a file on a connected SSH host, or nothing
// for a new tab waiting for its address; `pane`, the pane whose + asked; `beside`, the tab whose page asked (a link to
// a new window, ⌘T in its page): in its pane. Answers the tab's id, or null where no project is on screen to hold a tab.
export async function openBrowser({ url = null, file = null, root = null, remote = null, pane = null, beside = null, front = true, zoom = 100 } = {}) {
  const key = keyOf(poly.state);
  if (!key) { if (url || file) await poly.browser.external(url ? { url } : { file }); return null; }
  setScope();
  // A file open already comes to the front and loads as it is now.
  const wanted = trimmed(remote?.file || file);
  if (wanted && !beside) {
    const existing = [...tabs.values()].find(item => item.key === key && trimmed(item.remote?.file || item.file) === wanted
      && (item.remote?.connection || null) === (remote?.connection || null));
    if (existing) {
      if (front) poly.tabs.front(existing.id);
      if (!existing.loading && (existing.opened || existing.failure)) reload(existing).catch(shell.fail);
      return existing.id;
    }
  }
  if (!pane && typeof beside === 'string' && beside) pane = poly.tabs.list().find(item => item.id === beside)?.pane || null;
  const splitBeside = beside && typeof beside === 'object' ? beside : null;
  const cleanRemote = remote?.file ? {
    file: remote.file,
    root: remote.root || null,
    scopeParam: remote.scopeParam || null,
    scopeValue: remote.scopeValue || null,
    folder: remote.folder || null,
    connection: remote.connection || null,
    hostName: remote.hostName || null,
  } : null;
  const tab = {
    id: `browser-${crypto.randomUUID()}`, key,
    url: (file || cleanRemote) ? '' : url ? (target(url)?.url || url) : '',
    file: cleanRemote ? null : file || null,
    root: cleanRemote ? null : file ? root || rootFor(file) : null,
    remote: cleanRemote,
    title: '', zoom: clampZoom(zoom),
  };
  tabs.set(tab.id, tab);
  put(tab, { pane, ...(splitBeside ? { beside: splitBeside } : {}), front });
  if (shown(tab)) save(key);
  return tab.id;
}
// Puts a tab in the panes as its own chat's, whichever has the focus: a new one, or one back with its chat.
function put(tab, place) {
  shell.chatTabs.all().find(chat => keyOf(chat.own) === tab.key).tabs.open({
    id: tab.id, kind: 'browser', title: titleOf(tab), tooltip: tooltipOf(tab), ...place,
    mount: host => mount(tab, host),
    // Ended here, not as its body goes: one back with its chat behind another tab has a page loaded and no body yet.
    closing: () => { end(tab); tabs.delete(tab.id); save(tab.key); return true; },
    menu: () => tabMenuItems(tab),
    reopen: () => openBrowser({ ...(tab.remote?.file ? { remote: tab.remote } : tab.file ? { file: tab.file, root: tab.root } : tab.url ? { url: tab.url } : {}), zoom: tab.zoom }),
    focus: () => { if (tab.opened && !tab.error && !tab.failure) call('focus', { id: tab.id }).catch(shell.fail); else tab.address?.focus(); },
    split: side => openBrowser({ beside: { tab: tab.id, side } }),
  });
}

// The tabs in the panes are those of the chats there, the middle's own and each beside it: a chat that goes takes its tabs,
// their places and their pages kept, and one that comes has them back where they stood, as Files' tabs do
// (`final-files/pane.js`, `setScope`). `chats`: their keys as this last found them.
let chats = new Set();
function setScope() {
  const before = chats;
  chats = new Set(shell.chatTabs.all().map(chat => keyOf(chat.own)).filter(Boolean));
  const listed = new Set(poly.tabs.list().map(item => item.id));
  for (const tab of tabs.values()) {
    const open = poly.tabs.has(tab.id);
    if (tab.away) {
      if (chats.has(tab.key) && !open) { tab.away = false; put(tab, { front: false }); }
    } else if (!chats.has(tab.key) || !listed.has(tab.id)) {
      tab.away = true;
      if (open) Promise.resolve(poly.tabs.close(tab.id)).catch(shell.fail);
    }
  }
  // A page's own moves (`pushState`) and an address that never loaded are kept as its chat goes.
  for (const key of before) if (!chats.has(key)) save(key);
  for (const key of chats) {
    if (before.has(key)) continue;
    let shared = false;
    for (const kept of poly.store.get(storeKey(key), []) || []) {
      const other = tabs.get(kept?.id);
      if (!kept?.id || !(kept.url || kept.file || kept.remote?.file) || other?.key === key) continue;
      // Saved by an earlier version for both of two chats side by side: with the other on screen it is that one's; else
      // this chat has one of its own.
      if (other) shared = true;
      if (other && !other.away) continue;
      const tab = { id: other ? `browser-${crypto.randomUUID()}` : kept.id, key, url: kept.url || '', file: kept.file || null, root: kept.root || null, remote: kept.remote?.file ? kept.remote : null, title: kept.title || '', zoom: clampZoom(kept.zoom) };
      tabs.set(tab.id, tab);
      put(tab, { front: false });
    }
    if (shared) save(key);
  }
  endGone();
}
// The pages kept for a chat deleted or archived, or a project removed, end with it.
function endGone() {
  for (const tab of tabs.values()) {
    const [kind, id] = tab.key.split(/:(.*)/);
    if (!tab.away || (kind === 'chat' ? shell.chatSummary(id) : shell.projectById(id))) continue;
    end(tab);
    tabs.delete(tab.id);
  }
}
export function restore() { setScope(); }
// As a chat opens, before it is drawn, so that it is laid out once, beside its tabs. One beside it comes or goes with no
// route: then once that is done, as a tab being opened may be in no pane yet.
poly.on('route', () => setScope());
poly.on('tabs', () => queueMicrotask(setScope));
poly.on('index', endGone);
poly.on('summary', endGone);
// A new chat's first message makes the chat, and the tabs opened on its screen go with it, as its panes do (`core.js`,
// `ensureChat`). Where that screen had been left by then nothing is told, and they stay the project's.
poly.on('chat-made', ({ projectId, chatId }) => {
  const from = `project:${projectId}`, to = `chat:${chatId}`;
  const moved = [...tabs.values()].filter(tab => tab.key === from && !tab.away);
  for (const tab of moved) tab.key = to;
  if (moved.length) { save(from); save(to); }
});

// ---- Keys -------------------------------------------------------------------------------------------------------------
// While the focus is in a browser tab's own controls (its address, its find): ⌘L its address, ⌘R reload, ⌘[ and ⌘]
// back and forward, ⌘F find, as in any Mac browser; elsewhere each answers false and the key goes on (the composer's
// ⌘L, the chats' ⌘[ and ⌘], the chat's ⌘F; `keys.js` tries a browser's first in its tab). While the page's own view
// has the focus the app takes them (`Browser.swift`, `key`).
document.addEventListener('focusin', event => {
  const page = event.target?.closest?.('.browser-page');
  lastFocusedId = page ? page.dataset.tab || null : null;
}, true);
const here = () => {
  const node = document.activeElement?.closest?.('.browser-page');
  return node ? tabs.get(node.dataset.tab) || null : null;
};
const inFront = () => { const id = poly.tabs.active(); return tabs.has(id) && poly.tabs.isShown(id) ? tabs.get(id) : null; };
function activeBrowserTab() {
  const focused = here();
  if (focused && poly.tabs.isShown(focused.id)) return focused;
  const last = lastFocusedId ? tabs.get(lastFocusedId) || null : null;
  const lastVisible = last && last.page?.isConnected && poly.tabs.isShown(last.id) ? last : null;
  if (!document.hasFocus() && lastVisible) return lastVisible;
  const front = inFront();
  if (front) return front;
  return lastVisible;
}
poly.browser.zoom = step => {
  const tab = activeBrowserTab();
  return tab ? zoomTab(tab, step) : false;
};
poly.browser.togglePreview = () => {
  const tab = activeBrowserTab();
  return tab ? editSource(tab) : false;
};
poly.commands.register('browser.address', { key: '⌘L', run: () => { const tab = here(); if (!tab) return false; tab.address.focus(); tab.address.select(); return true; } });
poly.commands.register('browser.reload', { key: '⌘R', run: () => { const tab = here() || inFront(); if (!tab) return false; reload(tab).catch(shell.fail); return true; } });
poly.commands.register('browser.back', { key: '⌘[', run: () => { const tab = here(); if (!tab?.opened) return false; call('back', { id: tab.id }).catch(shell.fail); return true; } });
poly.commands.register('browser.forward', { key: '⌘]', run: () => { const tab = here(); if (!tab?.opened) return false; call('forward', { id: tab.id }).catch(shell.fail); return true; } });
const findTarget = () => here() || (!document.hasFocus() ? activeBrowserTab() : null);
poly.commands.register('browser.find', { key: '⌘F', run: () => { const tab = findTarget(); if (!tab) return false; showFind(tab); return true; } });
poly.commands.register('browser.find-next', { key: '⌘G', run: () => { const tab = findTarget(); if (!tab) return false; stepFind(tab, false); return true; } });
poly.commands.register('browser.find-prev', { key: '⇧⌘G', run: () => { const tab = findTarget(); if (!tab) return false; stepFind(tab, true); return true; } });
poly.commands.register('browser.event', { run: raw => { Promise.resolve(heard(raw)).catch(shell.fail); return true; } });
