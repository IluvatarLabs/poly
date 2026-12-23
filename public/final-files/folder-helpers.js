// Pure path, formatting, sort-preference, and bounded lazy thumbnail helpers for `folder-tab.js`.
import { fileIcon } from '../files.js';

const SVG_IMAGE = /\.svg$/i;
export const ANY_IMAGE = /\.(?:png|jpe?g|gif|webp|bmp|ico|avif|svg)$/i;
const MAX_THUMBS = 6;
const MAX_SVG_THUMB = 512 * 1024;
export const ZOOM_MIN = 50;
export const ZOOM_MAX = 300;
export const ZOOM_STEP = 10;
export const FILTER_DEBOUNCE_MS = 180;
export const VIEW_PREF_KEY = 'files.folder-view';
export const SORT_COLS = ['name', 'kind', 'size', 'mtime'];
export const DEFAULT_ORDER = { name: 'asc', kind: 'asc', size: 'desc', mtime: 'desc' };
export const SORT_LABELS = { name: 'Name', kind: 'Kind', size: 'Size', mtime: 'Modified' };

const KIND_BY_EXT = {
  ts: 'TypeScript', tsx: 'TypeScript', mts: 'TypeScript', cts: 'TypeScript',
  js: 'JavaScript', jsx: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript',
  json: 'JSON', jsonc: 'JSON', json5: 'JSON',
  jsonl: 'JSON Lines', ndjson: 'JSON Lines',
  md: 'Markdown', mdx: 'Markdown', markdown: 'Markdown',
  css: 'Stylesheet', scss: 'Stylesheet', sass: 'Stylesheet', less: 'Stylesheet',
  html: 'HTML', htm: 'HTML', vue: 'Vue', svelte: 'Svelte',
  csv: 'CSV Table', tsv: 'TSV Table',
  pdf: 'PDF Document',
  png: 'PNG Image', jpg: 'JPEG Image', jpeg: 'JPEG Image', gif: 'GIF Image',
  webp: 'WebP Image', svg: 'SVG Image', ico: 'Icon', bmp: 'BMP Image', avif: 'AVIF Image', heic: 'HEIC Image',
  py: 'Python', rs: 'Rust', go: 'Go', rb: 'Ruby', java: 'Java', kt: 'Kotlin', swift: 'Swift',
  c: 'C', h: 'Header', hpp: 'Header', cc: 'C++', cpp: 'C++', cxx: 'C++', cs: 'C#', php: 'PHP',
  sql: 'SQL', sh: 'Shell Script', bash: 'Shell Script', zsh: 'Shell Script', fish: 'Shell Script',
  yaml: 'YAML', yml: 'YAML', toml: 'TOML', xml: 'XML', plist: 'Property List', ini: 'Config', env: 'Config',
  lock: 'Lock File', txt: 'Plain Text', log: 'Log File', rst: 'reStructuredText',
  mp4: 'Video', mov: 'Video', webm: 'Video', m4v: 'Video',
  mp3: 'Audio', wav: 'Audio', ogg: 'Audio', m4a: 'Audio',
  zip: 'Archive', tar: 'Archive', gz: 'Archive', tgz: 'Archive', bz2: 'Archive', xz: 'Archive', '7z': 'Archive',
  pt: 'Model Weights', pth: 'Model Weights', ckpt: 'Model Weights', safetensors: 'Model Weights', onnx: 'ONNX Model',
  wasm: 'WebAssembly', bin: 'Binary',
};

// Encode SVG XML text safely as a base64 data: URL for <img> rendering (CSP & XSS safe; scripts cannot execute in <img>).
export function svgDataUrl(text) {
  const bytes = new TextEncoder().encode(String(text || ''));
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return `data:image/svg+xml;base64,${btoa(binary)}`;
}

export const trimPath = value => {
  const clean = String(value || '').replace(/\\/g, '/').replace(/\/+$/, '');
  return clean || (String(value || '').startsWith('/') ? '/' : '');
};

export function folderTitle(path) {
  return trimPath(path).split('/').pop() || path || 'Folder';
}

// A tab's text at `pct` of its size: each of the page's text sizes named, from what Appearance has set now, and
// `--doc-zoom` for what is sized by it alone.
export function zoomText(body, pct, sizes) {
  const page = getComputedStyle(document.documentElement);
  const set = (name, value) => (pct === 100 ? body.style.removeProperty(name) : body.style.setProperty(name, value));
  set('--doc-zoom', pct / 100);
  for (const name of sizes) set(name, `${+(parseFloat(page.getPropertyValue(name)) * pct / 100).toFixed(2)}px`);
}

export function parentFolder(path) {
  const clean = trimPath(path);
  if (!clean || clean === '/' || clean === '~') return null;
  const slash = clean.lastIndexOf('/');
  return slash < 0 ? null : clean.slice(0, slash) || '/';
}

