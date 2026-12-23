// File Browser tab: first-class directory browser for local Mac folders, remote SSH hosts, and confined Remote Access
// sessions. Provides Back/Forward/Up navigation, host pill, clickable breadcrumbs + ⌘L inline path bar + multi-folder
// root jump, debounced server-side filter & sortable columns (Name, Kind, Size, Modified), List & auto-Grid gallery
// views with bounded lazy thumbnails, Finder-grade keyboard/multi-select navigation + Space Quick Preview, drag-drop
// upload, contextual selection footer bar, full CRUD context menus, and per-tab zoom (`⌃=` / `⌃-` / `⌃0`).
import { shell } from '../core.js';
import { fileIcon } from '../files.js';
import {
  ANY_IMAGE, DEFAULT_ORDER, FILTER_DEBOUNCE_MS, RASTER_IMAGE, SORT_COLS, SORT_LABELS, SVG_IMAGE,
  VIEW_PREF_KEY, ZOOM_MAX, ZOOM_MIN, ZOOM_STEP, createThumbLoader, crumbParts, folderTitle,
  formatDate, formatSize, joinAbs, kindLabel, parentFolder, readViewPrefs, resolveDots,
  sortOrderDetail, svgDataUrl, trimPath,
} from './folder-helpers.js';

export { folderTitle, svgDataUrl };

