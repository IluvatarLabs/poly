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
const native = window.webkit?.messageHandlers?.browser || null;
const call = (action, fields = {}) => native.postMessage({ action, ...fields });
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
function target(text) {
  const value = String(text || '').trim();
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
    if (url.protocol === 'file:') return { file: decodeURIComponent(url.pathname) };
    return null;
  } catch {
    const search = /\s/.test(value) || !(URL_LIKE.test(value) || value.includes('.') || value.includes(':'));
    if (!search) { try { return { url: new URL(`https://${value}`).href }; } catch { /* a search */ } }
    return { url: SEARCH + encodeURIComponent(value) };
  }
}
const trimmed = path => String(path || '').replace(/\/+$/, '');
// The folder a file's page may read in: the project's folder that holds it (the deepest, a worktree's before its
// repository's), as the Codex app's file preview takes the workspace's; else the app takes the file's own folder.
function rootFor(file) {
  const project = poly.state.project;
  if (!project || project.connection) return null;
  const chat = poly.state.chat && poly.state.chat.id === poly.state.chatId ? poly.state.chat : null;
  const folders = [chat?.cwd, project.path, ...(Array.isArray(project.folders) ? project.folders.map(folder => folder.path) : [])].map(trimmed).filter(Boolean);
  return folders.filter(folder => file.startsWith(`${folder}/`)).sort((a, b) => b.length - a.length)[0] || null;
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
// opened again when the chat is on screen again (`setScope`) or the page loads again.
const scopeKey = () => (poly.state.chatId ? `chat:${poly.state.chatId}` : poly.state.project ? `project:${poly.state.project.id}` : null);
export const storeKey = key => `browser.tabs.${key}`;
let current = null;
function save(key = current) {
  if (!key) return;
  const list = [...tabs.values()].filter(tab => tab.key === key && !tab.gone && shown(tab))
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
  const answer = await poly.post(`/api/files/download?${query}`, { path: remote.file });
  poly.ui.toast(`Downloaded to ${answer.path}`);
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
      { label: 'Open in default browser', run: () => external(where(tab)).catch(shell.fail) },
      { label: 'Reveal in Finder', run: () => poly.open('finder', { path: tab.file }).catch(shell.fail) },
      '-',
      { label: 'Copy path', run: () => navigator.clipboard.writeText(tab.file).then(() => poly.ui.toast('Copied'), shell.fail) },
    ];
  }
  if (tab.url) {
    return [
      { label: 'Open in default browser', run: () => external(where(tab)).catch(shell.fail) },
      '-',
      { label: 'Copy address', run: () => navigator.clipboard.writeText(tab.url).then(() => poly.ui.toast('Copied'), shell.fail) },
    ];
  }
  return [];
}

