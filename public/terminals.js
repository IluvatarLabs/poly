// Terminals: each chat's shells as tabs in the middle panes (`poly.tabs`), as many as the user opens. Shells live in
// the engine, which keeps each one's last 256 KB of output; live xterm.js instances are parked (up to 24, with WebGL
// released while detached) across chat switches to preserve the exact screen and full scrollback, and re-synced from
// the engine snapshot on initial mount or after a flood reset. Each shell is its own tab; splitting opens a new shell
// tab in an adjacent pane (`split`). Tab placement and active tab state are managed by the frame.

import { keepSame, poly as root, shell as page } from './core.js';

// Shared divider and window-resize tracker across all terminal instances so PTY resize RPCs are held while a drag is
// active and coalesced into one resize once the drag settles.
const resizeWaiters = new Set();
let resizeTracked = false;
let dragResizing = false;
let windowResizeTimer = null;
const isResizeHeld = () => dragResizing || windowResizeTimer !== null || Boolean(document.querySelector('.divider.dragging, .resize-cover'));
function releaseResizeHold() {
  if (isResizeHeld()) return;
  requestAnimationFrame(() => {
    if (isResizeHeld()) return;
    for (const flush of resizeWaiters) flush();
  });
}
function trackResizeDrags() {
  if (resizeTracked) return;
  resizeTracked = true;
  const finishDrag = () => {
    if (!dragResizing) return;
    dragResizing = false;
    requestAnimationFrame(() => releaseResizeHold());
  };
  document.addEventListener('pointerdown', event => {
    if (event.button === 0 && event.target?.closest?.('.divider')) dragResizing = true;
  }, true);
  window.addEventListener('pointerup', finishDrag, true);
  window.addEventListener('pointercancel', finishDrag, true);
  document.addEventListener('lostpointercapture', finishDrag, true);
  window.addEventListener('blur', finishDrag);
  document.addEventListener('keydown', event => { if (event.key === 'Escape') finishDrag(); }, true);
  window.addEventListener('resize', () => {
    clearTimeout(windowResizeTimer);
    windowResizeTimer = setTimeout(() => {
      windowResizeTimer = null;
      releaseResizeHold();
    }, 180);
  });
}

// POSIX single-quote shell escaping.
export const shellQuote = value => (/^[A-Za-z0-9@%_+=:,./-]+$/.test(value) ? value : `'${String(value).replace(/'/g, "'\\''")}'`);
const POLY_DRAGS = ['application/x-poly-tab', 'application/x-poly-chat', 'application/x-poly-path'];
const isFileDrop = event => {
  const types = [...(event.dataTransfer?.types || [])];
  return types.includes('Files') && !types.some(type => POLY_DRAGS.includes(type));
};

