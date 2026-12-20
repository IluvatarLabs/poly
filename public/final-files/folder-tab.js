// Folder Browser tab: browses any local (or outside-project) directory inside a middle tab, with clickable breadcrumbs,
// Back/Up navigation, live name filtering, automatic Grid gallery view with lazy bounded thumbnails for image-heavy
// folders (e.g. screenshot review directories), List view with size/date metadata, pagination, context menus, and
// per-tab zoom (`Ctrl+=` / `Ctrl+-` / `Ctrl+0`).
import { fileIcon } from '../files.js';

const RASTER_IMAGE = /\.(?:png|jpe?g|gif|webp|bmp|ico|avif)$/i;
const SVG_IMAGE = /\.svg$/i;
const ANY_IMAGE = /\.(?:png|jpe?g|gif|webp|bmp|ico|avif|svg)$/i;
const MAX_THUMBS = 6;
const MAX_SVG_THUMB = 512 * 1024;
const ZOOM_MIN = 50;
const ZOOM_MAX = 300;
const ZOOM_STEP = 10;

export function svgDataUrl(text) {
  const bytes = new TextEncoder().encode(String(text || ''));
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:image/svg+xml;base64,${btoa(binary)}`;
}

const trimPath = value => {
  const clean = String(value || '').replace(/\\/g, '/').replace(/\/+$/, '');
  return clean || (String(value || '').startsWith('/') ? '/' : '');
};

export function folderTitle(path) {
  const clean = trimPath(path);
  if (clean === '/' || clean === '~') return clean;
  return clean.split('/').pop() || clean || 'Folder';
}

function parentFolder(path) {
  const clean = trimPath(path);
  if (!clean || clean === '/' || clean === '~') return null;
  const slash = clean.lastIndexOf('/');
  if (slash < 0) return null;
  if (slash === 0) return '/';
  return clean.slice(0, slash);
}

function crumbParts(path) {
  const clean = trimPath(path);
  if (clean === '/') return [{ label: '/', path: '/' }];
  if (clean === '~') return [{ label: '~', path: '~' }];
  const tilde = clean.startsWith('~/');
  const root = tilde ? '~' : clean.startsWith('/') ? '/' : '';
  const body = tilde ? clean.slice(2) : clean.startsWith('/') ? clean.slice(1) : clean;
  const segments = body.split('/').filter(Boolean);
  const out = [];
  if (root) out.push({ label: root, path: root });
  let acc = root === '/' ? '' : root;
  for (const seg of segments) {
    acc = acc ? `${acc}/${seg}` : `/${seg}`;
    out.push({ label: seg, path: acc });
  }
  return out;
}

function formatSize(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes >= 1073741824) return `${(bytes / 1073741824).toFixed(1)} GB`;
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function formatDate(mtime) {
  if (mtime === null || mtime === undefined || mtime === '') return '';
  const date = new Date(typeof mtime === 'number' ? mtime : String(mtime));
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const sameYear = date.getFullYear() === now.getFullYear();
  const sameDay = sameYear && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  return sameDay
    ? date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
    : sameYear
      ? date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
      : date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

function joinAbs(dir, name) {
  const base = trimPath(dir);
  if (!base || base === '/') return `/${name}`;
  return `${base}/${name}`;
}

export function createFolderTab({
  poly, kit, scope = null, scopeOf = null, path: initialPath, isRemote = false, canOpenTerminal = true,
  onNavigate, onNotDirectory = null, openFile, canPromote = () => true, fileMenu, folderMenu, revealInFinder, openTerminal,
}) {
  const { make, button, iconButton } = kit;
  const say = error => poly.ui.toast(error?.message || String(error));
  const currentScope = () => (typeof scopeOf === 'function' ? scopeOf() : scope);
  const isRemoteSession = () => poly.state.remoteSession?.remote === true;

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

  let currentPath = trimPath(initialPath);
  const backStack = [];
  let entries = [];
  let nextOffset = null;
  let loading = false;
  let loadError = null;
  let ticket = 0;
  let destroyed = false;
  let hasNavigated = false;
  let userMode = null; // null = auto (Grid if >=50% images, else List), or explicit 'list' | 'grid'
  let activeMode = 'list';
  let zoomPct = 100;

  // Bounded thumbnail loading queue + IntersectionObserver and incremental pagination refs for Grid/List views.
  let thumbInFlight = 0;
  let thumbQueue = [];
  let thumbControllers = new Set();
  let thumbObserver = null;
  let pendingSlots = null;
  let activeStage = null;
  let activeGrid = null;
  let activeList = null;
  let activeMoreBtn = null;

  function resetThumbs() {
    thumbObserver?.disconnect();
    thumbObserver = null;
    pendingSlots = null;
    activeStage = null;
    activeGrid = null;
    activeList = null;
    activeMoreBtn = null;
    thumbQueue = [];
    thumbInFlight = 0;
    for (const ctrl of thumbControllers) ctrl.abort();
    thumbControllers.clear();
  }

  function pumpThumbs() {
    while (thumbInFlight < MAX_THUMBS && thumbQueue.length && !destroyed) {
      const task = thumbQueue.shift();
      if (!task || !task.slot.isConnected) continue;
      thumbInFlight += 1;
      task.run().finally(() => {
        thumbInFlight = Math.max(0, thumbInFlight - 1);
        pumpThumbs();
      });
    }
  }

  function enqueueThumb(slot, entry) {
    thumbQueue.push({
      slot,
      run: () => new Promise(resolve => {
        if (destroyed || !slot.isConnected) { resolve(); return; }
        const fallback = () => {
          if (slot.isConnected) slot.replaceChildren(fileIcon(entry.name));
          resolve();
        };
        if (SVG_IMAGE.test(entry.name)) {
          const ctrl = new AbortController();
          thumbControllers.add(ctrl);
          poly.raw(kit.api('/api/files/read', apiParamsFor(entry.absPath), currentScope()), { signal: ctrl.signal })
            .then(async response => {
              const sizeHeader = Number(response.headers.get('Content-Length')) || 0;
              if (sizeHeader > MAX_SVG_THUMB) { ctrl.abort(); fallback(); return; }
              const text = await response.text();
              if (destroyed || !slot.isConnected || text.length > MAX_SVG_THUMB) { fallback(); return; }
              const img = make('img', 'wb-folder-img');
              img.alt = entry.name;
              img.decoding = 'async';
              img.draggable = false;
              img.onload = () => resolve();
              img.onerror = fallback;
              img.src = svgDataUrl(text);
              slot.replaceChildren(img);
            })
            .catch(fallback)
            .finally(() => thumbControllers.delete(ctrl));
          return;
        }
        const img = make('img', 'wb-folder-img');
        img.alt = entry.name;
        img.decoding = 'async';
        img.draggable = false;
        img.onload = () => resolve();
        img.onerror = fallback;
        img.src = poly.url(kit.api('/api/files/raw', apiParamsFor(entry.absPath), currentScope()));
        slot.replaceChildren(img);
      }),
    });
    pumpThumbs();
  }

  // ---- DOM scaffold ---------------------------------------------------------------------------------------------------
  const el = make('div', 'wb-doc wb-folder-tab');

  const topBar = make('div', 'wb-folder-bar');
  const navGroup = make('div', 'wb-folder-nav');
  const backBtn = iconButton('arrow-left', 'Back', () => {
    const prev = backStack.pop();
    if (prev) go(prev, { pushHistory: false });
  });
  const upBtn = iconButton('chevron-up', 'Parent folder', () => {
    const up = allowedParent(currentPath);
    if (up) go(up);
  });
  navGroup.append(backBtn, upBtn);

  const crumbs = make('nav', 'wb-crumbs');
  crumbs.setAttribute('aria-label', 'Folder path');

  const controls = make('div', 'wb-folder-controls');
  const filterField = make('input', 'input wb-folder-filter');
  filterField.type = 'search';
  filterField.placeholder = 'Filter…';
  filterField.setAttribute('aria-label', 'Filter folder entries');
  filterField.spellcheck = false;
  filterField.autocomplete = 'off';
  filterField.addEventListener('input', () => renderBody());
  filterField.addEventListener('keydown', event => {
    if (event.key === 'Escape' && filterField.value) {
      event.preventDefault();
      event.stopPropagation();
      filterField.value = '';
      renderBody();
    }
  });

  const viewSeg = make('div', 'segmented wb-doc-seg');
  viewSeg.setAttribute('role', 'group');
  viewSeg.setAttribute('aria-label', 'Folder view');
  const listBtn = button('List', '', () => setMode('list', true));
  const gridBtn = button('Grid', '', () => setMode('grid', true));
  viewSeg.append(listBtn, gridBtn);

  const finderBtn = (isRemote || isRemoteSession()) ? null : iconButton('folder', 'Reveal in Finder', () => revealInFinder(currentPath));
  const termBtn = iconButton('terminal', canOpenTerminal ? 'Open terminal here' : 'Terminal unavailable for another host', () => openTerminal(currentPath));
  termBtn.disabled = !canOpenTerminal;
  const copyBtn = iconButton('copy', 'Copy path', () => navigator.clipboard.writeText(currentPath).then(() => poly.ui.toast('Copied'), say));
  const refreshBtn = iconButton('refresh', 'Refresh', () => load(0));

  controls.append(filterField, viewSeg, ...(finderBtn ? [finderBtn] : []), termBtn, copyBtn, refreshBtn);
  topBar.append(navGroup, crumbs, controls);

  const body = make('div', 'wb-doc-body wb-folder-body');
  const foot = make('div', 'wb-foot');
  const facts = make('span', 'wb-foot-facts');
  // Its zoom at the foot's end, always, as a document's (`pane.js` `syncZoomBadge`): −, the level (a click resets it), +.
  const zoomBox = make('div', 'wb-zoom-ctl');
  zoomBox.setAttribute('role', 'group');
  zoomBox.setAttribute('aria-label', 'Zoom');
  const zoomOut = iconButton('minus', 'Zoom out (⌃-)', () => zoom(-1));
  const zoomBtn = button('100%', 'wb-link wb-zoom-badge', () => setZoom(100));
  zoomBtn.title = 'Reset zoom (⌃0)';
  const zoomIn = iconButton('plus', 'Zoom in (⌃=)', () => zoom(1));
  zoomBox.append(zoomOut, zoomBtn, zoomIn);
  foot.append(facts, zoomBox);

  el.append(topBar, body, foot);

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

  // ---- Breadcrumbs ----------------------------------------------------------------------------------------------------
  function renderCrumbs() {
    backBtn.disabled = backStack.length === 0;
    upBtn.disabled = !allowedParent(currentPath);
    facts.title = currentPath;
    const parts = confinedCrumbs(currentPath);
    const nodes = [];
    const MAX_SHOWN = 4;
    let shown = parts;
    if (parts.length > MAX_SHOWN) {
      const hidden = parts.slice(0, parts.length - (MAX_SHOWN - 1));
      shown = parts.slice(parts.length - (MAX_SHOWN - 1));
      const more = button('…', 'wb-crumb wb-crumb-more', event => {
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
        const btn = button(part.label, 'wb-crumb', () => go(part.path));
        btn.title = part.path;
        nodes.push(btn);
      }
    });
    crumbs.replaceChildren(...nodes);
  }

  // ---- Entry activation & context menu --------------------------------------------------------------------------------
  function activate(entry, preview = true) {
    if (entry.kind === 'directory') { go(entry.absPath); return; }
    openFile(entry.absPath, { preview });
  }

  function onEntryMenu(event, entry) {
    event.preventDefault();
    event.stopPropagation();
    const at = { clientX: event.clientX, clientY: event.clientY };
    const promise = entry.kind === 'directory' ? folderMenu(entry.absPath) : fileMenu(entry.absPath);
    if (!promise) return;
    Promise.resolve(promise).then(items => { if (items?.length) poly.ui.menu(at, items); }, say);
  }

  // ---- Body rendering -------------------------------------------------------------------------------------------------
  function renderFacts(shownCount) {
    if (loadError) { facts.textContent = currentPath; return; }
    if (loading && !entries.length) { facts.textContent = 'Loading…'; return; }
    const total = entries.length;
    const dirs = entries.filter(entry => entry.kind === 'directory').length;
    const imgs = entries.filter(entry => entry.kind !== 'directory' && ANY_IMAGE.test(entry.name)).length;
    const filtering = Boolean(filterField.value.trim());
    const moreMark = nextOffset !== null ? '+' : '';
    const unit = total === 1 && nextOffset === null ? 'item' : 'items';
    const parts = [];
    if (filtering) parts.push(`${shownCount} of ${total}${moreMark} ${unit}`);
    else parts.push(`${total}${moreMark} ${unit}`);
    if (!filtering && dirs > 0 && dirs < total) parts.push(`${dirs} ${dirs === 1 ? 'folder' : 'folders'}`);
    if (!filtering && imgs > 0) parts.push(`${imgs} ${imgs === 1 ? 'image' : 'images'}`);
    facts.textContent = parts.join(' · ');
  }

  function renderBody() {
    resetThumbs();
    refreshBtn.setAttribute('aria-busy', String(loading));
    if (loadError) {
      const box = make('div', 'wb-placeholder');
      box.append(make('p', 'wb-placeholder-words', loadError), button('Retry', 'btn', () => load(0)));
      body.replaceChildren(box);
      renderFacts(0);
      return;
    }
    if (loading && !entries.length) {
      body.replaceChildren(make('p', 'wb-held', 'Loading…'));
      renderFacts(0);
      return;
    }
    const q = filterField.value.trim().toLowerCase();
    const shown = q ? entries.filter(entry => entry.name.toLowerCase().includes(q)) : entries;
    renderFacts(shown.length);
    if (!shown.length) {
      if (q) {
        const box = make('div', 'wb-placeholder');
        box.append(make('p', 'wb-placeholder-words', `No items matching “${filterField.value.trim()}”.`),
          button('Clear filter', 'btn', () => { filterField.value = ''; renderBody(); filterField.focus(); }));
        body.replaceChildren(box);
      } else {
        body.replaceChildren(make('p', 'wb-held', 'This folder is empty.'));
      }
      return;
    }
    if (activeMode === 'grid') renderGrid(shown);
    else renderList(shown);
  }

  function syncMoreButton() {
    if (!activeStage) return;
    if (nextOffset === null) {
      activeMoreBtn?.remove();
      activeMoreBtn = null;
      return;
    }
    if (!activeMoreBtn || !activeMoreBtn.isConnected) {
      activeMoreBtn = button('Load more…', 'btn wb-folder-more', () => {
        if (nextOffset === null || loading) return;
        activeMoreBtn.disabled = true;
        activeMoreBtn.textContent = 'Loading…';
        load(nextOffset);
      });
      activeStage.append(activeMoreBtn);
    }
    activeMoreBtn.disabled = loading;
    activeMoreBtn.textContent = loading ? 'Loading…' : 'Load more…';
  }

  function makeListRow(entry) {
    const row = button(null, 'wb-row wb-folder-item', () => activate(entry, true));
    row.setAttribute('role', 'listitem');
    row.title = entry.isLink ? `${entry.absPath}\nA link` : entry.absPath;
    row.addEventListener('dblclick', () => { if (entry.kind !== 'directory' && canPromote(entry.absPath)) activate(entry, false); });
    row.addEventListener('contextmenu', event => onEntryMenu(event, entry));
    const sizeText = entry.kind === 'directory' ? '' : formatSize(entry.size);
    const dateText = formatDate(entry.mtime);
    row.append(fileIcon(entry.name, entry.kind), make('span', 'wb-name', entry.name));
    if (entry.isLink) {
      const mark = kit.icon('link');
      mark.classList.add('wb-link-mark');
      mark.setAttribute('aria-label', 'Link');
      row.append(mark);
    }
    if (sizeText) row.append(make('span', 'wb-folder-size', sizeText));
    if (dateText) row.append(make('span', 'wb-folder-date', dateText));
    return row;
  }

  function renderList(shown) {
    const list = make('div', 'wb-folder-list');
    list.setAttribute('role', 'list');
    for (const entry of shown) list.append(makeListRow(entry));
    const wrap = make('div', 'wb-folder-stage');
    wrap.append(list);
    activeStage = wrap;
    activeList = list;
    activeGrid = null;
    syncMoreButton();
    body.replaceChildren(wrap);
  }

  function makeGridTile(entry) {
    const tile = button(null, 'wb-folder-tile', () => activate(entry, true));
    tile.setAttribute('role', 'listitem');
    tile.title = entry.isLink ? `${entry.absPath}\nA link` : entry.absPath;
    tile.addEventListener('dblclick', () => { if (entry.kind !== 'directory' && canPromote(entry.absPath)) activate(entry, false); });
    tile.addEventListener('contextmenu', event => onEntryMenu(event, entry));

    const thumb = make('div', 'wb-folder-thumb');
    thumb.append(fileIcon(entry.name, entry.kind));
    if (entry.kind !== 'directory' && (RASTER_IMAGE.test(entry.name) || SVG_IMAGE.test(entry.name))) {
      thumb.classList.add('wb-folder-thumb-img');
      pendingSlots?.set(thumb, entry);
      thumbObserver?.observe(thumb);
    }
    const label = make('span', 'wb-folder-label', entry.name);
    tile.append(thumb, label);
    return tile;
  }

  function renderGrid(shown) {
    const grid = make('div', 'wb-folder-grid');
    grid.setAttribute('role', 'list');
    pendingSlots = new WeakMap();
    thumbObserver = new IntersectionObserver(records => {
      for (const rec of records) {
        if (!rec.isIntersecting) continue;
        const entry = pendingSlots?.get(rec.target);
        if (!entry) continue;
        pendingSlots.delete(rec.target);
        thumbObserver?.unobserve(rec.target);
        enqueueThumb(rec.target, entry);
      }
    }, { root: body, rootMargin: '160px' });

    for (const entry of shown) grid.append(makeGridTile(entry));
    const wrap = make('div', 'wb-folder-stage');
    wrap.append(grid);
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
      nextOffset = null;
      renderCrumbs();
      renderBody();
    } else {
      refreshBtn.setAttribute('aria-busy', 'true');
      syncMoreButton();
    }
    try {
      const page = await poly.get(kit.api('/api/files', { ...apiParamsFor(currentPath), offset: offset || undefined }, currentScope()));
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
        entries.sort((a, b) => Number(b.kind === 'directory') - Number(a.kind === 'directory') || a.name.localeCompare(b.name, undefined, { numeric: true }));
        activeMode = pickAutoMode();
      } else {
        entries = entries.concat(mapped);
        added = mapped;
      }
      nextOffset = typeof page.nextOffset === 'number' ? page.nextOffset : page.hasMore ? offset + raw.length : null;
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
        const q = filterField.value.trim().toLowerCase();
        if (offset > 0 && !loadError && added && ((activeMode === 'grid' && activeGrid?.isConnected && thumbObserver) || (activeMode === 'list' && activeList?.isConnected))) {
          const toAppend = q ? added.filter(entry => entry.name.toLowerCase().includes(q)) : added;
          if (activeMode === 'grid') {
            for (const entry of toAppend) activeGrid.append(makeGridTile(entry));
          } else {
            for (const entry of toAppend) activeList.append(makeListRow(entry));
          }
          const shownCount = q ? entries.filter(entry => entry.name.toLowerCase().includes(q)).length : entries.length;
          refreshBtn.setAttribute('aria-busy', 'false');
          syncMoreButton();
          renderFacts(shownCount);
        } else {
          renderBody();
        }
      }
    }
  }

  function go(nextPath, { pushHistory = true } = {}) {
    const clean = trimPath(nextPath);
    if (!clean || clean === currentPath) { load(0); return; }
    if (isRemoteSession()) {
      const root = confinementRoot(currentPath);
      if (root && clean !== root && !clean.startsWith(`${root}/`)) return;
    }
    hasNavigated = true;
    if (pushHistory && currentPath) backStack.push(currentPath);
    currentPath = clean;
    filterField.value = '';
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
    focus: () => filterField.focus(),
    destroy() {
      destroyed = true;
      ticket += 1;
      resetThumbs();
      el.remove();
    },
  };
}