// ---- A tab ------------------------------------------------------------------------------------------------------------
const iconButton = (name, label, run) => el('button', {
  class: 'icon-btn', type: 'button', title: label, 'aria-label': label,
  onclick: event => Promise.resolve().then(() => run(event)).catch(shell.fail),
}, poly.ui.icon(name));
function setIcon(button, name, label) {
  button.replaceChildren(poly.ui.icon(name));
  button.title = label;
  button.setAttribute('aria-label', label);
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
  const outside = iconButton('external', 'Open in default browser', () => (shown(tab) && !tab.remote?.file ? external(where(tab)) : null));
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
  tab.find.addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); find(tab, event.shiftKey).catch(shell.fail); }
    else if (event.key === 'Escape') { event.preventDefault(); hideFind(tab); }
  });
  // The stage the app's view is laid over; under it, a still picture of the page while something is drawn over it
  // (`freeze`), and a load's failure.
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
  watch();
  draw(tab);
  // A new tab waits for an address, its field taking the focus, as a browser's new tab does (⌘T).
  if (shown(tab)) start(tab); else requestAnimationFrame(() => tab.address?.focus());
  return () => {
    tab.watch.disconnect();
    tab.page = null;
    if (tab.opened) call('close', { id: tab.id }).catch(() => {});
    tab.opened = false;
    if (lastFocusedId === tab.id) lastFocusedId = null;
    tabs.delete(tab.id);
    if (!tab.leaving) save(tab.key);
    watch();
  };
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
    if (tab.remote?.file && !/^file:/i.test(raw) && (next.file.startsWith('/') || next.file === '~' || next.file.startsWith('~/'))) {
      let remoteFile = next.file;
      let nextRoot = tab.remote.root;
      if (remoteFile === '~' || remoteFile.startsWith('~/')) {
        if (!tab.remote.scopeParam || !tab.remote.scopeValue) {
          tab.failure = { title: 'Can’t open this file', text: 'Give the remote file’s whole path.', url: raw };
          draw(tab);
          return;
        }
        try {
          const query = new URLSearchParams({ [tab.remote.scopeParam]: tab.remote.scopeValue, path: '~' });
          if (tab.remote.folder) query.set('folder', tab.remote.folder);
          const homeListing = await poly.get(`/api/files?${query}`);
          const remoteHome = trimmed(homeListing?.folder || homeListing?.path || '');
          if (!remoteHome || !remoteHome.startsWith('/')) throw new Error(`Could not resolve home folder on ${tab.remote.hostName || 'remote host'}.`);
          remoteFile = remoteFile === '~' ? remoteHome : `${remoteHome}/${remoteFile.slice(2)}`;
          const cut = remoteFile.lastIndexOf('/');
          const parent = cut <= 0 ? '/' : remoteFile.slice(0, cut);
          nextRoot = parent === remoteHome ? remoteFile : (nextRoot && remoteFile.startsWith(`${trimmed(nextRoot)}/`) ? nextRoot : null);
        } catch (error) {
          tab.failure = { text: error.message, url: raw };
          draw(tab);
          return;
        }
      } else if (nextRoot && !remoteFile.startsWith(`${trimmed(nextRoot)}/`)) {
        nextRoot = null;
      }
      Object.assign(tab, { remote: { ...tab.remote, file: remoteFile, root: nextRoot }, file: null, root: null, url: '' });
    } else {
      Object.assign(tab, { file: next.file, root: rootFor(next.file), remote: null, url: '' });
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
async function external(place) {
  if (native) await call('external', place);
  else if (place.url) await poly.open('browser', { url: place.url });
}
function showFind(tab) {
  if (!tab.findBar) return;
  tab.findBar.hidden = false;
  tab.find.focus();
  tab.find.select();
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
  const event = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (event.kind === 'open') {
    const from = tabs.get(event.from);
    if (event.remoteFile) {
      const remote = remoteFromEvent(event, from?.remote);
      if (remote?.scopeParam && remote?.scopeValue) return openBrowser({ remote, beside: from?.id });
    }
    return openBrowser({ ...(event.file ? { file: event.file, root: event.root } : { url: event.url }), beside: from?.id });
  }
  const tab = tabs.get(event.id);
  if (!tab) return;
  if (event.kind === 'focus') { lastFocusedId = tab.id; return; }
  if (event.kind === 'key') return keyed(tab, event.key);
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
  Object.assign(tab, { loading: Boolean(event.loading), progressValue: Number(event.progress) || 0, canBack: Boolean(event.back), canForward: Boolean(event.forward), error: event.error || null });
  if (event.loading) tab.failure = null;
  if (typeof event.title === 'string') tab.title = event.title;
  draw(tab);
}
// A key the app's view had (`Browser.swift`, `key`): the address, find, a new tab beside it, its close, zoom, toggle preview.
function keyed(tab, key) {
  if (key === 'l') { tab.address?.focus(); tab.address?.select(); }
  else if (key === 'f') showFind(tab);
  else if (key === 't') openBrowser({ beside: tab.id }).catch(shell.fail);
  else if (key === 'w') { poly.tabs.front(tab.id); tab.address?.focus(); poly.commands.run('tab.close'); }
  else if (key === 'zoom-in') zoomTab(tab, 1);
  else if (key === 'zoom-out') zoomTab(tab, -1);
  else if (key === 'zoom-reset') zoomTab(tab, 0);
  else if (key === 'toggle-preview') editSource(tab);
}

// ---- The view over the stage --------------------------------------------------------------------------------------------
// The app's view is drawn over Poly's page, so nothing of the page can be drawn over it. While something is (a menu, a
// tooltip, a toast, ⌘K or any dialog, Settings, the sidebar's drawer, a tab being dragged to a pane, a drag of the
// page's own), and only where it covers this tab's stage, the view is hidden and a still picture of it stands in its
// place, under what is drawn there. The top layer (every menu and popover, every dialog) is taken whole, whatever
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
let frame = 0;
function schedule() { if (!frame && tabs.size) frame = requestAnimationFrame(layout); }
function layout() {
  frame = 0;
  for (const tab of tabs.values()) {
    if (!tab.page || !tab.opened) continue;
    const rect = tab.stage.getBoundingClientRect();
    const wanted = poly.tabs.isShown(tab.id) && rect.width > 1 && rect.height > 1 && !tab.failure && !tab.error;
    const blocked = wanted && covered(rect);
    if (blocked && !tab.frozen && !tab.freezing) freeze(tab);
    if (!blocked && (tab.frozen || tab.freezing)) thaw(tab);
    // While its picture is being taken, the view stays: what covers it shows the moment the picture is in.
    const visible = wanted && !tab.frozen;
    const geometry = { id: tab.id, visible, x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    const key = JSON.stringify(geometry);
    if (key === tab.geometry) continue;
    tab.geometry = key;
    call('layout', geometry).catch(shell.fail);
  }
}
function freeze(tab) {
  const token = {};
  tab.freezing = token;
  call('freeze', { id: tab.id }).then(async answer => {
    if (tab.freezing !== token) return;
    tab.picture.src = answer.image;
    await tab.picture.decode().catch(() => {});
  }, () => {}).finally(() => {
    if (tab.freezing !== token) return;
    tab.freezing = null;
    tab.frozen = true;
    tab.picture.hidden = false;
    schedule();
  });
}
function thaw(tab) {
  tab.freezing = null;
  if (!tab.frozen) return;
  tab.frozen = false;
  // The picture goes once the view is back over it.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (tab.frozen) return;
    tab.picture.hidden = true;
    tab.picture.removeAttribute('src');
  }));
}
// What moves or covers a stage: the panes' own changes, the window's size, a node shown, hidden, added or taken out,
// a popover or a dialog opened or shut, a drag of the page's own. Watched only while a browser tab is open.
const changes = new MutationObserver(schedule);
let watching = false;
function watch() {
  const want = tabs.size > 0;
  if (want === watching) return;
  watching = want;
  if (want) changes.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'open', 'class', 'style'] });
  else changes.disconnect();
}
for (const type of ['toggle', 'close']) document.addEventListener(type, schedule, true);
document.addEventListener('dragstart', () => { dragging = true; schedule(); }, true);
for (const type of ['dragend', 'drop']) document.addEventListener(type, () => { dragging = false; schedule(); }, true);
window.addEventListener('resize', schedule);
poly.on('layout', schedule);
poly.on('tabs', schedule);