export function createFolderTab({
  poly,
  kit,
  scope = null,
  scopeOf = null,
  path: initialPath,
  isRemote = false,
  hostName = null,
  canOpenTerminal = true,
  projectRoots = () => [],
  onNavigate,
  onNotDirectory = null,
  openFile,
  previewFile = null,
  closePreview = null,
  canPromote = () => true,
  fileMenu,
  folderMenu,
  revealInFinder,
  openTerminal,
  createEntry = null,
  renameEntry = null,
  trashEntries = null,
  duplicateEntry = null,
  copyEntry = null,
  pasteInto = null,
  hasCopied = () => false,
  downloadEntries = null,
  uploadFiles = null,
  attachToChat = null,
}) {
  const { make, button, iconButton } = kit;
  const currentScope = () => (typeof scopeOf === 'function' ? scopeOf() : scope);
  const isRemoteSession = () => poly.state.remoteSession?.remote === true;
  const copyText = text => navigator.clipboard.writeText(text).then(() => poly.ui.toast('Copied'), shell.fail);

  function confinementRoot(absPath) {
    const clean = trimPath(absPath);
    const active = currentScope();
    const candidates = [];
    if (active?.folder) candidates.push(trimPath(active.folder));
    if (!active?.foreign) {
      for (const item of poly.state.project?.folders || []) {
        const p = trimPath(item?.path);
        if (p && !candidates.includes(p)) candidates.push(p);
      }
    }
    const matching = candidates
      .filter(root => root && (clean === root || clean.startsWith(`${root}/`)))
      .sort((a, b) => b.length - a.length);
    return matching[0] || (active?.folder ? trimPath(active.folder) : '');
  }

  function apiParamsFor(absPath) {
    const clean = trimPath(absPath);
    if (!isRemoteSession()) return { path: clean };
    const active = currentScope();
    const scopeRoot = trimPath(active?.folder || '');
    const root = confinementRoot(clean);
    if (!root) return { path: clean };
    const rel = clean === root ? '' : clean.startsWith(`${root}/`) ? clean.slice(root.length + 1) : clean;
    const folder = root !== scopeRoot ? root : undefined;
    return { path: rel, ...(folder ? { folder } : {}) };
  }

  function allowedParent(absPath) {
    const up = parentFolder(absPath);
    if (!up) return null;
    if (!isRemoteSession()) return up;
    const root = confinementRoot(absPath);
    if (!root) return null;
    return (up === root || up.startsWith(`${root}/`)) ? up : null;
  }

  function confinedCrumbs(absPath) {
    const parts = crumbParts(absPath);
    if (!isRemoteSession()) return parts;
    const root = confinementRoot(absPath);
    if (!root) return parts;
    const filtered = parts.filter(part => part.path === root || part.path.startsWith(`${root}/`));
    return filtered.length ? filtered : [{ label: folderTitle(absPath), path: trimPath(absPath) }];
  }

  // ---- Tab state ------------------------------------------------------------------------------------------------------
  let currentPath = trimPath(initialPath);
  const backStack = [];
  const forwardStack = [];
  let prefs = readViewPrefs(poly);
  let entries = [];
  let totalCount = 0;
  let sortCapped = false;
  let nextOffset = null;
  let loading = false;
  let loadError = null;
  let ticket = 0;
  let destroyed = false;
  let hasNavigated = false;
  let userMode = null; // null = auto (Grid if >=50% images, else List), or explicit 'list' | 'grid'
  let activeMode = 'list';
  let zoomPct = 100;
  let serverQuery = '';
  let filterTimer = null;
  let editingPath = false;
  let pendingSelectPath = null;

  // Selection & Quick Preview state
  const selectedPaths = new Set();
  let anchorPath = null;
  let focusPath = null;
  let quickPreviewActive = false;
  let lastPreviewedPath = null;
  let previewTabId = null;

  // Bounded thumbnail loading queue + IntersectionObserver and incremental pagination refs
  const thumbs = createThumbLoader({ poly, kit, make, apiParamsFor, currentScope, isDestroyed: () => destroyed });
  let activeStage = null;
  let activeGrid = null;
  let activeList = null;
  let activeMoreBtn = null;

  function savePrefs() {
    poly.store.set(VIEW_PREF_KEY, { ...prefs });
  }

  function resetThumbs() {
    thumbs.reset();
    activeStage = null;
    activeGrid = null;
    activeList = null;
    activeMoreBtn = null;
  }

  // ---- DOM scaffold ---------------------------------------------------------------------------------------------------
  const el = make('div', 'wb-doc wb-folder-tab');

  // Toolbar
  const topBar = make('div', 'wb-folder-bar');
  const navGroup = make('div', 'wb-folder-nav');
  const backBtn = iconButton('arrow-left', 'Back (⌘[)', () => stepBack());
  const forwardBtn = iconButton('arrow-right', 'Forward (⌘])', () => stepForward());
  const upBtn = iconButton('chevron-up', 'Parent folder (⌘↑)', () => {
    const up = allowedParent(currentPath);
    if (up) go(up);
  });
  navGroup.append(backBtn, forwardBtn, upBtn);

  // Path bar (host pill + breadcrumbs OR inline ⌘L input + root jump)
  const pathBox = make('div', 'wb-folder-path');
  const hostPill = hostName ? make('span', 'wb-folder-host-badge') : null;
  if (hostPill) {
    hostPill.append(kit.icon('server'), make('span', '', hostName));
    hostPill.title = `Remote host: ${hostName}`;
  }
  const crumbs = make('nav', 'wb-crumbs');
  crumbs.setAttribute('aria-label', 'Folder path');
  const rootsBtn = iconButton('chevron-down', 'Switch project folder', event => {
    event.stopPropagation();
    const roots = projectRoots();
    if (roots.length < 2) return;
    poly.ui.menu(rootsBtn, roots.map(root => ({
      label: root.name,
      detail: root.path,
      checked: currentPath === root.path || currentPath.startsWith(`${root.path}/`),
      run: () => go(root.path),
    })));
  });
  rootsBtn.classList.add('wb-folder-roots-btn');
  rootsBtn.hidden = true;

  const pathInput = make('input', 'wb-folder-path-input');
  pathInput.type = 'text';
  pathInput.spellcheck = false;
  pathInput.autocomplete = 'off';
  pathInput.setAttribute('aria-label', 'Folder path');
  pathInput.hidden = true;

  const pathKeyHint = make('kbd', 'wb-folder-key', '⌘L');

  pathBox.append(...(hostPill ? [hostPill] : []), crumbs, rootsBtn, pathInput, pathKeyHint);
  pathBox.addEventListener('click', event => {
    if (editingPath) return;
    if (event.target.closest('button')) return;
    enterPathEdit();
  });

  // Controls group
  const controls = make('div', 'wb-folder-controls');
  const filterWrap = make('div', 'wb-folder-filter-wrap');
  const filterIcon = kit.icon('search');
  filterIcon.classList.add('wb-folder-filter-icon');
  const filterField = make('input', 'input wb-folder-filter');
  filterField.type = 'search';
  filterField.placeholder = 'Filter…';
  filterField.setAttribute('aria-label', 'Filter folder entries');
  filterField.spellcheck = false;
  filterField.autocomplete = 'off';
  filterWrap.append(filterIcon, filterField);

  filterField.addEventListener('input', () => scheduleFilter());
  filterField.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (filterField.value) {
        clearFilter(true);
      } else {
        focusStage();
      }
    } else if (event.key === 'Enter') {
      event.preventDefault();
      flushFilterNow();
    } else if (event.key === 'ArrowDown' && entries.length) {
      event.preventDefault();
      focusStage();
      if (!focusPath) selectSingle(entries[0].absPath);
    }
  });

  const viewSeg = make('div', 'segmented wb-doc-seg');
  viewSeg.setAttribute('role', 'group');
  viewSeg.setAttribute('aria-label', 'Folder view');
  const listBtn = button('List', '', () => setMode('list', true));
  const gridBtn = button('Grid', '', () => setMode('grid', true));
  viewSeg.append(listBtn, gridBtn);

  const newBtn = button(null, 'btn wb-head-btn wb-folder-new-btn', event => openNewMenu(event.currentTarget));
  newBtn.append(kit.icon('plus'), make('span', '', 'New'));
  newBtn.setAttribute('aria-haspopup', 'menu');

  const viewOptsBtn = iconButton('sliders', 'View options', event => openViewOptionsMenu(event.currentTarget));
  viewOptsBtn.setAttribute('aria-haspopup', 'menu');

  const termBtn = iconButton('terminal', canOpenTerminal ? 'Open terminal here' : 'Terminal unavailable for another host', () => openTerminal(currentPath));
  termBtn.disabled = !canOpenTerminal;

  const refreshBtn = iconButton('refresh', 'Refresh', () => load(0));

  const moreBtn = iconButton('more', 'More actions', event => openMoreMenu(event.currentTarget));
  moreBtn.setAttribute('aria-haspopup', 'menu');

  controls.append(filterWrap, viewSeg, newBtn, viewOptsBtn, termBtn, refreshBtn, moreBtn);
  topBar.append(navGroup, pathBox, controls);

  // Scrollable body / stage
  const body = make('div', 'wb-doc-body wb-folder-body');
  body.tabIndex = 0;

  // Footer: contextual left (facts OR selection bar) + right (item count when selecting + zoom)
  const foot = make('div', 'wb-foot wb-folder-foot');
  const footLeft = make('div', 'wb-folder-foot-left');
  const facts = make('span', 'wb-foot-facts');
  const capBadge = make('span', 'wb-folder-cap-badge');
  capBadge.hidden = true;
  const selBar = make('div', 'wb-folder-selbar');
  selBar.hidden = true;
  footLeft.append(facts, capBadge, selBar);

  const footRight = make('div', 'wb-folder-foot-right');
  const footCount = make('span', 'wb-folder-foot-count');
  footCount.hidden = true;
  const zoomBox = make('div', 'wb-zoom-ctl');
  zoomBox.setAttribute('role', 'group');
  zoomBox.setAttribute('aria-label', 'Zoom');
  const zoomOut = iconButton('minus', 'Zoom out (⌃-)', () => zoom(-1));
  const zoomBtn = button('100%', 'wb-link wb-zoom-badge', () => setZoom(100));
  zoomBtn.title = 'Reset zoom (⌃0)';
  const zoomIn = iconButton('plus', 'Zoom in (⌃=)', () => zoom(1));
  zoomBox.append(zoomOut, zoomBtn, zoomIn);
  footRight.append(footCount, zoomBox);
  foot.append(footLeft, footRight);

  el.append(topBar, body, foot);

  // ---- Navigation helpers & inline ⌘L path bar ------------------------------------------------------------------------
  function stepBack() {
    const prev = backStack.pop();
    if (!prev) return;
    if (currentPath) forwardStack.push(currentPath);
    go(prev, { pushHistory: false, keepForward: true });
  }

  function stepForward() {
    const next = forwardStack.pop();
    if (!next) return;
    if (currentPath) backStack.push(currentPath);
    go(next, { pushHistory: false, keepForward: true });
  }

  function enterPathEdit() {
    if (editingPath) {
      pathInput.focus();
      pathInput.select();
      return;
    }
    editingPath = true;
    pathBox.classList.add('is-editing');
    crumbs.hidden = true;
    rootsBtn.hidden = true;
    pathInput.hidden = false;
    pathKeyHint.textContent = '⏎ Go · Esc';
    if (isRemoteSession()) {
      const root = confinementRoot(currentPath);
      const rel = root && currentPath.startsWith(`${root}/`) ? currentPath.slice(root.length + 1) : '';
      pathInput.value = rel;
      pathInput.placeholder = 'Relative path in project…';
    } else {
      pathInput.value = currentPath;
      pathInput.placeholder = '/path/to/folder or ~/folder';
    }
    pathInput.focus();
    pathInput.select();
  }

  function exitPathEdit(restoreFocus = false) {
    if (!editingPath) return;
    editingPath = false;
    pathBox.classList.remove('is-editing');
    pathInput.hidden = true;
    crumbs.hidden = false;
    pathKeyHint.textContent = '⌘L';
    syncRootsButton();
    if (restoreFocus) focusStage();
  }

  function resolveTypedPath(raw) {
    const typed = String(raw || '').trim().replace(/\\/g, '/');
    if (isRemoteSession()) {
      const root = confinementRoot(currentPath);
      if (!root) return null;
      if (!typed || typed === '.' || typed === '/') return root;
      const clean = typed.replace(/^\/+/, '');
      const resolved = resolveDots(`${root}/${clean}`);
      if (!resolved || (resolved !== root && !resolved.startsWith(`${root}/`))) return null;
      return resolved;
    }
    if (!typed) return currentPath;
    if (typed === '~' || typed === '/') return typed;
    if (typed.startsWith('~/') || typed.startsWith('/')) {
      return resolveDots(typed);
    }
    const base = currentPath === '/' ? '' : currentPath;
    return resolveDots(`${base}/${typed}`);
  }

  pathInput.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      exitPathEdit(true);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      event.stopPropagation();
      const target = resolveTypedPath(pathInput.value);
      if (!target) {
        poly.ui.toast(isRemoteSession() ? 'Path must stay inside the project folder.' : 'Enter a valid folder path.');
        return;
      }
      exitPathEdit(true);
      go(target);
    }
  });
  pathInput.addEventListener('blur', () => {
    if (editingPath) exitPathEdit(false);
  });

  // Scoped command dispatch (`workbench.js` / `keys.js`: ⌘[, ⌘], ⌘F, ⌘L, mouse back/forward)
  el.addEventListener('poly-folder-cmd', event => {
    const action = event.detail?.action;
    if (action === 'back') {
      event.preventDefault();
      exitPathEdit();
      stepBack();
    } else if (action === 'forward') {
      event.preventDefault();
      exitPathEdit();
      stepForward();
    } else if (action === 'find') {
      event.preventDefault();
      exitPathEdit();
      filterField.focus();
      filterField.select();
    } else if (action === 'path') {
      event.preventDefault();
      enterPathEdit();
    }
  });

  // ---- Server-side filter debounce ------------------------------------------------------------------------------------
  function scheduleFilter() {
    clearTimeout(filterTimer);
    const next = filterField.value.trim();
    if (!next) {
      if (serverQuery) {
        serverQuery = '';
        load(0);
      }
      return;
    }
    filterTimer = setTimeout(() => {
      filterTimer = null;
      if (next !== serverQuery) {
        serverQuery = next;
        load(0);
      }
    }, FILTER_DEBOUNCE_MS);
  }

  function flushFilterNow() {
    clearTimeout(filterTimer);
    filterTimer = null;
    const next = filterField.value.trim();
    if (next !== serverQuery) {
      serverQuery = next;
      load(0);
    }
  }

  function clearFilter(keepFocus = false) {
    clearTimeout(filterTimer);
    filterTimer = null;
    filterField.value = '';
    const hadQuery = Boolean(serverQuery);
    serverQuery = '';
    if (hadQuery) load(0);
    if (keepFocus) filterField.focus();
  }

  // ---- Sorting & View preferences -------------------------------------------------------------------------------------
  function setSort(col) {
    if (!SORT_COLS.includes(col)) return;
    if (prefs.sort === col) {
      prefs.order = prefs.order === 'asc' ? 'desc' : 'asc';
    } else {
      prefs.sort = col;
      prefs.order = DEFAULT_ORDER[col];
    }
    savePrefs();
    load(0);
  }

  function togglePref(key) {
    prefs[key] = !prefs[key];
    savePrefs();
    load(0);
  }

  // ---- Menus (+ New, View options, More, Background, Entry, Multi-select) ---------------------------------------------
  function openNewMenu(anchor) {
    const items = [
      { label: 'New folder…', mark: kit.icon('folder'), run: () => promptNew('folder', currentPath) },
      { label: 'New file…', mark: kit.icon('file-plus'), run: () => promptNew('file', currentPath) },
    ];
    if (!isRemoteSession() && uploadFiles) {
      items.push('-', { label: 'Upload files…', mark: kit.icon('upload'), run: () => triggerUpload() });
    }
    poly.ui.menu(anchor, items);
  }

  function openViewOptionsMenu(anchor) {
    const items = [
      { heading: 'SORT BY' },
      ...SORT_COLS.map(col => ({
        label: SORT_LABELS[col],
        checked: prefs.sort === col,
        detail: prefs.sort === col ? sortOrderDetail(col, prefs.order) : undefined,
        run: () => setSort(col),
      })),
      '-',
      { label: 'Folders on top', checked: prefs.foldersFirst, keepOpen: true, run: () => togglePref('foldersFirst') },
      { label: 'Show dotfiles', checked: prefs.showDotfiles, keepOpen: true, run: () => togglePref('showDotfiles') },
    ];
    poly.ui.menu(anchor, items);
  }

  function openMoreMenu(anchor) {
    const items = [];
    if (!isRemote && !isRemoteSession()) {
      items.push({ label: 'Reveal in Finder', run: () => revealInFinder(currentPath) });
    }
    items.push({ label: 'Copy path', run: () => copyText(currentPath) });
    if (canOpenTerminal) {
      items.push({ label: 'Open terminal here', run: () => openTerminal(currentPath) });
    }
    if (!isRemoteSession() && hasCopied?.() && pasteInto) {
      items.push('-', { label: 'Paste into folder', key: '⌘V', run: () => doPaste(currentPath) });
    }
    poly.ui.menu(anchor, items);
  }

  function openBackgroundMenu(event) {
    event.preventDefault();
    event.stopPropagation();
    const at = { clientX: event.clientX, clientY: event.clientY };
    const items = [
      { label: 'New folder…', run: () => promptNew('folder', currentPath) },
      { label: 'New file…', run: () => promptNew('file', currentPath) },
      ...(!isRemoteSession() && uploadFiles ? [{ label: 'Upload files…', run: () => triggerUpload() }] : []),
      '-',
      ...(!isRemoteSession() && hasCopied?.() && pasteInto ? [{ label: 'Paste', key: '⌘V', run: () => doPaste(currentPath) }] : []),
      { label: 'Refresh', run: () => load(0) },
      '-',
      ...(canOpenTerminal ? [{ label: 'Open terminal here', run: () => openTerminal(currentPath) }] : []),
      ...(!isRemote && !isRemoteSession() ? [{ label: 'Reveal in Finder', run: () => revealInFinder(currentPath) }] : []),
      { label: 'Copy path', run: () => copyText(currentPath) },
    ];
    poly.ui.menu(at, items);
  }

  // ---- CRUD dialogs & actions -----------------------------------------------------------------------------------------
  async function promptName({ title, initial = '', placeholder = '' }) {
    const raw = await poly.ui.prompt({ title, value: initial, placeholder });
    if (raw === null || raw === undefined) return null;
    const value = String(raw).trim();
    if (!value) {
      poly.ui.toast('Enter a name.');
      return null;
    }
    if (value === '.' || value === '..' || /[/\\]/.test(value)) {
      poly.ui.toast('Name cannot contain slashes.');
      return null;
    }
    return value;
  }

  async function promptNew(kind, targetDir = currentPath) {
    if (!createEntry) return;
    const name = await promptName({
      title: kind === 'folder' ? 'New folder' : 'New file',
      placeholder: kind === 'folder' ? 'Folder name' : 'File name',
      submit: 'Create',
    });
    if (!name) return;
    try {
      const created = await createEntry(kind, targetDir, name);
      if (trimPath(targetDir) === currentPath) {
        pendingSelectPath = created?.absPath || joinAbs(currentPath, name);
        await load(0);
      }
      if (kind === 'file' && created?.absPath) openFile(created.absPath, { preview: false });
    } catch (error) {
      shell.fail(error);
    }
  }

  async function promptRename(entry) {
    if (!renameEntry || !entry) return;
    const nextName = await promptName({
      title: `Rename “${entry.name}”`,
      initial: entry.name,
      placeholder: 'New name',
      submit: 'Rename',
      selectStem: entry.kind !== 'directory',
    });
    if (!nextName || nextName === entry.name) return;
    try {
      const renamed = await renameEntry(entry.absPath, nextName);
      pendingSelectPath = renamed?.absPath || joinAbs(parentFolder(entry.absPath) || currentPath, nextName);
      await load(0);
    } catch (error) {
      shell.fail(error);
    }
  }

  async function handleTrash(list) {
    if (!trashEntries || !list?.length) return;
    const trashed = await trashEntries(list);
    if (trashed > 0) {
      clearSelection();
      await load(0);
    }
  }

  async function handleDuplicate(entry) {
    if (!duplicateEntry || !entry) return;
    try {
      await duplicateEntry(entry.absPath);
      await load(0);
    } catch (error) {
      shell.fail(error);
    }
  }

  async function doPaste(targetDir = currentPath) {
    if (isRemoteSession() || !pasteInto || !hasCopied?.()) return;
    try {
      await pasteInto(targetDir);
      if (trimPath(targetDir) === currentPath) await load(0);
    } catch (error) {
      shell.fail(error);
    }
  }

  async function triggerUpload() {
    if (isRemoteSession() || !uploadFiles) return;
    if (!poly.app?.native || typeof poly.app.pickFiles !== 'function') {
      poly.ui.toast('Upload files is available in the Poly Mac app');
      return;
    }
    try {
      const paths = await poly.app.pickFiles();
      if (!paths?.length) return;
      await uploadFiles(currentPath, paths);
      await load(0);
    } catch (error) {
      shell.fail(error);
    }
  }

  // ---- View mode & zoom -----------------------------------------------------------------------------------------------
  function pickAutoMode() {
    if (userMode) return userMode;
    const files = entries.filter(entry => entry.kind !== 'directory');
    if (!files.length) return 'list';
    const images = files.filter(entry => ANY_IMAGE.test(entry.name));
    return images.length / files.length >= 0.5 ? 'grid' : 'list';
  }

  function syncModeButtons() {
    listBtn.setAttribute('aria-pressed', String(activeMode === 'list'));
    gridBtn.setAttribute('aria-pressed', String(activeMode === 'grid'));
  }

  function setMode(next, explicit = false) {
    if (explicit) userMode = next;
    activeMode = next;
    syncModeButtons();
    renderBody();
  }

  function drawZoom() {
    zoomBtn.textContent = `${zoomPct}%`;
    zoomBtn.setAttribute('aria-label', `Reset zoom, now ${zoomPct}%`);
    zoomOut.disabled = zoomPct <= ZOOM_MIN;
    zoomIn.disabled = zoomPct >= ZOOM_MAX;
  }
  drawZoom();

  function applyZoom() {
    drawZoom();
    if (zoomPct === 100) {
      body.classList.remove('wb-doc-zoomed');
      for (const prop of ['--doc-zoom', '--text-sm', '--text-base']) body.style.removeProperty(prop);
      return;
    }
    const scale = zoomPct / 100;
    const rootStyle = getComputedStyle(document.documentElement);
    const baseSm = parseFloat(rootStyle.getPropertyValue('--text-sm')) || 13;
    const baseText = parseFloat(rootStyle.getPropertyValue('--text-base')) || 14;
    body.classList.add('wb-doc-zoomed');
    body.style.setProperty('--doc-zoom', String(scale));
    body.style.setProperty('--text-sm', `${+(baseSm * scale).toFixed(2)}px`);
    body.style.setProperty('--text-base', `${+(baseText * scale).toFixed(2)}px`);
  }

  function setZoom(pct) {
    zoomPct = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(pct)));
    applyZoom();
  }

  function zoom(step) {
    if (step === 0) setZoom(100);
    else setZoom(zoomPct + (step > 0 ? ZOOM_STEP : -ZOOM_STEP));
    return true;
  }

  // ---- Breadcrumbs & root switcher ------------------------------------------------------------------------------------
  function syncRootsButton() {
    const roots = projectRoots();
    rootsBtn.hidden = editingPath || roots.length < 2;
  }

  function renderCrumbs() {
    backBtn.disabled = backStack.length === 0;
    forwardBtn.disabled = forwardStack.length === 0;
    upBtn.disabled = !allowedParent(currentPath);
    facts.title = currentPath;
    syncRootsButton();
    const parts = confinedCrumbs(currentPath);
    const nodes = [];
    const MAX_SHOWN = 4;
    let shown = parts;
    if (parts.length > MAX_SHOWN) {
      const hidden = parts.slice(0, parts.length - (MAX_SHOWN - 1));
      shown = parts.slice(parts.length - (MAX_SHOWN - 1));
      const more = button('…', 'wb-crumb wb-crumb-more', event => {
        event.stopPropagation();
        poly.ui.menu(event.currentTarget, hidden.map(item => ({ label: item.label === '/' ? '/ (root)' : item.path, run: () => go(item.path) })));
      });
      more.title = 'Parent folders';
      more.setAttribute('aria-haspopup', 'menu');
      nodes.push(more, make('span', 'wb-crumb-sep', '/'));
    }
    shown.forEach((part, index) => {
      const last = index === shown.length - 1;
      if (index > 0) nodes.push(make('span', 'wb-crumb-sep', '/'));
      if (last) {
        const current = make('span', 'wb-crumb wb-crumb-current', part.label);
        current.setAttribute('aria-current', 'page');
        current.title = part.path;
        nodes.push(current);
      } else {
        const btn = button(part.label, 'wb-crumb', event => { event.stopPropagation(); go(part.path); });
        btn.title = part.path;
        nodes.push(btn);
      }
    });
    crumbs.replaceChildren(...nodes);
  }

  // ---- Selection & Quick Preview --------------------------------------------------------------------------------------
  const selectedEntries = () => entries.filter(entry => selectedPaths.has(entry.absPath));
  const entryByPath = absPath => entries.find(entry => entry.absPath === absPath) || null;

  function focusStage() {
    body.focus({ preventScroll: true });
  }

  function clearSelection() {
    selectedPaths.clear();
    anchorPath = null;
    focusPath = null;
    quickPreviewActive = false;
    lastPreviewedPath = null;
    previewTabId = null;
    syncSelectionDOM();
  }

  function selectSingle(absPath, { scroll = false } = {}) {
    selectedPaths.clear();
    selectedPaths.add(absPath);
    anchorPath = absPath;
    focusPath = absPath;
    syncSelectionDOM();
    if (scroll) scrollItemIntoView(absPath);
  }

  function selectRangeTo(absPath, { scroll = false } = {}) {
    const toIdx = entries.findIndex(item => item.absPath === absPath);
    if (toIdx < 0) return;
    const fromIdx = anchorPath ? entries.findIndex(item => item.absPath === anchorPath) : 0;
    const start = Math.min(fromIdx < 0 ? 0 : fromIdx, toIdx);
    const end = Math.max(fromIdx < 0 ? 0 : fromIdx, toIdx);
    selectedPaths.clear();
    for (let i = start; i <= end; i += 1) selectedPaths.add(entries[i].absPath);
    focusPath = absPath;
    syncSelectionDOM();
    if (scroll) scrollItemIntoView(absPath);
  }

  function toggleSelect(absPath) {
    if (selectedPaths.has(absPath)) selectedPaths.delete(absPath);
    else selectedPaths.add(absPath);
    anchorPath = absPath;
    focusPath = absPath;
    syncSelectionDOM();
  }

  function selectAllVisible() {
    selectedPaths.clear();
    for (const entry of entries) selectedPaths.add(entry.absPath);
    if (!focusPath && entries.length) focusPath = entries[0].absPath;
    if (!anchorPath && entries.length) anchorPath = entries[0].absPath;
    syncSelectionDOM();
  }

  function scrollItemIntoView(absPath) {
    const container = activeList || activeGrid;
    if (!container) return;
    for (const node of container.children) {
      if (node.dataset?.path === absPath) {
        node.scrollIntoView({ block: 'nearest' });
        break;
      }
    }
  }

  function syncSelectionDOM() {
    const container = activeList || activeGrid;
    if (container) {
      for (const node of container.children) {
        const p = node.dataset?.path;
        if (!p) continue;
        const sel = selectedPaths.has(p);
        const foc = p === focusPath;
        node.classList.toggle('is-selected', sel);
        node.classList.toggle('is-focused', foc);
        node.setAttribute('aria-selected', String(sel));
      }
    }
    renderFooter();
  }

  function triggerQuickPreview(entry, { toggle = false } = {}) {
    if (!entry || entry.kind === 'directory' || !previewFile) return;
    if (toggle && quickPreviewActive && lastPreviewedPath === entry.absPath) {
      if (previewTabId) closePreview?.(previewTabId);
      quickPreviewActive = false;
      lastPreviewedPath = null;
      previewTabId = null;
      return;
    }
    const result = previewFile(entry.absPath);
    if (result?.samePane) {
      quickPreviewActive = false;
      lastPreviewedPath = null;
      previewTabId = null;
      return;
    }
    quickPreviewActive = true;
    lastPreviewedPath = entry.absPath;
    previewTabId = result?.created ? (result.id || null) : null;
  }

  function activateOpen(entry) {
    if (!entry) return;
    if (entry.kind === 'directory') {
      go(entry.absPath);
      return;
    }
    openFile(entry.absPath, { preview: !canPromote(entry.absPath) });
  }

  function onItemClick(event, entry) {
    event.stopPropagation();
    focusStage();
    if (event.shiftKey) {
      selectRangeTo(entry.absPath);
    } else if (event.metaKey || event.ctrlKey) {
      toggleSelect(entry.absPath);
    } else {
      selectSingle(entry.absPath);
    }
    if (quickPreviewActive && selectedPaths.size === 1 && entry.kind !== 'directory') {
      triggerQuickPreview(entry, { toggle: false });
    }
  }

  function onItemDoubleClick(event, entry) {
    event.stopPropagation();
    activateOpen(entry);
  }

  function menuHelpers() {
    return {
      promptNew: (kind, dir) => promptNew(kind, dir),
      promptRename: item => promptRename(item),
      trash: list => handleTrash(list),
      duplicate: item => handleDuplicate(item),
      paste: dir => doPaste(dir),
      preview: item => triggerQuickPreview(item, { toggle: false }),
      openDir: dirPath => go(dirPath),
    };
  }

  function onEntryMenu(event, entry) {
    event.preventDefault();
    event.stopPropagation();
    focusStage();
    if (!selectedPaths.has(entry.absPath)) selectSingle(entry.absPath);
    const chosen = selectedEntries();
    const at = { clientX: event.clientX, clientY: event.clientY };
    if (chosen.length > 1) {
      const paths = chosen.map(item => item.absPath);
      const items = [
        ...(attachToChat ? [{ label: `Attach ${chosen.length} items to chat`, run: () => attachToChat(paths) }] : []),
        ...(isRemote && !isRemoteSession() && downloadEntries ? [{ label: `Download ${chosen.length} items`, run: () => downloadEntries(paths) }] : []),
        { label: `Copy ${chosen.length} paths`, run: () => copyText(paths.join('\n')) },
        '-',
        ...(trashEntries ? [{ label: `Move ${chosen.length} items to Trash`, key: '⌘⌫', danger: true, run: () => handleTrash(chosen) }] : []),
      ];
      if (items.length) poly.ui.menu(at, items);
      return;
    }
    const helpers = menuHelpers();
    const promise = entry.kind === 'directory' ? folderMenu(entry, helpers) : fileMenu(entry, helpers);
    if (!promise) return;
    Promise.resolve(promise).then(items => { if (items?.length) poly.ui.menu(at, items); }, shell.fail);
  }

  // ---- Grid column geometry for keyboard navigation -------------------------------------------------------------------
  function gridColumns() {
    if (!activeGrid || activeGrid.children.length < 2) return 1;
    const firstTop = activeGrid.children[0].getBoundingClientRect().top;
    let cols = 0;
    for (const child of activeGrid.children) {
      if (Math.abs(child.getBoundingClientRect().top - firstTop) <= 4) cols += 1;
      else break;
    }
    return Math.max(1, cols);
  }

  body.addEventListener('click', event => {
    if (event.target.closest('.wb-folder-item, .wb-folder-tile, .wb-folder-cols, .wb-folder-grid-bar, button, a, input')) return;
    focusStage();
    if (selectedPaths.size) clearSelection();
  });

  body.addEventListener('contextmenu', event => {
    if (event.target.closest('.wb-folder-item, .wb-folder-tile, .wb-folder-cols')) return;
    openBackgroundMenu(event);
  });

  body.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing) return;
    if (event.target.closest('input, textarea, select')) return;
    const mod = event.metaKey || event.ctrlKey;
    const key = event.key;

    if (mod && key.toLowerCase() === 'a') {
      event.preventDefault();
      if (entries.length) selectAllVisible();
      return;
    }
    if (mod && key.toLowerCase() === 'c') {
      const chosen = selectedEntries();
      if (!chosen.length) return;
      event.preventDefault();
      if (chosen.length === 1 && copyEntry) copyEntry(chosen[0]);
      else copyText(chosen.map(item => item.absPath).join('\n'));
      return;
    }
    if (mod && key.toLowerCase() === 'v') {
      if (isRemoteSession() || !hasCopied?.() || !pasteInto) return;
      event.preventDefault();
      doPaste(currentPath);
      return;
    }
    if (mod && key === 'ArrowUp') {
      event.preventDefault();
      const up = allowedParent(currentPath);
      if (up) go(up);
      return;
    }
    if (mod && key === 'Backspace') {
      const chosen = selectedEntries();
      if (!chosen.length || !trashEntries) return;
      event.preventDefault();
      handleTrash(chosen);
      return;
    }
    if (!mod && !event.altKey && key === 'Backspace') {
      event.preventDefault();
      const up = allowedParent(currentPath);
      if (up) go(up);
      return;
    }
    if (key === 'F2' && !mod && !event.altKey && !event.shiftKey) {
      const chosen = selectedEntries();
      const target = chosen.length === 1 ? chosen[0] : (focusPath ? entryByPath(focusPath) : null);
      if (!target) return;
      event.preventDefault();
      promptRename(target);
      return;
    }
    if (key === 'Escape') {
      if (selectedPaths.size || quickPreviewActive) {
        event.preventDefault();
        event.stopPropagation();
        clearSelection();
      } else if (filterField.value) {
        event.preventDefault();
        event.stopPropagation();
        clearFilter(false);
      }
      return;
    }
    if (!entries.length) return;

    if (key === ' ' && !mod && !event.altKey) {
      event.preventDefault();
      const target = (focusPath && entryByPath(focusPath)) || selectedEntries()[0] || entries[0];
      if (!target) return;
      if (!selectedPaths.has(target.absPath)) selectSingle(target.absPath, { scroll: true });
      if (target.kind !== 'directory') triggerQuickPreview(target, { toggle: true });
      return;
    }
    if (key === 'Enter' && !mod && !event.altKey) {
      event.preventDefault();
      const target = (focusPath && entryByPath(focusPath)) || selectedEntries()[0];
      if (target) activateOpen(target);
      return;
    }

    let delta = 0;
    if (key === 'ArrowDown') delta = activeMode === 'grid' ? gridColumns() : 1;
    else if (key === 'ArrowUp') delta = activeMode === 'grid' ? -gridColumns() : -1;
    else if (key === 'ArrowRight' && activeMode === 'grid') delta = 1;
    else if (key === 'ArrowLeft' && activeMode === 'grid') delta = -1;
    else if (key === 'Home') delta = -Infinity;
    else if (key === 'End') delta = Infinity;
    else return;

    event.preventDefault();
    const curIdx = focusPath ? entries.findIndex(item => item.absPath === focusPath) : -1;
    let nextIdx;
    if (delta === -Infinity) nextIdx = 0;
    else if (delta === Infinity) nextIdx = entries.length - 1;
    else if (curIdx < 0) nextIdx = delta > 0 ? 0 : entries.length - 1;
    else nextIdx = Math.max(0, Math.min(entries.length - 1, curIdx + delta));
    const nextEntry = entries[nextIdx];
    if (!nextEntry) return;
    if (event.shiftKey) selectRangeTo(nextEntry.absPath, { scroll: true });
    else selectSingle(nextEntry.absPath, { scroll: true });
    if (quickPreviewActive && nextEntry.kind !== 'directory') {
      triggerQuickPreview(nextEntry, { toggle: false });
    }
  });

  // ---- Drag-and-drop Finder upload ------------------------------------------------------------------------------------
  const clearDrop = () => body.classList.remove('wb-drop');
  for (const type of ['dragenter', 'dragover']) {
    body.addEventListener(type, event => {
      if (isRemoteSession() || !uploadFiles) return;
      const types = [...(event.dataTransfer?.types || [])];
      if (!types.includes('Files')) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = 'copy';
      body.classList.add('wb-drop');
    });
  }
  body.addEventListener('dragleave', event => {
    if (!body.contains(event.relatedTarget)) clearDrop();
  });
  body.addEventListener('drop', async event => {
    clearDrop();
    if (isRemoteSession() || !uploadFiles) return;
    const types = [...(event.dataTransfer?.types || [])];
    if (!types.includes('Files')) return;
    event.preventDefault();
    event.stopPropagation();
    const sources = await poly.app.droppedPaths().catch(() => []);
    if (!sources.length) {
      poly.ui.toast('Drop files from Finder in the Poly app');
      return;
    }
    try {
      await uploadFiles(currentPath, sources);
      await load(0);
    } catch (error) {
      shell.fail(error);
    }
  });

  // ---- Footer rendering (idle vs contextual selection bar) ------------------------------------------------------------
  function summaryText() {
    if (loadError) return currentPath;
    if (loading && !entries.length) return 'Loading…';
    const total = Math.max(totalCount, entries.length);
    const dirs = entries.filter(entry => entry.kind === 'directory').length;
    const imgs = entries.filter(entry => entry.kind !== 'directory' && ANY_IMAGE.test(entry.name)).length;
    const moreMark = nextOffset !== null && total === entries.length ? '+' : '';
    const unit = total === 1 && !moreMark ? 'item' : 'items';
    const parts = [];
    if (serverQuery) {
      parts.push(`${total.toLocaleString()}${moreMark} ${unit}`);
    } else if (nextOffset !== null && total > entries.length) {
      parts.push(`${entries.length.toLocaleString()} shown of ${total.toLocaleString()}`);
    } else {
      parts.push(`${total.toLocaleString()}${moreMark} ${unit}`);
      if (dirs > 0 && dirs < total) parts.push(`${dirs} ${dirs === 1 ? 'folder' : 'folders'}`);
      if (imgs > 0) parts.push(`${imgs} ${imgs === 1 ? 'image' : 'images'}`);
    }
    if (isRemoteSession()) parts.push('Confined to project');
    return parts.join(' · ');
  }

  function renderFooter() {
    const chosen = selectedEntries();
    const summary = summaryText();
    if (chosen.length > 0 && !loadError && !(loading && !entries.length)) {
      facts.hidden = true;
      capBadge.hidden = true;
      selBar.hidden = false;
      footCount.hidden = false;
      footCount.textContent = summary;

      const bytes = chosen.reduce((sum, item) => sum + (item.kind !== 'directory' && typeof item.size === 'number' ? item.size : 0), 0);
      const sizeStr = bytes > 0 ? ` · ${formatSize(bytes)}` : '';
      const countSpan = make('span', 'wb-sel-summary', `${chosen.length} selected${sizeStr}`);
      const paths = chosen.map(item => item.absPath);
      const nodes = [countSpan];
      if (attachToChat) {
        const attachBtn = button(null, 'wb-sel-btn wb-sel-attach', () => attachToChat(paths));
        attachBtn.append(kit.icon('paperclip'), make('span', '', 'Attach to chat'));
        nodes.push(attachBtn);
      }
      if (isRemote && !isRemoteSession() && downloadEntries) {
        const dlBtn = button(null, 'wb-sel-btn', () => downloadEntries(paths));
        dlBtn.append(kit.icon('download'), make('span', '', 'Download'));
        nodes.push(dlBtn);
      }
      const copyPathsBtn = button(null, 'wb-sel-btn', () => copyText(paths.join('\n')));
      copyPathsBtn.append(kit.icon('copy'), make('span', '', chosen.length === 1 ? 'Copy path' : 'Copy paths'));
      nodes.push(copyPathsBtn);
      if (trashEntries) {
        const trashBtn = button(null, 'wb-sel-btn wb-sel-danger', () => handleTrash(chosen));
        trashBtn.append(kit.icon('trash'), make('span', '', 'Trash'));
        nodes.push(trashBtn);
      }
      selBar.replaceChildren(...nodes);
      return;
    }

    selBar.hidden = true;
    footCount.hidden = true;
    facts.hidden = false;
    facts.textContent = summary;
    if (sortCapped && !loadError && !loading) {
      capBadge.hidden = false;
      capBadge.textContent = `Sorted first 5,000 of ${Math.max(totalCount, entries.length).toLocaleString()}`;
      capBadge.title = 'Async stat sort capped at 5,000 items to keep Poly responsive. Use Filter to narrow first.';
    } else {
      capBadge.hidden = true;
    }
  }

  // ---- Body rendering -------------------------------------------------------------------------------------------------
  function renderBody() {
    resetThumbs();
    refreshBtn.setAttribute('aria-busy', String(loading));
    if (loadError) {
      const box = make('div', 'wb-placeholder');
      const words = make('p', 'wb-placeholder-words wb-folder-error-text', loadError);
      const actions = make('div', 'wb-placeholder-actions');
      actions.append(button('Retry', 'btn', () => load(0)));
      const up = allowedParent(currentPath);
      if (up) actions.append(button('Go up', 'btn', () => go(up)));
      box.append(words, actions);
      body.replaceChildren(box);
      renderFooter();
      return;
    }
    if (loading && !entries.length) {
      const box = make('div', 'wb-placeholder');
      const spin = make('span', 'wb-folder-spinner');
      spin.setAttribute('aria-hidden', 'true');
      const targetLabel = hostName ? `${hostName}:${currentPath}` : currentPath;
      box.append(spin, make('p', 'wb-placeholder-words', `Loading ${targetLabel}…`));
      body.replaceChildren(box);
      renderFooter();
      return;
    }
    if (!entries.length) {
      const box = make('div', 'wb-placeholder');
      if (serverQuery) {
        box.append(
          make('p', 'wb-placeholder-words', `No items matching “${serverQuery}”.`),
          button('Clear filter', 'btn', () => clearFilter(true)),
        );
      } else {
        const iconNode = kit.icon('folder');
        iconNode.classList.add('wb-placeholder-icon');
        const actions = make('div', 'wb-placeholder-actions');
        if (createEntry) actions.append(button('New folder', 'btn', () => promptNew('folder', currentPath)));
        if (!isRemoteSession() && uploadFiles) actions.append(button('Upload files…', 'btn', () => triggerUpload()));
        box.append(iconNode, make('p', 'wb-placeholder-words', 'This folder is empty.'), ...(actions.childNodes.length ? [actions] : []));
      }
      body.replaceChildren(box);
      renderFooter();
      return;
    }
    if (activeMode === 'grid') renderGrid();
    else renderList();
    renderFooter();
  }

  function syncMoreButton() {
    if (!activeStage) return;
    if (nextOffset === null) {
      activeMoreBtn?.remove();
      activeMoreBtn = null;
      return;
    }
    const remaining = Math.max(0, totalCount - entries.length);
    const label = loading ? 'Loading…' : remaining > 0 ? `Load more (${remaining.toLocaleString()} remaining)…` : 'Load more…';
    if (!activeMoreBtn || !activeMoreBtn.isConnected) {
      activeMoreBtn = button(label, 'btn wb-folder-more', () => {
        if (nextOffset === null || loading) return;
        activeMoreBtn.disabled = true;
        activeMoreBtn.textContent = 'Loading…';
        load(nextOffset);
      });
      activeStage.append(activeMoreBtn);
    }
    activeMoreBtn.disabled = loading;
    activeMoreBtn.textContent = label;
  }

  function makeColumnHeader() {
    const header = make('div', 'wb-folder-cols');
    header.setAttribute('role', 'row');
    const cols = [
      { id: 'name', label: 'Name', cls: 'wb-col-name' },
      { id: 'kind', label: 'Kind', cls: 'wb-col-kind' },
      { id: 'size', label: 'Size', cls: 'wb-col-size' },
      { id: 'mtime', label: 'Modified', cls: 'wb-col-date' },
    ];
    for (const col of cols) {
      const active = prefs.sort === col.id;
      const btn = button(null, `wb-folder-col ${col.cls}${active ? ' is-sorted' : ''}`, () => setSort(col.id));
      btn.setAttribute('aria-sort', active ? (prefs.order === 'asc' ? 'ascending' : 'descending') : 'none');
      btn.append(make('span', '', col.label));
      if (active) {
        btn.append(make('span', 'wb-sort-arrow', prefs.order === 'asc' ? '▴' : '▾'));
      }
      header.append(btn);
    }
    return header;
  }

  function makeListRow(entry) {
    const row = make('div', 'wb-row wb-folder-item');
    row.setAttribute('role', 'option');
    row.dataset.path = entry.absPath;
    row.title = entry.isLink ? `${entry.absPath}\nSymbolic link` : entry.absPath;
    const isSel = selectedPaths.has(entry.absPath);
    row.classList.toggle('is-selected', isSel);
    row.classList.toggle('is-focused', entry.absPath === focusPath);
    row.setAttribute('aria-selected', String(isSel));

    row.addEventListener('click', event => onItemClick(event, entry));
    row.addEventListener('dblclick', event => onItemDoubleClick(event, entry));
    row.addEventListener('contextmenu', event => onEntryMenu(event, entry));

    const nameCell = make('span', 'wb-folder-name-cell');
    nameCell.append(fileIcon(entry.name, entry.kind), make('span', 'wb-name', entry.name));
    if (entry.isLink) nameCell.append(make('span', 'wb-folder-link-badge', 'link'));

    const kindCell = make('span', 'wb-folder-kind', kindLabel(entry));
    const sizeText = entry.kind === 'directory' ? '—' : (formatSize(entry.size) || '—');
    const sizeCell = make('span', 'wb-folder-size', sizeText);
    const dateCell = make('span', 'wb-folder-date', formatDate(entry.mtime) || '—');

    row.append(nameCell, kindCell, sizeCell, dateCell);
    return row;
  }

  function renderList() {
    const header = makeColumnHeader();
    const list = make('div', 'wb-folder-list');
    list.setAttribute('role', 'listbox');
    list.setAttribute('aria-multiselectable', 'true');
    for (const entry of entries) list.append(makeListRow(entry));
    const wrap = make('div', 'wb-folder-stage wb-folder-stage-list');
    wrap.append(list);
    activeStage = wrap;
    activeList = list;
    activeGrid = null;
    syncMoreButton();
    body.replaceChildren(header, wrap);
  }

  function makeGridTile(entry) {
    const tile = make('div', 'wb-folder-tile');
    tile.setAttribute('role', 'option');
    tile.dataset.path = entry.absPath;
    tile.title = entry.isLink ? `${entry.absPath}\nSymbolic link` : entry.absPath;
    const isSel = selectedPaths.has(entry.absPath);
    tile.classList.toggle('is-selected', isSel);
    tile.classList.toggle('is-focused', entry.absPath === focusPath);
    tile.setAttribute('aria-selected', String(isSel));

    tile.addEventListener('click', event => onItemClick(event, entry));
    tile.addEventListener('dblclick', event => onItemDoubleClick(event, entry));
    tile.addEventListener('contextmenu', event => onEntryMenu(event, entry));

    const thumb = make('div', 'wb-folder-thumb');
    thumb.append(fileIcon(entry.name, entry.kind));
    if (entry.kind !== 'directory' && (RASTER_IMAGE.test(entry.name) || SVG_IMAGE.test(entry.name))) {
      thumb.classList.add('wb-folder-thumb-img');
      thumbs.observe(thumb, entry);
    }
    const label = make('span', 'wb-folder-label', entry.name);
    const subParts = [];
    if (entry.kind === 'directory') subParts.push('Folder');
    else if (typeof entry.size === 'number') subParts.push(formatSize(entry.size));
    const dateText = formatDate(entry.mtime);
    if (dateText) subParts.push(dateText);
    const meta = make('span', 'wb-folder-meta', subParts.join(' · '));
    tile.append(thumb, label, meta);
    return tile;
  }

  function renderGrid() {
    const subBar = make('div', 'wb-folder-grid-bar');
    const sortBtn = button(null, 'wb-folder-grid-sort', event => openViewOptionsMenu(event.currentTarget));
    sortBtn.append(
      make('span', 'wb-folder-grid-sort-prefix', 'Sorted by '),
      make('strong', '', SORT_LABELS[prefs.sort]),
      make('span', 'wb-sort-arrow', prefs.order === 'asc' ? '▴' : '▾'),
    );
    const hint = make('span', 'wb-folder-grid-hint');
    hint.append('Press ', make('kbd', 'wb-folder-key', 'Space'), ' to preview · ', make('kbd', 'wb-folder-key', '⏎'), ' to open');
    subBar.append(sortBtn, hint);

    const grid = make('div', 'wb-folder-grid');
    grid.setAttribute('role', 'listbox');
    grid.setAttribute('aria-multiselectable', 'true');
    thumbs.start(body);

    for (const entry of entries) grid.append(makeGridTile(entry));
    const wrap = make('div', 'wb-folder-stage');
    wrap.append(subBar, grid);
    activeStage = wrap;
    activeGrid = grid;
    activeList = null;
    syncMoreButton();
    body.replaceChildren(wrap);
  }

  // ---- Data loading & navigation --------------------------------------------------------------------------------------
  async function load(offset = 0) {
    const ask = ++ticket;
    loading = true;
    loadError = null;
    let fellBack = false;
    let added = null;
    if (offset === 0) {
      entries = [];
      totalCount = 0;
      sortCapped = false;
      nextOffset = null;
      selectedPaths.clear();
      anchorPath = null;
      focusPath = null;
      renderCrumbs();
      renderBody();
    } else {
      refreshBtn.setAttribute('aria-busy', 'true');
      syncMoreButton();
    }
    try {
      const params = {
        ...apiParamsFor(currentPath),
        offset: offset || undefined,
        sort: prefs.sort,
        order: prefs.order,
        foldersFirst: prefs.foldersFirst ? '1' : '0',
        hidden: prefs.showDotfiles ? '1' : '0',
        q: serverQuery || undefined,
      };
      const page = await poly.get(kit.api('/api/files', params, currentScope()));
      if (destroyed || ask !== ticket) return;
      if (offset === 0 && typeof page.folder === 'string' && page.folder.trim()) {
        const resolved = trimPath(page.folder);
        if (resolved && resolved !== currentPath && (!currentPath.startsWith('/') || currentPath.startsWith('~') || !currentPath.startsWith(`${resolved}/`))) {
          currentPath = resolved;
          onNavigate?.(currentPath);
        }
      }
      const raw = Array.isArray(page.entries) ? page.entries : [];
      const mapped = raw.map(item => {
        const rawPath = typeof item.path === 'string' ? item.path : '';
        const absPath = /^~?\//.test(rawPath) ? trimPath(rawPath) : joinAbs(currentPath, item.name);
        return {
          name: item.name,
          kind: item.kind === 'directory' ? 'directory' : 'file',
          absPath,
          isLink: Boolean(item.link || item.symlink),
          size: typeof item.size === 'number' ? item.size : null,
          mtime: item.mtime ?? null,
        };
      });
      if (offset === 0) {
        entries = mapped;
        if (!serverQuery) activeMode = pickAutoMode();
      } else {
        entries = entries.concat(mapped);
        added = mapped;
      }
      totalCount = typeof page.total === 'number' ? page.total : entries.length;
      sortCapped = page.sortCapped === true;
      nextOffset = typeof page.nextOffset === 'number' ? page.nextOffset : page.hasMore ? offset + raw.length : null;
      if (offset === 0 && pendingSelectPath) {
        const wanted = pendingSelectPath;
        pendingSelectPath = null;
        if (entries.some(item => item.absPath === wanted)) {
          selectedPaths.add(wanted);
          anchorPath = wanted;
          focusPath = wanted;
        }
      }
    } catch (error) {
      if (destroyed || ask !== ticket) return;
      if (offset === 0 && !hasNavigated && /Choose a directory|ENOTDIR|not a directory/i.test(error?.message || '') && onNotDirectory) {
        fellBack = true;
        onNotDirectory(currentPath);
        return;
      }
      loadError = error?.message || String(error);
    } finally {
      if (!destroyed && !fellBack && ask === ticket) {
        loading = false;
        syncModeButtons();
        renderCrumbs();
        if (offset > 0 && !loadError && added && ((activeMode === 'grid' && activeGrid?.isConnected && thumbs.active()) || (activeMode === 'list' && activeList?.isConnected))) {
          if (activeMode === 'grid') {
            for (const entry of added) activeGrid.append(makeGridTile(entry));
          } else {
            for (const entry of added) activeList.append(makeListRow(entry));
          }
          refreshBtn.setAttribute('aria-busy', 'false');
          syncMoreButton();
          renderFooter();
        } else {
          renderBody();
          if (focusPath) scrollItemIntoView(focusPath);
        }
      }
    }
  }

  function go(nextPath, { pushHistory = true, keepForward = false } = {}) {
    const clean = trimPath(nextPath);
    if (!clean || clean === currentPath) { load(0); return; }
    if (isRemoteSession()) {
      const targetRoot = confinementRoot(clean);
      if (!targetRoot || (clean !== targetRoot && !clean.startsWith(`${targetRoot}/`))) return;
    }
    hasNavigated = true;
    exitPathEdit();
    if (pushHistory && currentPath) backStack.push(currentPath);
    if (!keepForward) forwardStack.length = 0;
    currentPath = clean;
    clearTimeout(filterTimer);
    filterTimer = null;
    filterField.value = '';
    serverQuery = '';
    quickPreviewActive = false;
    lastPreviewedPath = null;
    previewTabId = null;
    body.scrollTop = 0;
    onNavigate?.(currentPath);
    load(0);
  }

  syncModeButtons();
  renderCrumbs();
  load(0);

  return {
    el,
    path: () => currentPath,
    refresh: () => load(0),
    navigate: nextPath => go(nextPath),
    zoom,
    reapplyZoom: () => { if (zoomPct !== 100) applyZoom(); },
    focus: () => focusStage(),
    focusStage,
    focusPath: () => enterPathEdit(),
    focusFilter: () => { exitPathEdit(); filterField.focus(); filterField.select(); },
    stepHistory: delta => { if (delta < 0) stepBack(); else if (delta > 0) stepForward(); },
    destroy() {
      destroyed = true;
      ticket += 1;
      clearTimeout(filterTimer);
      filterTimer = null;
      resetThumbs();
      el.remove();
    },
  };
}