export function resolveDots(value) {
  const head = value.startsWith('~/') ? '~' : '';
  const parts = [];
  for (const part of value.slice(head ? 2 : 1).split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') { if (!parts.length) return head ? null : '/'; parts.pop(); } else parts.push(part);
  }
  if (head) return parts.length ? `~/${parts.join('/')}` : '~';
  return `/${parts.join('/')}`;
}

export function crumbParts(path) {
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

export function formatSize(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes >= 1073741824) return `${(bytes / 1073741824).toFixed(1)} GB`;
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

export function formatDate(mtime) {
  if (mtime === null || mtime === undefined || mtime === '') return '';
  const date = new Date(typeof mtime === 'number' ? mtime : String(mtime));
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const sameYear = date.getFullYear() === now.getFullYear();
  const sameDay = sameYear && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
  if (sameDay) return date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (date.getFullYear() === yesterday.getFullYear() && date.getMonth() === yesterday.getMonth() && date.getDate() === yesterday.getDate()) {
    return 'Yesterday';
  }
  return sameYear
    ? date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
    : date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

export function kindLabel(entry) {
  if (entry.kind === 'directory') return 'Folder';
  const lower = String(entry.name || '').toLowerCase();
  if (lower === 'dockerfile') return 'Dockerfile';
  if (lower === 'makefile') return 'Makefile';
  if (lower.startsWith('.env')) return 'Config';
  const dot = lower.lastIndexOf('.');
  if (dot <= 0 || dot === lower.length - 1) return 'File';
  const ext = lower.slice(dot + 1);
  if (Object.hasOwn(KIND_BY_EXT, ext)) return KIND_BY_EXT[ext];
  return /^[a-z0-9]{1,8}$/.test(ext) ? `${ext.toUpperCase()} File` : 'File';
}

export function sortOrderDetail(col, order) {
  if (col === 'mtime') return order === 'desc' ? 'Newest first' : 'Oldest first';
  if (col === 'size') return order === 'desc' ? 'Largest first' : 'Smallest first';
  return order === 'asc' ? 'A → Z' : 'Z → A';
}

export function joinAbs(dir, name) {
  const base = trimPath(dir);
  if (!base || base === '/') return `/${name}`;
  return `${base}/${name}`;
}

export function readViewPrefs(poly) {
  const saved = poly.store.get(VIEW_PREF_KEY, null);
  const sort = SORT_COLS.includes(saved?.sort) ? saved.sort : 'name';
  const order = saved?.order === 'asc' || saved?.order === 'desc' ? saved.order : DEFAULT_ORDER[sort];
  const foldersFirst = saved?.foldersFirst !== false;
  const showDotfiles = saved?.showDotfiles !== false;
  return { sort, order, foldersFirst, showDotfiles };
}

export function createThumbLoader({ poly, kit, make, apiParamsFor, currentScope, isDestroyed }) {
  let thumbInFlight = 0;
  let thumbQueue = [];
  const thumbControllers = new Set();
  let thumbObserver = null;
  let pendingSlots = null;

  function pumpThumbs() {
    while (thumbInFlight < MAX_THUMBS && thumbQueue.length && !isDestroyed()) {
      const task = thumbQueue.shift();
      if (!task || !task.slot.isConnected) continue;
      thumbInFlight += 1;
      task.run().finally(() => {
        thumbInFlight = Math.max(0, thumbInFlight - 1);
        pumpThumbs();
      });
    }
  }

  function enqueue(slot, entry) {
    thumbQueue.push({
      slot,
      run: () => new Promise(resolve => {
        if (isDestroyed() || !slot.isConnected) { resolve(); return; }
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
              if (isDestroyed() || !slot.isConnected || text.length > MAX_SVG_THUMB) { fallback(); return; }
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

  return {
    reset() {
      thumbObserver?.disconnect();
      thumbObserver = null;
      pendingSlots = null;
      thumbQueue = [];
      thumbInFlight = 0;
      for (const ctrl of thumbControllers) ctrl.abort();
      thumbControllers.clear();
    },
    start(rootEl) {
      pendingSlots = new WeakMap();
      thumbObserver = new IntersectionObserver(records => {
        for (const rec of records) {
          if (!rec.isIntersecting) continue;
          const entry = pendingSlots?.get(rec.target);
          if (!entry) continue;
          pendingSlots.delete(rec.target);
          thumbObserver?.unobserve(rec.target);
          enqueue(rec.target, entry);
        }
      }, { root: rootEl, rootMargin: '160px' });
    },
    observe(slot, entry) {
      pendingSlots?.set(slot, entry);
      thumbObserver?.observe(slot);
    },
    active: () => Boolean(thumbObserver),
  };
}