// ---- Opening ----------------------------------------------------------------------------------------------------------
// `{ url }` a web address, `{ file, root? }` a file of this Mac, `{ remote }` a file on a connected SSH host, or nothing
// for a new tab waiting for its address; `pane`, the pane whose + asked; `beside`, the tab whose page asked (a link to
// a new window, ⌘T in its page): in its pane. Answers the tab's id, or null where no project is on screen to hold a tab.
export async function openBrowser({ url = null, file = null, root = null, remote = null, pane = null, beside = null, kept = null, front = true } = {}) {
  const key = scopeKey();
  if (!key) { if (url || file) await external(url ? { url } : { file }); return null; }
  if (current !== key) setScope();
  if (remote?.file && !kept && !beside) {
    const normalized = trimmed(remote.file);
    const conn = remote.connection || null;
    const existing = normalized ? [...tabs.values()].find(item =>
      item.key === key && !item.gone && item.remote?.file && trimmed(item.remote.file) === normalized && (item.remote.connection || null) === conn) : null;
    if (existing) {
      const wasMounted = Boolean(existing.page);
      if (front) poly.tabs.front(existing.id);
      if (wasMounted && !existing.loading && (existing.opened || existing.failure)) reload(existing).catch(shell.fail);
      return existing.id;
    }
  }
  if (file && !kept && !beside) {
    const normalized = trimmed(file);
    const existing = normalized ? [...tabs.values()].find(item => item.key === key && !item.gone && item.file && trimmed(item.file) === normalized) : null;
    if (existing) {
      const wasMounted = Boolean(existing.page);
      if (front) poly.tabs.front(existing.id);
      if (wasMounted && !existing.loading && (existing.opened || existing.failure)) reload(existing).catch(shell.fail);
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
  const tab = kept ? { ...kept, key, zoom: clampZoom(kept.zoom) } : {
    id: `browser-${crypto.randomUUID()}`, key,
    url: (file || cleanRemote) ? '' : url ? (target(url)?.url || url) : '',
    file: cleanRemote ? null : file || null,
    root: cleanRemote ? null : file ? root || rootFor(file) : null,
    remote: cleanRemote,
    title: '', zoom: 100,
  };
  tabs.set(tab.id, tab);
  poly.tabs.open({
    id: tab.id, kind: 'browser', title: titleOf(tab), tooltip: tooltipOf(tab), pane, ...(splitBeside ? { beside: splitBeside } : {}), front,
    mount: host => mount(tab, host),
    closing: () => { tab.gone = true; return true; },
    menu: () => tabMenuItems(tab),
    reopen: () => openBrowser(tab.remote?.file ? { remote: tab.remote } : tab.file ? { file: tab.file, root: tab.root } : tab.url ? { url: tab.url } : {}),
    focus: () => { if (tab.opened && !tab.error && !tab.failure) call('focus', { id: tab.id }).catch(shell.fail); else tab.address?.focus(); },
    split: side => openBrowser({ beside: { tab: tab.id, side } }),
  });
  if (shown(tab)) save(key);
  return tab.id;
}

// Another chat on screen: this chat's tabs go, their places kept, and that chat's come back where they stood, as Files'
// tabs do (`final-files/pane.js`, `setScope`). A tab the frame lists for the chat now on screen (a new chat made from
// the project's screen) stays, kept under the chat's own key.
function setScope() {
  const key = scopeKey();
  if (key === current) return;
  const listed = new Set(key ? poly.tabs.list().map(item => item.id) : []);
  if (current) save(current);
  for (const tab of [...tabs.values()]) {
    if (listed.has(tab.id)) { tab.key = key; continue; }
    tab.leaving = true;
    tabs.delete(tab.id);
    if (poly.tabs.has(tab.id)) Promise.resolve(poly.tabs.close(tab.id)).catch(shell.fail);
  }
  current = key;
  if (!key) return;
  for (const kept of poly.store.get(storeKey(key), []) || []) {
    if (!kept?.id || tabs.has(kept.id) || !(kept.url || kept.file || kept.remote?.file)) continue;
    openBrowser({ kept: { id: kept.id, url: kept.url || '', file: kept.file || null, root: kept.root || null, remote: kept.remote?.file ? kept.remote : null, title: kept.title || '', zoom: clampZoom(kept.zoom) }, front: false }).catch(shell.fail);
  }
  save(key);
}
export function restore() { setScope(); }
poly.on('route', () => setScope());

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
export function zoom(step) {
  const tab = activeBrowserTab();
  if (!tab) return false;
  return zoomTab(tab, step);
}
export function togglePreview() {
  const tab = activeBrowserTab();
  if (!tab || !(tab.file || tab.remote?.file)) return false;
  return editSource(tab);
}
if (poly.browser) {
  poly.browser.zoom = zoom;
  poly.browser.togglePreview = togglePreview;
}
poly.commands.register('browser.address', { key: '⌘L', run: () => { const tab = here(); if (!tab) return false; tab.address.focus(); tab.address.select(); return true; } });
poly.commands.register('browser.reload', { key: '⌘R', run: () => { const tab = here() || inFront(); if (!tab) return false; reload(tab).catch(shell.fail); return true; } });
poly.commands.register('browser.back', { key: '⌘[', run: () => { const tab = here(); if (!tab?.opened) return false; call('back', { id: tab.id }).catch(shell.fail); return true; } });
poly.commands.register('browser.forward', { key: '⌘]', run: () => { const tab = here(); if (!tab?.opened) return false; call('forward', { id: tab.id }).catch(shell.fail); return true; } });
poly.commands.register('browser.find', { key: '⌘F', run: () => { const tab = here(); if (!tab) return false; showFind(tab); return true; } });
poly.commands.register('browser.event', { run: raw => { Promise.resolve(heard(raw)).catch(shell.fail); return true; } });