// The last `rows` lines of `text` as a code block for a message, its fence longer than any backtick run in them.
export function fenced(text, rows = Infinity) {
  const body = text.replace(/\r\n?/g, '\n').split('\n').map(line => line.trimEnd()).join('\n').replace(/^\n+|\n+$/g, '')
    .split('\n').slice(-rows).join('\n');
  const fence = '`'.repeat(Math.max(3, ...(body.match(/`+/g) || []).map(run => run.length + 1)));
  return `${fence}text\n${body}\n${fence}\n`;
}

// ---- xterm.js, loaded when a shell is first drawn (Settings' sign-in terminal draws with it too) ---------------------
let library = null;
let sheet = null;
export function loadXterm() {
  if (library) return library;
  if (!sheet) {
    sheet = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: 'vendor/xterm/xterm.css' });
    document.head.append(sheet);
    // xterm.js injects <style> elements without a CSP nonce option, so attach the page's nonce to them.
    const create = document.createElement.bind(document);
    document.createElement = (tag, options) => {
      const element = create(tag, options);
      if (String(tag).toLowerCase() === 'style') element.nonce = root.nonce;
      return element;
    };
  }
  library = Promise.all([
    import('./vendor/xterm/xterm.mjs'), import('./vendor/xterm/addon-fit.mjs'),
    import('./vendor/xterm/addon-web-links.mjs'), import('./vendor/xterm/addon-webgl.mjs'),
    import('./vendor/xterm/addon-search.mjs'), import('./vendor/xterm/addon-unicode11.mjs'),
  ]).then(modules => Object.assign({}, ...modules));
  library.catch(() => { library = null; });
  return library;
}
// The colour a theme token has now, as `getComputedStyle` gives it.
let probe = null;
export function colour(token) {
  if (!probe) {
    probe = document.createElement('span');
    probe.hidden = true;
    document.body.append(probe);
  }
  probe.style.setProperty('color', `var(${token})`);
  return getComputedStyle(probe).color;
}

export function terminals(poly, kit) {
  trackResizeDrags();
  const { make, iconButton } = kit;
  const enc = encodeURIComponent;
  let chatId = null;          // the chat whose terminals are drawn
  let tabs = [];              // { id, shell (its shell's id, null while `hold` waits for it), box }
  const infos = new Map();    // shell id → TerminalInfo, for that chat
  const views = new Map();    // shell id → what is drawn of it (active chat)
  const PARK_LIMIT = 24;
  const parked = new Map();   // shell id → detached live view (LRU, WebGL disposed while detached)
  let wasConnected = true;
  let listing = null;         // the list being read for the chat
  let openWhenListed = null;  // { id, pane, beside, focus }: a shell just opened, whose tab comes to the front once listed
  const opening = new Map();  // chat id → how many shells this page has asked the engine to open there, not yet answered
  let leaving = null;         // the active chat holding no message whose terminal the user closed
  const made = new Set();     // chats created by opening a terminal (`ensureChat`), by id
  let lib = null;             // the library, once loaded

  // ---- Theme colours --------------------------------------------------------------------------------------------------
  // Background, foreground, cursor, and selection come from the theme's tokens (code surface/text and page selection);
  // the 16 ANSI colours come from `--term-*` in xterm's `ITheme` order, read from live computed styles.
  const HUES = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
  const SIXTEEN = [
    ...HUES.map(hue => [hue, `--term-${hue}`]),
    ...HUES.map(hue => [`bright${hue[0].toUpperCase()}${hue.slice(1)}`, `--term-bright-${hue}`]),
  ];
  function theme() {
    const background = colour('--bg');
    const foreground = colour('--syntax-text');
    return { ...Object.fromEntries(SIXTEEN.map(([key, token]) => [key, colour(token)])), background, foreground, cursor: foreground, cursorAccent: background, selectionBackground: colour('--selection') };
  }
  // A token as the search addon's marks take a colour, "#RRGGBB", since xterm.js drops a mark's alpha
  // (`@xterm/addon-search` 0.16.0, `typings/addon-search.d.ts`): painted over the terminal's ground, as the page shows
  // a translucent token over it.
  let paint = null;
  function opaque(token) {
    paint ||= Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true });
    paint.fillStyle = colour('--bg');
    paint.fillRect(0, 0, 1, 1);
    paint.fillStyle = colour(token);
    paint.fillRect(0, 0, 1, 1);
    const [red, green, blue] = paint.getImageData(0, 0, 1, 1).data;
    return `#${[red, green, blue].map(value => value.toString(16).padStart(2, '0')).join('')}`;
  }
  // The page's search colours (the chat's find, `chat.css`; the editor's, `editor.js`): every match, and the one in front.
  // The match in front is also the terminal's selection, as the addon makes it.
  function marks() {
    const match = opaque('--search-match');
    const current = opaque('--search-match-current');
    return { matchBackground: match, matchBorder: match, matchOverviewRuler: match, activeMatchBackground: current, activeMatchBorder: current, activeMatchColorOverviewRuler: current };
  }
  // Contrast ratio floor (`minimumContrastRatio`): 4.5 on light backgrounds, 3 on dark backgrounds (classified by
  // whether black or white has higher relative luminance contrast against the background).
  function minimumContrast() {
    const ground = opaque('--bg');
    const [red, green, blue] = [1, 3, 5].map(at => parseInt(ground.slice(at, at + 2), 16) / 255)
      .map(value => (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
    const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
    return (luminance + 0.05) / 0.05 >= 1.05 / (luminance + 0.05) ? 4.5 : 3;
  }

  // ---- Terminal settings (read from preferences and refreshed on `prefs`) ---------------------------------------------
  // Settings › Terminal: font family (`''` uses `--mono`), line height, cursor shape and blink, and scrollback.
  const font = () => prefs.family || getComputedStyle(document.documentElement).getPropertyValue('--mono').trim() || 'ui-monospace, "SF Mono", Menlo, monospace';
  const prefs = { size: 13, meta: false, copy: false, osc52: true, family: '', lineHeight: 1.2, cursorStyle: 'block', cursorBlink: true, scrollback: 1000 };
  const within = (value, low, high, fallback) => (Number.isFinite(value) ? Math.min(high, Math.max(low, value)) : fallback);
  function readPrefs() {
    const size = Number(poly.store.get('terminal-font-size', 13));
    prefs.size = Number.isFinite(size) ? Math.min(24, Math.max(10, size)) : 13;
    prefs.family = String(poly.store.get('terminal-font-family', '') || '').trim();
    prefs.lineHeight = within(Number(poly.store.get('terminal-line-height', 1.2)), 1, 2, 1.2);
    const cursor = poly.store.get('terminal-cursor-style', 'block');
    prefs.cursorStyle = ['block', 'bar', 'underline'].includes(cursor) ? cursor : 'block';
    prefs.cursorBlink = poly.store.get('terminal-cursor-blink', true) !== false;
    prefs.scrollback = Math.round(within(Number(poly.store.get('terminal-scrollback', 1000)), 1000, 100000, 1000));
    prefs.meta = poly.store.get('terminal-option-meta', false) === true;
    prefs.copy = poly.store.get('terminal-copy-on-select', false) === true;
    // "Allow TUI clipboard writes (OSC 52)" preference, enabled by default.
    prefs.osc52 = poly.store.get('terminal-osc52-clipboard', true) !== false;
  }
  readPrefs();
  // A terminal tab's font: Settings › Terminal's size times the tab's own zoom (⌘= / ⌘- / ⌘0, `zoom`, below), in whole
  // pixels, as Terminal.app and iTerm2 step a window's or a session's font by a point.
  // A phone's text stands a step larger, as all its code does (`mobile.css`, Sizes).
  const sizeOf = view => Math.max(1, Math.round((prefs.size + (page.phone ? 1 : 0)) * kit.tabZoom.of(`terminal:${view.id}`) / 100));
  const PREFS = new Set(['code-font', 'terminal-font-size', 'terminal-option-meta', 'terminal-copy-on-select', 'terminal-osc52-clipboard',
    'terminal-font-family', 'terminal-line-height', 'terminal-cursor-style', 'terminal-cursor-blink', 'terminal-scrollback']);
  poly.on('prefs', event => {
    if (!PREFS.has(event?.key)) return;
    readPrefs();
    // Apply updated settings immediately and refit columns. Defer reading `--mono` until after other `prefs` handlers
    // have updated the root font custom property.
    queueMicrotask(() => {
      const family = font();
      for (const view of [...views.values(), ...parked.values()]) {
        const term = view.term;
        if (!term) continue;
        if (term.options.fontFamily !== family) term.options.fontFamily = family;
        if (term.options.fontSize !== sizeOf(view)) term.options.fontSize = sizeOf(view);
        if (term.options.macOptionIsMeta !== prefs.meta) term.options.macOptionIsMeta = prefs.meta;
        if (term.options.lineHeight !== prefs.lineHeight) term.options.lineHeight = prefs.lineHeight;
        if (term.options.cursorStyle !== prefs.cursorStyle) term.options.cursorStyle = prefs.cursorStyle;
        if (term.options.cursorBlink !== prefs.cursorBlink) term.options.cursorBlink = prefs.cursorBlink;
        if (term.options.scrollback !== prefs.scrollback) term.options.scrollback = prefs.scrollback;
        if (!view.parked) fit(view);
      }
    });
  });

  // ---- Copy from a terminal program via OSC 52 ------------------------------------------------------------------------
  // Programs that copy via OSC 52 (tmux, Neovim, Zellij, fzf), locally or over SSH, write text to the clipboard.
  // Register an OSC 52 handler via xterm.js's `parser.registerOscHandler(52, …)`: payload is "Pc;Pd" where Pc is empty
  // or targets c/p/q/s/0-7 and Pd is base64-encoded UTF-8. Queries ("?") are never answered so clipboard contents are
  // never leaked to terminal programs; empty payloads, invalid base64, and payloads exceeding 128 KiB are ignored;
  // replayed output (`sync`) never copies; multiple rapid writes coalesce to the last one. `atob` accepts wrapped
  // base64 lines and rejects invalid characters.
  function osc52Text(data) {
    const semi = data.indexOf(';');
    if (semi < 0 || !/^[cpqs0-7]*$/.test(data.slice(0, semi))) return null;
    const payload = data.slice(semi + 1);
    if (payload === '?' || payload.length > 128 * 1024) return null;
    try { return new TextDecoder().decode(Uint8Array.from(atob(payload), char => char.charCodeAt(0))) || null; }
    catch { return null; }
  }
  let copying = null;        // the text of the last write of this moment, until it is written
  let blockedShown = false;  // show the blocked-OSC-52 notice at most once per run
  function osc52(view, data) {
    const text = osc52Text(data);
    if (text === null || view.replaying || view.parked) return true;
    if (!prefs.osc52) {
      if (!blockedShown) {
        poly.ui.toast('Terminal clipboard write blocked', { action: 'Open Setting', run: () => poly.settings.open('terminal', 'terminal-osc52-clipboard') });
        blockedShown = true;
      }
      return true;
    }
    if (copying === null) queueMicrotask(() => { const last = copying; copying = null; writeCopied(last); });
    copying = text;
    return true;
  }
  // Write to the clipboard; if the browser or webview refuses without a recent user gesture, show a toast with a Copy
  // button that writes on click. Each notice replaces the previous one.
  function writeCopied(text) {
    navigator.clipboard.writeText(text).catch(() => poly.ui.toast('Terminal copy needs a click', {
      error: true, action: 'Copy', run: () => navigator.clipboard.writeText(text).catch(page.fail),
    }));
  }

  // ---- One shell, drawn -----------------------------------------------------------------------------------------------
  const WEBGL_MAX_RETRIES = 3;
  const WEBGL_HEALTHY_MS = 10_000;
  function attachWebgl(view, xterm, recovering = false) {
    if (view.gone || view.parked || !view.term) return;
    clearTimeout(view.webglHealthyTimer);
    view.webglHealthyTimer = null;
    const retry = () => {
      if (view.gone || view.parked || !view.term || view.webglRetries >= WEBGL_MAX_RETRIES) return;
      view.webglRetries += 1;
      const delay = 150 * view.webglRetries;
      clearTimeout(view.webglRetryTimer);
      view.webglRetryTimer = setTimeout(() => {
        view.webglRetryTimer = null;
        requestAnimationFrame(() => attachWebgl(view, xterm, true));
      }, delay);
    };
    try {
      const webgl = new xterm.WebglAddon();
      view.webgl = webgl;
      webgl.onContextLoss(() => {
        if (view.webgl !== webgl) return;
        view.webgl = null;
        clearTimeout(view.webglHealthyTimer);
        view.webglHealthyTimer = null;
        // The keys let go of before the renderer goes, as parking and closing do (`letGoOfKeys`), so that its cursor's
        // blink stops with it; a terminal that had them takes them back once the renderer has gone.
        const had = Boolean(view.term?.textarea) && document.activeElement === view.term.textarea;
        letGoOfKeys(view);
        try { webgl.dispose(); } catch { /* already disposed */ }
        if (had && !view.gone && !view.parked) view.term.focus();
        retry();
      });
      view.term.loadAddon(webgl);
      if (recovering) view.term.refresh(0, view.term.rows - 1);
      if (view.webglRetries > 0) {
        view.webglHealthyTimer = setTimeout(() => {
          view.webglHealthyTimer = null;
          if (!view.gone && view.webgl === webgl) view.webglRetries = 0;
        }, WEBGL_HEALTHY_MS);
      }
    } catch {
      view.webgl = null;
      if (recovering) retry();
    }
  }
  const isMobileTerminalViewport = () => !poly.app.native && (
    poly.app.ios
    || (poly.state.remoteSession?.remote === true
      && window.matchMedia('(max-width: 768px), (pointer: coarse) and (orientation: landscape) and (max-height: 768px)').matches)
  );
  // One opened on a phone fits it, as a window's fits the window, until a window shows it (`TerminalInfo.phone`). Any other
  // keeps the size its window gave it, and a phone follows that (`terminal-resized`).
  const keepsSize = view => isMobileTerminalViewport() && !infos.get(view.id)?.phone;
  const onPhone = () => (isMobileTerminalViewport() ? { phone: true } : {});
  function sendResize(view, cols, rows) {
    if (keepsSize(view)) return;
    if (view.gone || exited(view.id)) return;
    if (view.lastSentSize && view.lastSentSize.cols === cols && view.lastSentSize.rows === rows) return;
    view.lastSentSize = { cols, rows };
    poly.post(`/api/terminals/${enc(view.id)}/resize`, { cols, rows, ...onPhone() }).catch(() => {
      if (view.lastSentSize?.cols === cols && view.lastSentSize?.rows === rows) view.lastSentSize = null;
    });
  }
  function flushPendingResizes() {
    for (const view of views.values()) {
      if (view.gone || !view.term || view.replaying || exited(view.id)) continue;
      const hadPending = Boolean(view.fitPending || view.pendingResize);
      if (view.fitPending) {
        view.fitPending = false;
        clearTimeout(view.fitTimer);
        view.fitTimer = null;
        fit(view);
      }
      if (!hadPending) continue;
      view.pendingResize = null;
      clearTimeout(view.resizeTimer);
      view.resizeTimer = null;
      sendResize(view, view.term.cols, view.term.rows);
    }
  }
  resizeWaiters.add(flushPendingResizes);
  poly.on('layout', () => releaseResizeHold());

  // Warn before pasting multi-line text when the program is not in bracketed paste mode, so each line cannot run
  // unintended commands without confirmation.
  async function pasteText(view, text) {
    if (!text || view.gone || !view.term || exited(view.id)) return;
    if (/[\r\n]/.test(text) && !view.term.modes?.bracketedPasteMode) {
      const parts = text.replace(/\r\n?/g, '\n').split('\n');
      const count = parts[parts.length - 1] === '' ? parts.length - 1 : parts.length;
      const title = count > 1 ? `Paste ${count} lines?` : 'Paste line with newline?';
      const ok = await poly.ui.confirm({
        title,
        body: 'This program is not in bracketed paste mode, so each line may run immediately as a command.',
        confirm: 'Paste',
      });
      if (!ok || view.gone || !view.term || exited(view.id)) { view.term?.focus(); return; }
    }
    view.term.paste(text);
    view.term.focus();
  }

  function showLinkTip(view, event, target, isFile = false) {
    if (view.gone || !event) return;
    const label = isFile ? target : (polyThreadId(target) ? String(target).trim() : safeUrl(target)?.href);
    if (!label) { hideLinkTip(view); return; }
    const tip = view.linkTip;
    tip.replaceChildren(
      make('span', 'wb-term-link-tip-target', label),
      make('span', 'wb-term-link-tip-hint', '⌘+Click to open'),
    );
    tip.hidden = false;
    const box = view.pane.getBoundingClientRect();
    const x = Math.max(8, event.clientX - box.left);
    const maxX = Math.max(8, box.width - tip.offsetWidth - 8);
    const above = event.clientY - box.top - tip.offsetHeight - 8;
    const below = Math.min(box.height - tip.offsetHeight - 8, event.clientY - box.top + 18);
    tip.style.setProperty('left', `${Math.min(x, maxX)}px`);
    tip.style.setProperty('top', `${Math.max(8, above >= 8 ? above : below)}px`);
  }
  function hideLinkTip(view) {
    if (view?.linkTip) view.linkTip.hidden = true;
  }

  function viewFor(id) {
    let view = views.get(id);
    if (view) return view;
    const cached = parked.get(id);
    if (cached && !cached.gone) {
      parked.delete(id);
      cached.parked = false;
      cached.justUnparked = true;
      cached.chatId = chatId;
      views.set(id, cached);
      cached.observer.observe(cached.host);
      showState(cached);
      retitle(id);
      return cached;
    }
    const pane = make('div', 'wb-term-pane');
    pane.dataset.terminalId = id;
    const host = make('div', 'wb-term-host');
    const ended = make('div', 'wb-term-ended');
    ended.hidden = true;
    const failed = make('div', 'wb-term-ended wb-term-failed');
    failed.hidden = true;
    const warning = make('div', 'wb-term-warning');
    warning.hidden = true;
    const linkTip = make('div', 'wb-term-link-tip');
    linkTip.hidden = true;
    pane.append(warning, host, failed, ended, linkTip);
    view = {
      id, chatId, pane, host, ended, failed, command: null, warning, linkTip, workspaces: '', dismissedWorkspace: null, programTitle: '', records: new Map(),
      term: null, fit: null, find: null, webgl: null, webglRetries: 0, webglRetryTimer: null, webglHealthyTimer: null,
      base: 0, syncing: false, replaying: false, buffer: [], queue: '', sending: false,
      resizeTimer: null, fitTimer: null, fitPending: false, pendingResize: null, lastSentSize: null, drawing: false, gone: false,
      parked: false, justUnparked: false, needsSync: false, resyncNeeded: false,
    };
    views.set(id, view);
    // A shell is drawn once its place has a size, since xterm.js measures its cells when it opens; a resize refits it.
    view.observer = new ResizeObserver(() => {
      if (view.parked || !host.clientWidth || !host.clientHeight) return;
      if (!view.term) { draw(view); return; }
      if (!view.webgl && lib && !view.webglRetryTimer && view.webglRetries < WEBGL_MAX_RETRIES) {
        attachWebgl(view, lib, true);
      }
      if (view.needsSync && !view.syncing) {
        view.needsSync = false;
        view.justUnparked = false;
        void sync(view);
        return;
      }
      if (view.justUnparked) {
        view.justUnparked = false;
        fit(view);
        view.term.refresh(0, view.term.rows - 1);
        return;
      }
      if (isResizeHeld()) view.fitPending = true;
      clearTimeout(view.fitTimer);
      view.fitTimer = setTimeout(() => fit(view), 60);
    });
    view.observer.observe(host);
    // Intercept multi-line paste in capture phase before xterm.js reads clipboardData.
    host.addEventListener('paste', event => {
      if (!view.term || exited(view.id)) return;
      const text = event.clipboardData?.getData('text/plain');
      if (!text || !/[\r\n]/.test(text) || view.term.modes?.bracketedPasteMode) return;
      event.preventDefault();
      event.stopPropagation();
      pasteText(view, text);
    }, true);
    host.addEventListener('mouseleave', () => hideLinkTip(view));
    // Finder drag-and-drop: insert POSIX shell-quoted file paths separated by spaces with a trailing space (no Enter).
    for (const type of ['dragenter', 'dragover']) {
      pane.addEventListener(type, event => {
        if (!isFileDrop(event)) return;
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = 'copy';
      });
    }
    pane.addEventListener('drop', async event => {
      if (!isFileDrop(event)) return;
      event.preventDefault();
      event.stopPropagation();
      if (!view.term || exited(view.id)) return;
      const files = [...(event.dataTransfer?.files || [])];
      const uriList = event.dataTransfer?.getData('text/uri-list') || '';
      let paths = [];
      try { paths = (await poly.app.droppedPaths()) || []; } catch { paths = []; }
      if (!paths.length && uriList) {
        paths = uriList.split(/\r?\n/)
          .map(line => line.trim())
          .filter(line => line && !line.startsWith('#') && /^file:\/\//i.test(line))
          .map(line => { try { return decodeURIComponent(new URL(line).pathname); } catch { return ''; } })
          .filter(Boolean);
      }
      if (!paths.length && files.length) {
        paths = files.map(file => (typeof file.path === 'string' && file.path ? file.path : file.name)).filter(Boolean);
      }
      if (!paths.length || view.gone || !view.term || exited(view.id)) return;
      input(view, `${paths.map(shellQuote).join(' ')} `);
      seen(view);
      view.term.focus();
    });
    // Shell context menu; the find bar input keeps the native text context menu.
    pane.addEventListener('contextmenu', event => { if (!event.target.closest?.('.wb-term-find')) contextMenu(view, event); });
    return view;
  }
  // Not while the kept output is drawn again at its own sizes (`sync`), which fits it at its end.
  // On mobile viewports (and iOS shell), skip `view.fit.fit()` as well as `/resize` so Mac PTY dimensions are preserved.
  function fit(view) {
    if (!view.term || view.replaying || !view.host.clientWidth || !view.host.clientHeight) return;
    if (keepsSize(view)) return;
    try { view.fit.fit(); } catch { /* not laid out yet: the next resize fits it */ }
  }
  // Pending focus target once a shell finishes mounting: at most one at a time, cleared if focus moves elsewhere first
  // so a shell skipped before mounting does not steal focus later.
  let wanted = null;
  document.addEventListener('focusin', () => { wanted = null; });
  const focusView = view => { if (view.term) view.term.focus(); else wanted = view; };
  // Keys intercepted by the page while a shell has focus: ⌘ shortcuts, ⌃Tab / ⌃⇧Tab, ⌃` / ⌃⇧`, and any custom shortcut
  // bound in Settings. Every other key (including Esc) passes through to the shell.
  const forPage = event => event.metaKey || (event.ctrlKey && (event.key === 'Tab' || event.code === 'Backquote')) || Boolean(poly.commands.ownersKey?.(event));
  // Standard Mac terminal editing keys while focused: ⌘A selects all, ⌘←/→/⌫ send ^A/^E/^U, and ⌥←/→/⌫ send ESC b/ESC f/^W.
  // User-rebound shortcuts and all other ⌘ chords (⌘C, ⌘V, ⌘F, ⌘K, ⌘W, ⌘T, etc.) stay with the page.
  function terminalKey(view, term, event) {
    if (poly.commands.ownersKey?.(event)) return false;
    if (!event.isComposing) {
      if (event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
        const key = event.key;
        if (event.code === 'KeyA' || key === 'a' || key === 'A') {
          if (event.type === 'keydown') { event.preventDefault(); event.stopPropagation(); term.selectAll(); }
          return false;
        }
        const seq = key === 'ArrowLeft' ? '\x01' : key === 'ArrowRight' ? '\x05' : key === 'Backspace' ? '\x15' : null;
        if (seq) {
          if (event.type === 'keydown') { event.preventDefault(); event.stopPropagation(); input(view, seq); seen(view); }
          return false;
        }
      }
      if (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
        const key = event.key;
        const seq = key === 'ArrowLeft' ? '\x1bb' : key === 'ArrowRight' ? '\x1bf' : key === 'Backspace' ? '\x17' : null;
        if (seq) {
          if (event.type === 'keydown') { event.preventDefault(); event.stopPropagation(); input(view, seq); seen(view); }
          return false;
        }
      }
    }
    return !forPage(event);
  }
  async function draw(view) {
    if (view.drawing || view.term) return;
    view.drawing = true;
    let xterm;
    try { xterm = await loadXterm(); } catch (error) {
      view.drawing = false;
      showEnded(view, `The terminal could not load: ${error.message}`);
      return;
    }
    if (view.gone) return;
    lib = xterm;
    const term = new xterm.Terminal({
      fontFamily: font(), fontSize: sizeOf(view), lineHeight: prefs.lineHeight, cursorStyle: prefs.cursorStyle, cursorBlink: prefs.cursorBlink, scrollback: prefs.scrollback,
      macOptionIsMeta: prefs.meta, macOptionClickForcesSelection: true, theme: theme(), minimumContrastRatio: minimumContrast(),
      // Search match highlights and Unicode 11 cell widths require xterm.js 6's proposed API.
      allowProposedApi: true,
      linkHandler: {
        activate: (event, uri) => openLink(event, uri),
        hover: (event, uri) => showLinkTip(view, event, uri),
        leave: () => hideLinkTip(view),
        allowNonHttpProtocols: false,
      },
    });
    view.fit = new xterm.FitAddon();
    term.loadAddon(view.fit);
    term.loadAddon(new xterm.Unicode11Addon());
    term.unicode.activeVersion = '11';
    term.loadAddon(new xterm.WebLinksAddon((event, uri) => openLink(event, uri), {
      hover: (event, uri) => showLinkTip(view, event, uri),
      leave: () => hideLinkTip(view),
    }));
    // Poly thread links (`poly://threads/<id>`) and verified file paths open on ⌘-click.
    term.registerLinkProvider(threadLinks(view, term));
    term.registerLinkProvider(fileLinks(view, term));
    term.attachCustomKeyEventHandler(event => terminalKey(view, term, event));
    term.parser.registerOscHandler(52, data => osc52(view, data));
    // Track failed commands via shell integration marks (`commandMarks`).
    term.parser.registerOscHandler(133, data => commandMarks(view, data));
    // The tab's title and state from the program itself: its title (OSC 0 and 2) and OSC 7501 (`programTitle`,
    // `programStatus`), and a key the person types marks a finished record seen.
    term.onTitleChange(title => programTitle(view, title));
    term.parser.registerOscHandler(7501, data => programStatus(view, data));
    term.onKey(() => seen(view));
    term.open(view.host);
    // Whether xterm holds the keys, as its field's focus and blur told it (`letGoOfKeys`).
    term.textarea?.addEventListener('focus', () => { view.hasKeys = true; });
    term.textarea?.addEventListener('blur', () => { view.hasKeys = false; });
    view.term = term;
    view.drawing = false;
    // WebGL renders onto a canvas; the default DOM renderer writes inline styles for 24-bit colours, which CSP blocks.
    // On context loss, retry WebGL up to 3 times before falling back to the DOM renderer.
    attachWebgl(view, xterm);
    term.onData(data => input(view, data));
    term.onResize(({ cols, rows }) => {
      view.pane.dataset.cols = String(cols);
      view.pane.dataset.rows = String(rows);
      // Ignore synthetic resize events during buffered output replay or while parked so we do not resize the live PTY.
      if (view.parked || view.replaying || exited(view.id)) return;
      clearTimeout(view.resizeTimer);
      view.resizeTimer = null;
      if (isResizeHeld()) {
        view.pendingResize = { cols, rows };
        return;
      }
      view.pendingResize = null;
      view.resizeTimer = setTimeout(() => {
        view.resizeTimer = null;
        sendResize(view, cols, rows);
      }, 80);
    });
    // Copy on select: copy user selections to the clipboard on mouse release. Skip while the find bar is open because
    // search highlights also move xterm's selection.
    term.onSelectionChange(() => {
      if (view.parked || !prefs.copy || !term.hasSelection() || (view.find && !view.find.bar.hidden)) return;
      navigator.clipboard.writeText(term.getSelection()).catch(page.fail);
    });
    fit(view);
    await sync(view);
    if (wanted === view) { wanted = null; term.focus(); }
  }
  // Replay buffered output from the engine: each chunk at the terminal dimensions it was written at, waiting for each
  // write to finish before changing size, then fitting to the live size. Live output arriving during replay queues
  // behind it. A `terminal` event's `seq` is its start character offset and a snapshot's `seq` is its end offset
  // (`src/terminal.ts`), so any overlap already in the snapshot is skipped.
  const after = (view, event) => {
    const data = String(event.data ?? '');
    const skip = view.base - event.seq;
    if (skip >= data.length) return;
    view.base = Math.max(view.base, event.seq + data.length);
    view.term.write(skip > 0 ? data.slice(skip) : data);
  };
  async function sync(view) {
    view.syncing = true;
    view.needsSync = false;
    view.resyncNeeded = false;
    view.buffer = [];
    try {
      const shot = await poly.get(`/api/terminals/${enc(view.id)}`);
      if (view.gone || !view.term) return;
      const { term } = view;
      term.reset();
      // The replay sets the program's title and state again from what the engine kept.
      view.programTitle = '';
      view.records.clear();
      view.replaying = true;
      let at = 0;
      for (const { cols, rows, length } of shot.sizes) {
        if (term.cols !== cols || term.rows !== rows) term.resize(cols, rows);
        const data = shot.data.slice(at, at + length);
        at += length;
        await new Promise(resolve => term.write(data, resolve));
        if (view.gone) return;
      }
      view.replaying = false;
      // Initialize tab status from engine's authoritative `programStatus` so hidden-tab status shows immediately
      // even if the OSC 7501 sequence scrolled past the 256 KB ring buffer (or was already cleared).
      if (!shot.programStatus) view.records.clear();
      else if (view.records.size === 0) view.records.set('', { ...shot.programStatus, msg: shot.programStatus.detail });
      const lastSize = shot.sizes.at(-1);
      if (!lastSize && shot.info?.cols && shot.info?.rows && (term.cols !== shot.info.cols || term.rows !== shot.info.rows)) {
        view.replaying = true;
        term.resize(shot.info.cols, shot.info.rows);
        view.replaying = false;
      }
      view.lastSentSize = lastSize ? { cols: lastSize.cols, rows: lastSize.rows } : null;
      if (shot.info && !view.parked) infos.set(view.id, shot.info);
      if (!view.parked) fit(view);
      view.pane.dataset.cols = String(term.cols);
      view.pane.dataset.rows = String(term.rows);
      page.emit('terminal-size', { id: view.id, cols: term.cols, rows: term.rows });
      view.base = shot.seq;
      for (const event of view.buffer) after(view, event);
      if (!view.parked) {
        showState(view);
        retitle(view.id);
      }
    } catch (error) {
      if (!view.gone && !view.parked) showEnded(view, error.message);
    } finally {
      view.replaying = false;
      view.syncing = false;
      view.buffer = [];
      if (view.resyncNeeded && !view.gone && !view.parked && view.term) {
        view.resyncNeeded = false;
        void sync(view);
      }
    }
  }
  poly.on('terminal', event => {
    const view = views.get(event?.id) || parked.get(event?.id);
    if (!view || !view.term || view.needsSync) return;
    if (view.syncing) view.buffer.push(event);
    else if (typeof event.data === 'string') after(view, event);
  });
  poly.on('terminal-resized', event => {
    const { id, cols, rows } = event || {};
    const info = infos.get(id);
    if (info) Object.assign(info, { cols, rows, phone: false });
    const view = views.get(id) || parked.get(id);
    if (!view?.term || !keepsSize(view)) return;
    if (view.syncing) { view.resyncNeeded = true; return; }
    view.replaying = true;
    view.term.resize(cols, rows);
    view.replaying = false;
  });
  poly.on('terminal-reset', event => {
    const id = event?.id;
    if (!id) return;
    const active = views.get(id);
    if (active) {
      if (!active.term) return;
      if (active.syncing) {
        active.resyncNeeded = true;
        active.buffer = [];
      } else {
        void sync(active);
      }
      return;
    }
    const cached = parked.get(id);
    if (cached) cached.needsSync = true;
  });
  // Serialize outgoing keystrokes in order, batching input typed while a request is in flight. Ignore input generated
  // during replay (`sync`), such as xterm's replies to historical terminal query sequences.
  // A phone has no Ctrl: its key row (`mobile-pages.js`) holds it for the next key, typed there or on the keyboard.
  let ctrl = false;
  let ctrlDrawn = () => {};
  const holdCtrl = held => { ctrl = held; ctrlDrawn(held); };
  const controlOf = letter => { const code = letter.toUpperCase().charCodeAt(0); return letter === ' ' ? '\0' : letter === '?' ? '\x7f' : code > 63 && code < 96 ? String.fromCharCode(code & 31) : letter; };
  const keys = {
    // `key`: a character, or an arrow by its letter in xterm's own sequences (A up, B down, C right, D left).
    press(id, key, arrow = false) {
      const view = views.get(id);
      if (!view?.term) return;
      const words = !arrow ? key : ctrl ? `\x1b[1;5${key}` : `\x1b${view.term.modes.applicationCursorKeysMode ? 'O' : '['}${key}`;
      view.term.input(words);
      if (ctrl) holdCtrl(false);
    },
    ctrl: (held = !ctrl) => holdCtrl(held),
    onCtrl(drawn) { ctrlDrawn = drawn; },
    paste(id) { const view = views.get(id); navigator.clipboard.readText().then(text => pasteText(view, text), page.fail); },
    // The keyboard up, or down.
    keyboard(id) { const view = views.get(id); if (view?.pane.contains(document.activeElement)) document.activeElement.blur(); else view?.term?.focus(); },
    // Its rows under a finger that moved `by` px at `at`: the history, or, in a program that takes the whole screen or the
    // mouse, one turn of xterm's wheel a row.
    roll(id, by, at) {
      const view = views.get(id);
      const screen = view?.term?.element?.querySelector('.xterm-screen');
      const row = screen && screen.offsetHeight / view.term.rows;
      if (!row) return;
      const moved = (view.rolled || 0) + by;
      const rows = Math.trunc(moved / row);
      view.rolled = moved - rows * row;
      if (view.term.buffer.active.type === 'normal' && view.term.modes.mouseTrackingMode === 'none') view.term.scrollLines(rows);
      else for (let left = Math.abs(rows); left > 0; left -= 1) screen.dispatchEvent(new WheelEvent('wheel', { deltaMode: 1, deltaY: Math.sign(rows), bubbles: true, cancelable: true, clientX: at.x, clientY: at.y }));
    },
  };
  function input(view, data) {
    if (view.parked || exited(view.id) || view.replaying) return;
    if (ctrl && data.length === 1) { data = controlOf(data); holdCtrl(false); }
    view.queue += data;
    send(view);
  }
  async function send(view) {
    if (view.sending || !view.queue) return;
    view.sending = true;
    const data = view.queue;
    view.queue = '';
    try { await poly.post(`/api/terminals/${enc(view.id)}/write`, { data }); }
    catch (error) { page.fail(error); }
    finally {
      view.sending = false;
      if (view.queue) send(view);
    }
  }
  const exited = id => { const info = infos.get(id); return Boolean(info) && info.exited !== null && info.exited !== undefined; };
  // An exited shell keeps its output visible with an exit-status bar and Restart button.
  function showState(view) {
    const info = infos.get(view.id);
    const chat = poly.state.chat;
    const roots = [chat?.cwd, ...(poly.state.project?.folders || []).filter(folder => folder.available !== false && !(chat?.worktree && folder.primary)).map(folder => folder.path)].filter(Boolean).map(root => root.replace(/\/+$/, ''));
    const key = roots.join('\n');
    const outside = info && roots.length && !roots.some(root => info.cwd === root || info.cwd.startsWith(`${root}/`));
    view.warning.hidden = !outside || view.dismissedWorkspace === key;
    // Its bars are drawn again at each chat event: what reads the same stays in the page, and with it a press under way
    // (`keepSame`). Dismiss dismisses the workspaces of when it is pressed.
    view.workspaces = key;
    if (!view.warning.hidden) {
      view.warning.title = `Terminal opened in ${info.cwd}`;
      keepSame(view.warning, [make('span', '', "This terminal is outside this chat's workspaces"),
        kit.button('Open new terminal', 'btn', () => create()),
        kit.button('Dismiss', 'btn', () => { view.dismissedWorkspace = view.workspaces; view.warning.hidden = true; })]);
    }
    if (!exited(view.id)) { view.ended.hidden = true; view.ended.replaceChildren(); return; }
    dropLive(view, false);
    // "Ask the agent" for a shell that exited with a non-zero status.
    showEnded(view, `Exited with code ${info.exited}`, true, info.exited !== 0
      ? kit.button('Ask the agent', 'btn', () => askAgent(`${titleOf(view.id)} exited with code ${infos.get(view.id)?.exited}`, lastLines(view))) : null);
  }
  function showEnded(view, words, restart = false, ask = null) {
    keepSame(view.ended, [make('span', 'wb-term-ended-words', words), ask, restart ? kit.button('Restart', 'btn', () => restartShell(view)) : null].filter(Boolean));
    view.ended.hidden = false;
  }

  // ---- Failed command detection ("Ask the agent") ---------------------------------------------------------------------
  // When shell integration emits OSC 133 semantic prompt marks (`A` prompt, `B` input, `C` output, `D;code` end), a
  // non-zero exit code displays a bar offering "Ask the agent", which inserts the command output into the composer
  // unsent (nothing reaches an agent until the user sends it). Shells without OSC 133 marks do not show per-command
  // bars; shells that exit with an error offer the same action in their exited bar.
  function commandMarks(view, data) {
    const [kind, code] = String(data).split(';');
    // A command's end gives the tab its own name back; a new prompt drops the records of a program that no longer runs.
    if (kind === 'D' && view.programTitle) { view.programTitle = ''; retitle(view.id); }
    if (kind === 'A') dropLive(view, true);
    const buffer = view.term?.buffer.active;
    if (!buffer || view.replaying) return true;
    const row = buffer.baseY + buffer.cursorY;
    if (kind === 'B' || kind === 'A') view.command = { from: row, output: null };
    else if (kind === 'C') { view.command ||= { from: row, output: null }; view.command.output = row; }
    else if (kind === 'D') {
      const command = view.command;
      view.command = null;
      const status = Number(code);
      if (!command || command.output === null || !Number.isFinite(status) || status === 0) { hideFailed(view); return true; }
      const lines = readRows(view, command.from, row);
      const words = `The last command failed with exit code ${status}`;
      view.failed.replaceChildren(make('span', 'wb-term-ended-words', words),
        kit.button('Ask the agent', 'btn', () => { hideFailed(view); askAgent(`A command failed with exit code ${status}`, lines); }),
        iconButton('close', 'Dismiss', () => hideFailed(view)));
      view.failed.hidden = false;
      fit(view);
    }
    return true;
  }
  function hideFailed(view) {
    if (view.failed.hidden) return;
    view.failed.hidden = true;
    view.failed.replaceChildren();
    fit(view);
  }
  // The text of the buffer's rows `from` to `to`, a wrapped row joined to the one before it.
  function readRows(view, from, to) {
    const buffer = view.term.buffer.active;
    const out = [];
    for (let y = Math.max(0, from); y <= Math.min(to, buffer.length - 1); y++) {
      const line = buffer.getLine(y);
      if (!line) continue;
      const text = line.translateToString(true);
      if (line.isWrapped && out.length) out[out.length - 1] += text; else out.push(text);
    }
    return out.join('\n');
  }
  // The shell's last 200 rows, for one that ended.
  const lastLines = view => (view.term ? readRows(view, view.term.buffer.active.length - 200, view.term.buffer.active.length - 1) : '');
  function askAgent(heading, output) {
    if (!poly.composer?.insert) { poly.ui.toast('Open the chat to ask its agent'); return; }
    poly.composer.insert(`${heading}:\n${fenced(output, 200)}`);
    poly.composer.focus?.();
  }

  // ---- File path links in output --------------------------------------------------------------------------------------
  // Detects local paths with a separator (`src/app.ts`, `./x`, `../x`, `/abs/x`, `~/x`) and optional `:line` /
  // `:line:col`, excluding URLs and trailing prose punctuation. Clicking opens the file in Poly at that line, resolved
  // against the shell's working folder.
  const LOCAL_PATH = /(?:~\/|\/|\.{1,2}\/|[\p{L}\p{N}\p{M}._-]+\/)[\p{L}\p{N}\p{M}._~\-/%+@()[\]]*(?::\d+)?(?::\d+)?/gu;
  function pathLinks(text) {
    const found = [];
    if (!text.includes('/')) return found;
    for (const match of text.matchAll(LOCAL_PATH)) {
      let value = match[0];
      const start = match.index;
      // Not the `//host/path` of a web address, nor a scheme's.
      if (/[A-Za-z][A-Za-z0-9+.-]*:\/?\/?$/.test(text.slice(Math.max(0, start - 12), start)) || value.startsWith('//')) continue;
      // Trailing punctuation of prose, and an unmatched closing bracket, are not the path's.
      const count = (text, mark) => text.split(mark).length - 1;
      for (;;) {
        const last = value.at(-1);
        if (/[.,;:!?'"]/.test(last)) value = value.slice(0, -1);
        else if (last === ')' && count(value, ')') > count(value, '(')) value = value.slice(0, -1);
        else if (last === ']' && count(value, ']') > count(value, '[')) value = value.slice(0, -1);
        else break;
      }
      const place = /^(.*?)(?::(\d+))?(?::(\d+))?$/.exec(value);
      let path = place[1];
      let line = place[2] ? Number(place[2]) : null;
      let end = start + value.length;
      const htmlCut = /^(.*?\.html?)(?:\/.*)$/i.exec(path);
      if (htmlCut) {
        const base = htmlCut[1].slice(htmlCut[1].lastIndexOf('/') + 1);
        if (base && !base.startsWith('.')) {
          path = htmlCut[1];
          line = null;
          end = start + path.length;
        }
      }
      if (!path || !path.includes('/') || path.endsWith('/') || /^\.{1,2}$/.test(path) || path === '~') continue;
      found.push({ start, end, path, line });
    }
    return found;
  }
  // Cached file-existence verification for terminal path links: LRU up to 256 entries with short TTL and at most 4
  // concurrent `/api/files/exists` checks so prose tokens like "and/or" never become clickable links.
  const EXISTS_LIMIT = 256;
  const EXISTS_TTL_MS = 15_000;
  const EXISTS_CONCURRENT = 4;
  const existsCache = new Map();
  const existsInFlight = new Map();
  const existsQueue = [];
  let existsActive = 0;
  function drainExistsQueue() {
    while (existsActive < EXISTS_CONCURRENT && existsQueue.length) {
      const next = existsQueue.shift();
      next();
    }
  }
  function checkFileExists(filePath, cwd) {
    const key = `${chatId || ''}\0${cwd}\0${filePath}`;
    const now = Date.now();
    const cached = existsCache.get(key);
    if (cached && now - cached.at < EXISTS_TTL_MS) {
      existsCache.delete(key);
      existsCache.set(key, cached);
      return Promise.resolve(cached.exists);
    }
    if (cached) existsCache.delete(key);
    if (existsInFlight.has(key)) return existsInFlight.get(key);
    const url = kit.api('/api/files/exists', { path: filePath, ...(cwd ? { cwd } : {}) });
    const pending = new Promise(resolve => {
      const run = () => {
        existsActive += 1;
        poly.get(url)
          .then(result => Boolean(result?.exists), () => false)
          .then(exists => {
            existsCache.delete(key);
            existsCache.set(key, { exists, at: Date.now() });
            if (existsCache.size > EXISTS_LIMIT) existsCache.delete(existsCache.keys().next().value);
            resolve(exists);
          })
          .finally(() => {
            existsInFlight.delete(key);
            existsActive -= 1;
            drainExistsQueue();
          });
      };
      existsQueue.push(run);
      drainExistsQueue();
    });
    existsInFlight.set(key, pending);
    return pending;
  }
  const THREAD_LINK = /poly:\/\/threads\/[A-Za-z0-9._%-]+(?:[/?#][^\s<>"'`[\]{}]*)?/gi;
  function polyThreadId(uri) {
    const match = /^poly:\/\/threads\/([^/?#\s]+)(?:[/?#].*)?$/i.exec(String(uri || '').trim());
    if (!match) return null;
    let id = '';
    try { id = decodeURIComponent(match[1]); } catch { return null; }
    return id && id.toLowerCase() !== 'new' && !id.includes('/') ? id : null;
  }
  function threadLinks(view, term) {
    return {
      provideLinks(y, callback) {
        const line = term.buffer.active.getLine(y - 1);
        const text = line ? line.translateToString(true) : '';
        if (!text.toLowerCase().includes('poly://threads/')) { callback(undefined); return; }
        const links = [];
        for (const match of text.matchAll(THREAD_LINK)) {
          let value = match[0];
          while (value.length && /[.,;:!?'"\]}>)]/.test(value.at(-1))) value = value.slice(0, -1);
          const id = polyThreadId(value);
          if (!id) continue;
          const start = match.index;
          links.push({
            range: { start: { x: start + 1, y }, end: { x: start + value.length, y } },
            text: value,
            decorations: { underline: true, pointerCursor: true },
            hover: event => showLinkTip(view, event, value, true),
            leave: () => hideLinkTip(view),
            activate(event) {
              if (!event?.metaKey || (event.button !== undefined && event.button !== 0)) return;
              poly.openThread(id).catch(page.fail);
            },
          });
        }
        callback(links.length ? links : undefined);
      },
    };
  }
  function fileLinks(view, term) {
    return {
      provideLinks(y, callback) {
        const line = term.buffer.active.getLine(y - 1);
        const text = line ? line.translateToString(true) : '';
        const candidates = pathLinks(text);
        if (!candidates.length) { callback(undefined); return; }
        const info = infos.get(view.id);
        const cwd = String(info?.lastCwd || info?.cwd || '').replace(/\/+$/, '');
        Promise.all(candidates.map(link => checkFileExists(link.path, cwd).then(ok => (ok ? link : null)))).then(results => {
          if (view.gone) { callback(undefined); return; }
          const links = results.filter(Boolean).map(link => {
            const whole = /^~?\//.test(link.path) ? link.path : (cwd ? `${cwd}/${link.path}` : link.path);
            const label = link.line ? `${link.path}:${link.line}` : link.path;
            return {
              range: { start: { x: link.start + 1, y }, end: { x: link.end, y } },
              text: text.slice(link.start, link.end),
              decorations: { underline: true, pointerCursor: true },
              hover: event => showLinkTip(view, event, label, true),
              leave: () => hideLinkTip(view),
              activate(event) {
                if (!event?.metaKey || (event.button !== undefined && event.button !== 0)) return;
                poly.workbench?.openFile(whole, link.line ? { line: link.line } : {});
              },
            };
          });
          callback(links.length ? links : undefined);
        });
      },
    };
  }
  async function restartShell(view) {
    try {
      const info = await poly.post(`/api/terminals/${enc(view.id)}/restart`, {});
      infos.set(view.id, info);
      view.lastSentSize = null;
      hideFailed(view);
      showState(view);
      if (view.term) {
        await sync(view);
        fit(view);
        view.term.focus();
      }
    } catch (error) { page.fail(error); }
  }
  // Before a view's WebGL renderer goes (parked, closed): xterm, if it still thinks it has the keys, is told it has lost
  // them. It hears of that only by its field's blur, which WebKit never sends for a field taken out of the page (as the
  // view's is when its chat is left), and the closing view's renderer goes before its field; and xterm's WebGL renderer,
  // disposed while its cursor blinks, leaves the blink's timer running for good (its `_cursorBlinkStateManager` is not
  // disposed with it): a timer firing 100 times a minute, asking a frame each time.
  function letGoOfKeys(view) {
    const field = view.term?.textarea;
    if (!field || !view.hasKeys) return;
    if (document.activeElement === field) field.blur();
    else field.dispatchEvent(new FocusEvent('blur'));
  }
  function disposeView(view) {
    if (!view) return;
    if (wanted === view) wanted = null;
    view.gone = true;
    view.parked = false;
    view.observer.disconnect();
    clearTimeout(view.resizeTimer);
    clearTimeout(view.fitTimer);
    clearTimeout(view.webglRetryTimer);
    clearTimeout(view.webglHealthyTimer);
    letGoOfKeys(view);
    if (view.webgl) {
      const webgl = view.webgl;
      view.webgl = null;
      try { webgl.dispose(); } catch { /* already disposed */ }
    }
    hideLinkTip(view);
    view.term?.dispose();
    view.pane.remove();
  }
  function parkView(id) {
    const view = views.get(id);
    if (!view) return;
    // Only park live, already-drawn, settled views; exited or mid-sync views dispose cleanly instead.
    if (!view.term || view.gone || view.syncing || exited(id)) {
      dropView(id);
      return;
    }
    views.delete(id);
    if (wanted === view) wanted = null;
    view.parked = true;
    view.justUnparked = false;
    view.observer.disconnect();
    clearTimeout(view.resizeTimer);
    view.resizeTimer = null;
    clearTimeout(view.fitTimer);
    view.fitTimer = null;
    clearTimeout(view.webglRetryTimer);
    view.webglRetryTimer = null;
    clearTimeout(view.webglHealthyTimer);
    view.webglHealthyTimer = null;
    hideLinkTip(view);
    letGoOfKeys(view);
    // Detach DOM before disposing WebGL so the fallback DOM renderer never flashes on screen.
    view.pane.remove();
    if (view.webgl) {
      const webgl = view.webgl;
      view.webgl = null;
      try { webgl.dispose(); } catch { /* already disposed */ }
    }
    view.webglRetries = 0;
    parked.delete(id);
    parked.set(id, view);
    while (parked.size > PARK_LIMIT) {
      const oldestId = parked.keys().next().value;
      const oldest = parked.get(oldestId);
      parked.delete(oldestId);
      disposeView(oldest);
    }
  }
  function dropView(id) {
    const active = views.get(id);
    if (active) {
      views.delete(id);
      disposeView(active);
    }
    const cached = parked.get(id);
    if (cached) {
      parked.delete(id);
      disposeView(cached);
    }
  }
  function pruneParkedForChat(targetChat) {
    const ids = [...parked.entries()].filter(([, view]) => view.chatId === targetChat).map(([id]) => id);
    if (!ids.length) return;
    poly.get(`/api/chats/${enc(targetChat)}/terminals`).then(
      shells => {
        const live = new Set((Array.isArray(shells) ? shells : []).filter(info => info.exited === null || info.exited === undefined).map(info => info.id));
        for (const id of ids) {
          if (parked.has(id) && !live.has(id)) dropView(id);
        }
      },
      () => {
        for (const id of ids) {
          if (parked.has(id)) dropView(id);
        }
      },
    );
  }
  function pruneParkedOnIndex() {
    if (!parked.size) return;
    const projects = poly.state.projects || [];
    if (!projects.length) return;
    const activeChats = new Set();
    for (const project of projects) {
      for (const chat of project.chats || []) {
        if (!chat.archived) activeChats.add(chat.id);
      }
    }
    for (const [id, view] of [...parked]) {
      if (view.chatId && !activeChats.has(view.chatId)) dropView(id);
    }
  }

  // Only http/https URLs without embedded credentials are opened, and only on ⌘-click so plain clicks focus/select.
  function safeUrl(uri) {
    let url = null;
    try { url = new URL(uri); } catch { return null; }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    return url;
  }
  function openLink(event, uri) {
    if (!event?.metaKey || (event.button !== undefined && event.button !== 0)) return;
    const threadId = polyThreadId(uri);
    if (threadId) {
      poly.openThread(threadId).catch(page.fail);
      return;
    }
    const url = safeUrl(uri);
    if (!url) return;
    poly.open('browser', { url: url.href }).catch(page.fail);
  }

  // The shell's menu, as VS Code's and Orca's terminals have theirs: Add to message, Copy, Paste, Select All, Find;
  // the tab's own Split right and Split down (core.js `splitTab`, a new shell in a new pane beside); Clear, xterm's own
  // (the scrollback and the screen but the prompt's line, VS Code's Clear). Add to message and Copy are there off
  // without a selection. Paste, Select All and Clear leave the keys in the terminal (`focus`), so that Return runs what
  // was pasted there and ⌘C copies what was selected, even where the message box had them before the right-click.
  function contextMenu(view, event) {
    event.preventDefault();
    if (!view.term) return;
    const selected = view.term.hasSelection() ? view.term.getSelection() : '';
    const tab = tabs.find(item => item.shell === view.id);
    const here = () => view.term?.focus();
    const split = side => ({ label: side === 'down' ? 'Split down' : 'Split right', key: poly.commands.keyLabel(side === 'down' ? 'tab.split-down' : 'tab.split-right'),
      disabled: !tab, run: () => poly.tabs.split(tab.id, side) });
    poly.ui.menu(event, [
      { label: 'Add to message', key: poly.commands.keyLabel('terminal.add-to-message'), disabled: !selected.trim(), run: () => addToMessage(selected) },
      { label: 'Copy', key: '⌘C', disabled: !selected, run: () => navigator.clipboard.writeText(selected).catch(page.fail) },
      { label: 'Paste', key: '⌘V', focus: here, run: () => navigator.clipboard.readText().then(text => { if (text) return pasteText(view, text); here(); }, page.fail) },
      { label: 'Select All', key: '⌘A', focus: here, run: () => view.term.selectAll() },
      { label: 'Find', key: '⌘F', run: () => findCode().then(found => found.openFind(view)).catch(page.fail) },
      ...(page.phone ? [] : ['-', split('right'), split('down')]),
      '-', { label: 'Clear', focus: here, run: () => view.term.clear() },
    ]);
  }
  // Nothing reaches an agent until the user sends the message.
  const addToMessage = text => poly.composer?.insert(fenced(text));
  // ⇧⌘L adds the active terminal's selection to the composer; returns false elsewhere. Titled so it appears in
  // Keyboard shortcuts and can be rebound; the context menu reflects the active shortcut.
  poly.commands.register('terminal.add-to-message', { title: 'Add to Message', key: '⇧⌘L', run: () => {
    const view = focused();
    const selected = view?.term?.hasSelection() ? view.term.getSelection() : '';
    if (!selected.trim()) return false;
    addToMessage(selected);
    return true;
  } });

  // ---- Find in a terminal ---------------------------------------------------------------------------------------------
  // ⌘F with a shell focused opens a bar at the shell's top right; its implementation (`final-files/terminal-find.js`)
  // loads lazily on first ⌘F. `search` is populated once loaded so ⌘G and theme updates apply only when open.
  let finds = null;
  let search = null;
  const findCode = () => (finds ||= import('./final-files/terminal-find.js').then(module => {
    const found = module.finding({ make, kit, poly, lib, marks });
    search = found.search;
    return found;
  }).catch(error => { finds = null; throw error; }));
  // The shell that has the focus, its find bar's field among it.
  function focused() {
    const active = document.activeElement;
    if (!active) return null;
    for (const view of views.values()) if (view.term && view.pane.contains(active)) return view;
    return null;
  }
  // Untitled so shortcut lists omit them; each returns false when no terminal is focused so the chat's Find handles the
  // key. Edit › Find dispatches here first and falls back to the chat.
  const findHere = () => { const view = focused(); if (!view) return false; findCode().then(found => found.openFind(view)).catch(page.fail); return true; };
  const step = direction => { const open = focused()?.find; if (!open || open.bar.hidden) return false; search(open, direction); return true; };
  poly.commands.register('terminal.find', { key: '⌘F', run: findHere });
  poly.commands.register('terminal.find-next', { key: '⌘G', run: () => step(1) });
  poly.commands.register('terminal.find-prev', { key: '⇧⌘G', run: () => step(-1) });

  // ---- Tabs ------------------------------------------------------------------------------------------------------------
  // One shell per tab (`terminal:{shell id}`).
  const tabOf = id => tabs.find(tab => tab.shell === id);
  const titleOf = id => infos.get(id)?.title || 'Terminal';

  // ---- Program-reported tab titles and status -------------------------------------------------------------------------
  // (A) Program title (OSC 0 and 2 via xterm.js `onTitleChange`): user-renamed tab titles (`name`) take precedence, then
  // this title, then the engine's "Terminal N". Sanitized to strip control/bidi chars and isolated animated spinner
  // frames so titles do not churn on every frame; bare folder paths (typical shell prompts) are dropped. Empty titles or
  // command completion (OSC 133;D) revert to "Terminal N".
  const SPINNER_FRAME = /^[\u280B\u2819\u2839\u2838\u283C\u2834\u2826\u2827\u2807\u280F\u2731-\u273D\u25D0-\u25D3\u25F4-\u25F7]$/u;
  const SPINNER_RANGE = /^[\u2800-\u28FF\u2731-\u273D\u25D0-\u25D3\u25F4-\u25F7]$/u;
  const HIDDEN = /[\p{Cc}\u061C\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/gu;
  function cleanTitle(raw, cwd) {
    let text = String(raw ?? '').replace(/[\t\n\r]+/g, ' ').replace(HIDDEN, '').trim();
    const chars = [...text];
    const space = c => c === undefined || /\s/u.test(c);
    const run = chars.some((c, i) => i > 0 && SPINNER_RANGE.test(c) && SPINNER_RANGE.test(chars[i - 1]));
    if (!run) {
      const kept = chars.filter((c, i) => !(SPINNER_FRAME.test(c) && space(chars[i - 1]) && space(chars[i + 1])));
      if (kept.length !== chars.length) text = kept.join('').split(/\s+/u).filter(Boolean).join(' ');
    }
    if (!text) return '';
    const folder = String(cwd || '').replace(/\/+$/, '');
    const bare = text.replace(/^[\w.-]+@[\w.-]+:\s*/u, '');
    if (bare === folder || bare === folder.split('/').pop() || (/^[~/]\S*$/u.test(bare) && !/\s/u.test(bare))) return '';
    return text;
  }
  function programTitle(view, raw) {
    const title = cleanTitle(raw, infos.get(view.id)?.cwd);
    if (title === view.programTitle) return;
    view.programTitle = title;
    if (!view.replaying) retitle(view.id);
  }

  // (C) The program's state by OSC 7501 (superlogical.com/rex/docs/build/program-status, revision 0.4, followed as it
  // stands): `?` answered with the states and kinds taken; each report replaces its record (`id`, the root where absent),
  // checked whole before any record is touched; `clear` removes a record and those beneath it, every record with no `id`.
  // `working` and `blocked` go at a new prompt (OSC 133;A, with `idle`) and when the shell ends; `done` and `error` stay
  // until the person types a key in the terminal. The tab: working its spinner, blocked the dot with what it waits for
  // in words, done the unread dot, error the warning mark; `app` its agent's logo (`marks.js`). Nothing from a report is
  // written back, and no environment is set for the programs (the protocol's own detection).
  const STATES = new Set(['idle', 'working', 'done', 'blocked', 'error', 'clear']);
  const KINDS = new Set(['permission', 'question', 'auth']);
  const ID = /^[A-Za-z0-9_.+-]{1,32}(?:\/[A-Za-z0-9_.+-]{1,32}){0,7}$/;
  // The logo for the program's `app`: each agent with a mark by its program's name, else the agent installed on the chat's
  // machine whose id or command's name it is. Names any other program could claim (`cmd`, `pool`, `duo`, `code-acp`) are
  // left to that fallback.
  const APP_MARKS = { 'claude-code': 'claude', claude: 'claude', codex: 'codex', agy: 'antigravity', antigravity: 'antigravity',
    opencode: 'opencode', kilo: 'kilo', kilocode: 'kilo', pi: 'pi-acp', 'pi-acp': 'pi-acp', kiro: 'kiro', 'kiro-cli': 'kiro', cursor: 'cursor', 'cursor-agent': 'cursor',
    copilot: 'github-copilot-cli', 'github-copilot-cli': 'github-copilot-cli', hermes: 'hermes', devin: 'devin', grok: 'grok', 'grok-build': 'grok', autohand: 'autohand',
    junie: 'junie', sigit: 'sigit', dsh: 'dsh', kimi: 'kimi-code', 'kimi-code': 'kimi-code', kimicodecli: 'kimi-code', qwen: 'qwen-code', 'qwen-code': 'qwen-code',
    mcode: 'minimax-code', 'minimax-code': 'minimax-code', qodercli: 'qoder', qoder: 'qoder', qoderclicn: 'qoder-cn', qodercn: 'qoder-cn',
    'qoder-cn': 'qoder-cn', codebuddy: 'codebuddy-code', 'codebuddy-code': 'codebuddy-code', mimo: 'mimo-code', 'mimo-code': 'mimo-code',
    vibe: 'mistral-vibe', 'vibe-acp': 'mistral-vibe', 'mistral-vibe': 'mistral-vibe', goose: 'goose', droid: 'factory-droid',
    'factory-droid': 'factory-droid', auggie: 'auggie', cline: 'cline', muse: 'muse-code', 'muse-code': 'muse-code',
    'command-code': 'command-code', commandcode: 'command-code', cmdc: 'command-code', poolside: 'poolside', omp: 'omp', 'oh-my-pi': 'omp',
    'gitlab-duo': 'gitlab-duo', cortex: 'cortex-code', 'cortex-code': 'cortex-code', freehand: 'freehand', 'noca-agent': 'noca-agent' };
  const markOf = app => {
    if (!app) return null;
    const key = String(app).toLowerCase();
    if (Object.hasOwn(APP_MARKS, key)) return APP_MARKS[key];
    const agents = poly.agentsOf?.(poly.state.project?.id) || [];
    return agents.find(agent => agent.installed && (agent.id === app || agent.id === key || String(agent.command || '').split('/').pop() === app))?.id || null;
  };
  const bytes = text => new TextEncoder().encode(text).length;
  function text64(value, encoded, decoded) {
    if (value.length > encoded || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return null;
    const body = value.replace(/=+$/, '');
    if (body.length % 4 === 1) return null;
    try {
      const raw = Uint8Array.from(atob(body + '='.repeat((4 - (body.length % 4)) % 4)), c => c.charCodeAt(0));
      if (raw.length > decoded) return null;
      const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
      return /[\u0000-\u001F\u007F-\u009F]/.test(text) ? null : text;
    } catch { return null; }
  }
  function programStatus(view, data) {
    const body = String(data);
    // The engine answers OSC 7501 `?` queries directly on the PTY so hidden tabs respond too; do not double-reply here.
    if (body.trim() === '?') return true;
    // OSC, "7501;", the body and ST: 4096 bytes at most.
    if (bytes(body) + 9 > 4096) return true;
    const pairs = new Map();
    for (const part of body.split(':')) {
      const at = part.indexOf('=');
      if (at < 0) continue;
      const key = part.slice(0, at).trim();
      const value = part.slice(at + 1).trim();
      if (bytes(key) > 16) return true;
      if (!/^[a-z]+$/.test(key) || !/^[A-Za-z0-9_.,+/=-]*$/.test(value)) continue;
      pairs.set(key, value);
    }
    const state = pairs.get('state');
    if (!STATES.has(state)) return true;
    // An `id` that is there must match the grammar (an empty one too); none is the root record.
    const id = pairs.has('id') ? pairs.get('id') : '';
    if (pairs.has('id') && (bytes(id) > 128 || !ID.test(id))) return true;
    const record = { state };
    for (const [key, encoded, decoded] of [['title', 256, 192], ['msg', 2732, 2048]]) {
      if (!pairs.has(key)) continue;
      const text = text64(pairs.get(key), encoded, decoded);
      if (text === null) return true;
      record[key] = text;
    }
    const app = pairs.get('app');
    if (app && /^[A-Za-z0-9_.+-]{1,32}$/.test(app)) record.app = app;
    if (state === 'blocked' && KINDS.has(pairs.get('kind'))) record.kind = pairs.get('kind');
    const { records } = view;
    if (state === 'clear') {
      if (!id) records.clear();
      else for (const key of [...records.keys()]) if (key === id || key.startsWith(`${id}/`)) records.delete(key);
    } else {
      records.delete(id);
      records.set(id, record);
      // 64 records kept (the protocol's least), the one updated longest ago making room.
      if (records.size > 64) records.delete(records.keys().next().value);
    }
    if (!view.replaying) retitle(view.id);
    return true;
  }
  // `working` and `blocked` end with the program (a new prompt: `idle` too) or the shell.
  function dropLive(view, prompt) {
    let dropped = false;
    for (const [key, record] of view.records) {
      if (record.state === 'working' || record.state === 'blocked' || (prompt && record.state === 'idle')) { view.records.delete(key); dropped = true; }
    }
    if (dropped && !view.replaying) retitle(view.id);
  }
  function seen(view) {
    let dropped = false;
    for (const [key, record] of view.records) if (record.state === 'done' || record.state === 'error') { view.records.delete(key); dropped = true; }
    if (dropped) retitle(view.id);
  }
  // A record's app, or its nearest ancestor's.
  function appOf(view, id) {
    for (let key = id; ; key = key.includes('/') ? key.slice(0, key.lastIndexOf('/')) : '') {
      const app = view.records.get(key)?.app;
      if (app || !key) return app || null;
    }
  }
  const WAITING = { permission: 'Awaiting approval', question: 'Needs input', auth: 'Needs input' };
  // What the tab shows of its shell: its title, tooltip (full title, status, working folder), and status/app indicator.
  function lookOf(tab) {
    const view = tab.shell ? (views.get(tab.shell) || parked.get(tab.shell)) : null;
    const info = infos.get(tab.shell);
    const title = view?.programTitle || titleOf(tab.shell);
    const entries = view ? [...view.records] : [];
    const first = state => entries.find(([, record]) => record.state === state);
    const lead = first('blocked') || first('working') || first('done') || first('error') || first('idle');
    const engineStatus = lead ? null : info?.programStatus;
    const record = lead?.[1] || (engineStatus ? { ...engineStatus, msg: engineStatus.detail } : null);
    const words = !record ? '' : record.state === 'blocked' ? WAITING[record.kind] || 'Needs input'
      : record.state === 'working' ? 'Working' : record.state === 'done' ? 'Done' : record.state === 'error' ? 'Failed' : '';
    const said = record?.msg ? record.msg.replace(HIDDEN, '') : '';
    const oscApp = lead ? (appOf(view, lead[0]) || appOf(view, '')) : (engineStatus?.app || null);
    const app = oscApp || info?.foregroundApp || null;
    return {
      title,
      tooltip: [title, [words, said].filter(Boolean).join(': '), info?.lastCwd || info?.cwd].filter(Boolean).join('\n'),
      busy: record?.state === 'working',
      attention: record?.state === 'blocked' ? words : '',
      unread: record?.state === 'done',
      warning: record?.state === 'error',
      agent: markOf(app),
    };
  }
  // Only what changed goes to the frame, so a title sent again redraws nothing.
  function apply(tab) {
    if (!poly.tabs.has(tab.id)) return;
    const look = lookOf(tab);
    const before = tab.look || {};
    const changed = Object.fromEntries(Object.entries(look).filter(([key, value]) => before[key] !== value));
    tab.look = look;
    if (Object.keys(changed).length) poly.tabs.update(tab.id, changed);
  }
  function retitle(id) {
    const tab = tabOf(id);
    if (tab) apply(tab);
  }
  function boxFor(tab) {
    if (tab.box) return tab.box;
    tab.box = make('div', 'wb-term');
    fillBox(tab);
    return tab.box;
  }
  // The tab's box holds its shell's view, once it has a shell (`adopt`).
  function fillBox(tab) {
    if (tab.box && tab.shell) tab.box.replaceChildren(viewFor(tab.shell).pane);
  }
  // Open or update a `terminal` tab named "Terminal {n}". Existing tabs update their title in place; new ones open in
  // their saved pane or where requested (`pane` from a pane's +, `beside` from a split), activating only when just
  // opened by the user.
  function show(tab, { front = false, pane = null, beside = null } = {}) {
    if (poly.tabs.has(tab.id)) {
      apply(tab);
      if (front) poly.tabs.front(tab.id);
      return;
    }
    const { title, tooltip } = lookOf(tab);
    // ⇧⌘T opens a fresh shell in the same folder (chat's folder, secondary project folder, or custom folder) and returns the new tab id.
    const cwd = infos.get(tab.shell)?.cwd;
    const reopen = () => openShell(cwd && cwd !== poly.state.chat?.cwd ? { folder: cwd } : {}, true).then(shell => (shell ? `terminal:${shell}` : null));
    poly.tabs.open({
      id: tab.id, kind: 'terminal', title, tooltip, front, reopen, ...(pane ? { pane } : {}), ...(beside ? { beside } : {}),
      mount: body => { body.append(boxFor(tab)); return () => tab.box?.remove(); },
      // Focus hook called when the tab is activated: focus the shell now or as soon as it mounts (skipped for pending
      // `hold` tabs).
      focus: () => { if (tab.shell) focusView(viewFor(tab.shell)); },
      // Closing a tab terminates its shell and asks for confirmation if a foreground command is running. Returns false
      // to keep the tab open (also while a new chat is still being created in `hold`).
      closing: () => (tab.shell ? closeTab(tab) : false),
      // The pane's Split (its row's button, ⌘\ and ⌥⌘\, the tab menu's Split Right and Split Down) splits the terminal:
      // a new shell in a new pane beside it, 'right' or 'down' (core.js `splitTab`).
      split: side => split({ direction: side }, tab),
    });
    // The frame's record starts with no state and no logo; what the shell's program has said already is put on it.
    tab.look = { title, tooltip, busy: false, attention: '', unread: false, warning: false, agent: null };
    apply(tab);
  }
  async function closeTab(tab) {
    const chat = chatId;
    let ask = null;
    try {
      // Check whether the shell currently has a foreground process running.
      const running = (await poly.get(`/api/chats/${enc(chat)}/terminals`)).find(info => info.id === tab.shell)?.running;
      if (running) ask = `${running} is running. Closing the tab stops it.`;
    } catch {
      ask = 'Closing the tab stops its shell and anything running in it.';
    }
    if (ask && !(await poly.ui.confirm({ title: `Close ${titleOf(tab.shell)}?`, body: ask, confirm: 'Close', danger: true }))) return false;
    const shell = tab.shell;
    forget(tab);
    // Only clean up an empty chat on closing its last terminal if this page created the chat for a terminal and it holds
    // no draft (`composer.js` `saveDraft`); the engine still preserves it if anything else exists (`lastTerminalClosed`).
    const removeChat = made.has(chat) && !poly.store.get(`draft:${chat}`, '') && !poly.store.get(`draft:${chat}:texts`, []).length
      && !poly.composer?.holds?.(chat);
    if (removeChat && poly.state.project?.chats?.find(item => item.id === chat)?.empty) leaving = chat;
    poly.post(`/api/terminals/${enc(shell)}/close`, removeChat ? { removeChat } : {}).catch(page.fail);
    return true;
  }
  // When the engine removes an empty terminal-created chat after its last terminal closes (`engine.ts`
  // `lastTerminalClosed`), reset the view to a new chat in that project so the next terminal or message creates a fresh
  // chat cleanly (`projects.js` `deleteChat`). Chats kept by the engine stay as-is.
  poly.on('index', () => {
    const project = poly.state.project;
    if (!leaving || leaving !== poly.state.chatId || !project || project.chats?.some(item => item.id === leaving)) return;
    leaving = null;
    poly.newChat(project.id, { reveal: false }).catch(page.fail);
  });
  function forget(tab) {
    tabs = tabs.filter(other => other !== tab);
    if (!tab.shell) return;
    infos.delete(tab.shell);
    dropView(tab.shell);
  }
  // Detach a terminal tab without killing the shell when switching chats (preserving its slot and optionally parking
  // its live xterm instance), or forget its slot when the engine closed it.
  function takeOut(tab, { forgetPlace = false, park = false } = {}) {
    tabs = tabs.filter(other => other !== tab);
    if (tab.shell) {
      if (park) parkView(tab.shell);
      else dropView(tab.shell);
    }
    if (!poly.tabs.has(tab.id)) return;
    Promise.resolve(poly.tabs.close(tab.id, { forget: forgetPlace })).catch(page.fail);
  }

  // The chat's shells as tabs, each shell its own. While a shell this page asked for is being opened in the chat, a shell
  // new to the page waits for that answer before its tab opens: the engine lists a new shell before it answers the
  // request that opened it (`src/terminal.ts` `open`, its `terminals` event first), and its tab is to open where the
  // request asked (a pane's +, a split's new pane beside its tab), not where a tab of no place of its own goes. The
  // answer's own reading opens it (`openShell`), and every other shell waiting with it.
  function reconcile(list) {
    infos.clear();
    for (const info of list) infos.set(info.id, info);
    const waiting = openWhenListed && infos.has(openWhenListed.id) ? openWhenListed : null;
    const holding = (opening.get(chatId) || 0) > 0;
    const next = [];
    for (const info of list) {
      const known = tabOf(info.id);
      if (known) next.push(known);
      else if (!holding || waiting?.id === info.id) next.push({ id: `terminal:${info.id}`, shell: info.id, box: null });
    }
    for (const tab of [...tabs]) if (!next.includes(tab)) takeOut(tab, { forgetPlace: true });
    tabs = next;
    for (const id of [...views.keys()]) if (!tabOf(id)) dropView(id);
    for (const [id, view] of [...parked]) {
      if (view.chatId !== chatId) continue;
      const info = infos.get(id);
      if (!info || (info.exited !== null && info.exited !== undefined)) dropView(id);
    }
    if (waiting) openWhenListed = null;
    for (const tab of tabs) show(tab, waiting && tab.shell === waiting.id ? { front: true, pane: waiting.pane, beside: waiting.beside } : {});
    for (const view of views.values()) showState(view);
    if (waiting?.focus) focusView(viewFor(waiting.id));
  }
  function list() {
    const id = chatId;
    if (!id) return Promise.resolve();
    const reading = poly.get(`/api/chats/${enc(id)}/terminals`).then(
      shells => { if (id === chatId) reconcile(shells); },
      error => { if (id === chatId) page.fail(error); },
    );
    listing = reading;
    reading.finally(() => { if (listing === reading) listing = null; });
    return reading;
  }
  poly.on('terminals', event => {
    if (!event?.chat) return;
    if (event.chat === chatId) list();
    else pruneParkedForChat(event.chat);
  });
  poly.on('chat', () => {
    if (!poly.state.connected) {
      wasConnected = false;
    } else if (!wasConnected) {
      wasConnected = true;
      for (const view of parked.values()) view.needsSync = true;
      for (const view of views.values()) if (view.term && !view.syncing) void sync(view);
    }
    for (const view of views.values()) showState(view);
  });
  poly.on('index', () => {
    pruneParkedOnIndex();
    for (const view of views.values()) showState(view);
  });

  // On chat switch: keep running shells alive, detach their tabs while preserving layout slots, and park live xterm
  // instances (releasing WebGL) so returning restores the exact screen and full scrollback immediately.
  kit.on('route', () => {
    const id = poly.state.chatId || null;
    if (id === chatId) return;
    leaving = null;
    for (const tab of [...tabs]) takeOut(tab, { park: true });
    tabs = [];
    for (const id of [...views.keys()]) parkView(id);
    infos.clear();
    chatId = id;
    if (!id || !shellless(id)) { quiet = null; list(); return; }
    // None to read: drawn as the empty list a reading would bring (its parked views of shells gone, dropped).
    quiet = id;
    reconcile([]);
  });
  // A chat the list says has no shell (its summary's `terminals`, the engine's count of its shells and of the tabs it keeps
  // from before a restart, `engine.ts` `shellsOf`), on a machine reached, is not read on its way to the screen: its reading is an empty list. A chat not in the list (a side chat) is read. A shell
  // opened there since by another window comes with its `terminals` event (above), or, where that came before the chat
  // did, with the summary counting it (`quiet`, the chat not read).
  let quiet = null;
  function shellless(id) {
    const summary = page.chatSummary(id);
    if (!summary || summary.terminals > 0 || !poly.state.connected) return false;
    // One with a shell this page keeps parked or is opening is read, whatever a summary not yet come says.
    if ((opening.get(id) || 0) > 0 || [...parked.values()].some(view => view.chatId === id)) return false;
    const machine = page.projectById(summary.project)?.connection;
    return !machine || poly.state.connections.find(item => item.id === machine)?.state === 'connected';
  }
  poly.on('summary', summary => {
    if (!quiet || summary?.id !== quiet || quiet !== chatId || !(summary.terminals > 0)) return;
    quiet = null;
    if (!infos.size && !listing && !(opening.get(chatId) > 0)) list();
  });
  // Update visible and parked terminals and any open find decorations immediately on theme or mode changes.
  poly.on('theme', () => {
    const colours = theme();
    const contrast = minimumContrast();
    for (const view of [...views.values(), ...parked.values()]) {
      if (!view.term) continue;
      view.term.options.theme = colours;
      if (view.term.options.minimumContrastRatio !== contrast) view.term.options.minimumContrastRatio = contrast;
      const find = view.find;
      if (!find || find.bar.hidden) continue;
      find.decorations = marks();
      if (!find.field.value) continue;
      find.addon.clearDecorations();
      search(find, 1, true);
    }
  });

  // ---- Commands and public API ----------------------------------------------------------------------------------------
  // Terminals are scoped per chat. When a project is open with no chat yet, `poly.ensureChat` creates the chat (shared
  // with any concurrent first send) and opens it if the route has not already switched to it.
  async function ensureChat() {
    const had = poly.state.chatId;
    const id = await poly.ensureChat();
    // Track chats created solely for opening a terminal (a concurrent send will populate it with a message).
    if (id && !had) made.add(id);
    if (id && id !== chatId) poly.openChat(id, { reveal: false });
    return id;
  }
  // Opening a terminal first in a new worktree chat shows a placeholder tab immediately while the chat and worktree are
  // created, then adopts the live shell once ready (`adopt`). If creation fails or the user navigates away, release the
  // placeholder (`release`).
  function hold(words, where) {
    const tab = { id: `terminal:new:${poly.state.project?.id || ''}`, shell: null, box: make('div', 'wb-term') };
    tab.box.append(make('p', 'wb-held', words));
    show(tab, { front: true, ...where });
    return tab;
  }
  function adopt(holder, info) {
    const to = `terminal:${info.id}`;
    if (poly.tabs.list().some(item => item.id === holder.id) && poly.tabs.rename(holder.id, to)) {
      Object.assign(holder, { id: to, shell: info.id });
      fillBox(holder);
      tabs.push(holder);
    } else release(holder);
  }
  function release(holder) {
    if (holder && poly.tabs.has(holder.id)) Promise.resolve(poly.tabs.close(holder.id, { forget: true })).catch(page.fail);
  }
  // Open a new shell in its own tab. Optional `command` runs on startup (project actions), `folder` picks a project
  // folder, `pane` opens in that pane, and `beside` (`{ tab, side }`) opens in a new split pane (`core.js` `openTab`).
  // If the chat's worktree is missing, show the restore notice and refuse to open; if chat creation fails, show Retry.
  async function openShell(options, focus) {
    const { command = null, folder = null, pane = null, beside = null } = options && typeof options === 'object' ? options : {};
    let holder = null;
    let id = null;
    try {
      await poly.worktree.settled();
      const place = poly.worktree.place();
      if (place?.kind === 'missing') { poly.ui.toast(place.words); return; }
      if (place?.kind === 'waiting') holder = hold(place.words, { pane, beside });
      id = await ensureChat();
    } catch (error) {
      release(holder);
      poly.ui.toast(error.message, { action: 'Retry', run: () => openShell(options, focus) });
      return;
    }
    if (!id) { release(holder); return; }
    try {
      const like = isMobileTerminalViewport() ? null : [...views.values()].find(view => view.term);
      const size = like ? { cols: like.term.cols, rows: like.term.rows } : { cols: 100, rows: 24 };
      let info;
      opening.set(id, (opening.get(id) || 0) + 1);
      try {
        const body = { ...size, ...onPhone(), shell: poly.store.get('terminal-shell', ''), ...(command ? { command } : {}), ...(folder ? { folder } : {}) };
        info = await poly.post(`/api/chats/${enc(id)}/terminals`, body);
      } finally {
        const left = opening.get(id) - 1;
        if (left > 0) opening.set(id, left); else opening.delete(id);
      }
      openWhenListed = { id: info.id, pane, beside, focus };
      if (id === chatId && listing) await listing;
      // The holding tab becomes the shell's after the chat's list read meanwhile has landed, so that a list read before
      // the shell existed does not take it out.
      if (holder) { if (id === chatId) adopt(holder, info); else release(holder); holder = null; }
      if (id === chatId) reconcile([...infos.values(), info].filter((item, at, all) => all.findIndex(other => other.id === item.id) === at));
      // Return the new shell's tab id for `reopen` (⇧⌘T).
      return id === chatId ? info.id : null;
    } catch (error) {
      release(holder);
      page.fail(error);
      // A shell another request opened meanwhile, waiting on this one (`reconcile`), gets its tab now.
      if (id === chatId) list();
    }
    return null;
  }
  // A phone's keyboard comes up at a tap in the terminal, never by itself.
  const create = (options = {}) => openShell(options, !page.phone);
  // Target terminal for Split Terminal: the active terminal tab in the most recently focused pane holding one.
  const activeTab = () => { const id = poly.tabs.active('terminal'); return tabs.find(tab => tab.id === id) || null; };
  // A terminal split as VS Code splits one in the editor area (`terminalEditorService.ts` `splitInstance`): a new shell,
  // its own tab, in a new pane beside the pane of the tab split, right or down, in front and focused as a new terminal
  // is. With no terminal open, a new one; a tab still waiting for its shell (`hold`) is not split.
  function split({ direction } = {}, tab = activeTab()) {
    if (!tab) return create();
    if (!tab.shell) return undefined;
    return create({ beside: { tab: tab.id, side: direction === 'down' ? 'down' : 'right' } });
  }
  // Toggle chat terminals (⌃`): hide if visible, otherwise reveal and focus the active terminal (opening one if none
  // exist). ⌘J calls this with `{ focus: false }` to keep focus unchanged.
  async function toggle(options = {}) {
    const focus = options?.focus !== false;
    if (listing) await listing;
    // Ensure the newly opened shell tab is revealed and brought to the front even if the engine's `terminals` event
    // arrived before this request resolved and mounted the tab in a hidden pane.
    if (!tabs.length) {
      const shell = await openShell({}, focus);
      if (shell && poly.tabs.has(`terminal:${shell}`)) { poly.tabs.showKind('terminal'); poly.tabs.front(`terminal:${shell}`); }
      return;
    }
    if (poly.tabs.kindInView('terminal')) { poly.tabs.hideKind('terminal'); return; }
    poly.tabs.showKind('terminal');
    if (!focus) return;
    const id = poly.tabs.active('terminal');
    const tab = tabs.find(item => item.id === id) || tabs.find(item => poly.tabs.isShown(item.id));
    if (tab?.shell) focusView(viewFor(tab.shell));
  }

  // ⌘= / ⌘- / ⌘0 on this chat's terminal tab `id` (`workbench.js` `zoomTab`): its font a step larger, smaller, or back to
  // Settings › Terminal's size, its columns and rows fitted again as a pane's resize fits them; false for another's tab.
  function zoom(id, step) {
    const tab = tabs.find(item => item.id === id);
    if (!tab?.shell) return false;
    // Kept with its chat, which takes it when deleted (`workbench.js` `tabZoom.forget`); its tab's close takes it too.
    kit.tabZoom.set(id, kit.tabZoom.next(kit.tabZoom.of(id), step), chatId);
    const view = views.get(tab.shell) || parked.get(tab.shell);
    if (view?.term) {
      const size = sizeOf(view);
      if (view.term.options.fontSize !== size) view.term.options.fontSize = size;
      if (!view.parked) fit(view);
    }
    return true;
  }

  return { create, split, toggle, zoom, keys };
}
