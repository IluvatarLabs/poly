// Terminals: each chat's shells as tabs in the middle panes (`poly.tabs`), as many as the user opens. Shells live in
// the engine, which keeps each one's last 256 KB of output; the page renders only the active chat's shells with
// xterm.js (WebGL renderer) and replays buffered output when returning to a chat. Each shell is its own tab; splitting
// opens a new shell tab in an adjacent pane (`split`). Tab placement and active tab state are managed by the frame.

export function terminals(poly, kit) {
  const { make, iconButton } = kit;
  const enc = encodeURIComponent;
  let chatId = null;          // the chat whose terminals are drawn
  let tabs = [];              // { id, shell (its shell's id, null while `hold` waits for it), box, title }
  const infos = new Map();    // shell id → TerminalInfo, for that chat
  const views = new Map();    // shell id → what is drawn of it
  let listing = null;         // the list being read for the chat
  let openWhenListed = null;  // { id, pane, beside, focus }: a shell just opened, whose tab comes to the front once listed
  const opening = new Map();  // chat id → how many shells this page has asked the engine to open there, not yet answered
  const pairs = new Map();    // chat id → the pairs its stale `terminals.splits` key held, read once (`list`)
  let leaving = null;         // the active chat holding no message whose terminal the user closed
  const made = new Set();     // chats created by opening a terminal (`ensureChat`), by id
  let library = null;
  let lib = null;             // the library, once loaded

  // ---- Library, loaded lazily when a shell is first drawn -------------------------------------------------------------
  function load() {
    if (library) return library;
    // xterm.js injects <style> elements without a CSP nonce option, so attach the page's nonce to them.
    const nonce = poly.nonce;
    if (nonce && !document.createElement.polyNonce) {
      const create = document.createElement.bind(document);
      document.createElement = Object.assign((tag, options) => {
        const element = create(tag, options);
        if (String(tag).toLowerCase() === 'style') element.nonce = nonce;
        return element;
      }, { polyNonce: true });
    }
    if (!document.querySelector('link[data-xterm]')) {
      const sheet = document.createElement('link');
      sheet.rel = 'stylesheet';
      sheet.href = 'vendor/xterm/xterm.css';
      sheet.dataset.xterm = '';
      document.head.append(sheet);
    }
    library = Promise.all([
      import('./vendor/xterm/xterm.mjs'), import('./vendor/xterm/addon-fit.mjs'),
      import('./vendor/xterm/addon-web-links.mjs'), import('./vendor/xterm/addon-webgl.mjs'),
      import('./vendor/xterm/addon-search.mjs'),
    ]).then(([xterm, fit, links, webgl, search]) => ({ Terminal: xterm.Terminal, FitAddon: fit.FitAddon, WebLinksAddon: links.WebLinksAddon, WebglAddon: webgl.WebglAddon, SearchAddon: search.SearchAddon }));
    library.catch(() => { library = null; });
    return library;
  }

  // ---- Theme colours --------------------------------------------------------------------------------------------------
  // Background, foreground, cursor, and selection come from the theme's tokens (code surface/text and page selection);
  // the 16 ANSI colours come from `--term-*` in xterm's `ITheme` order, read from live computed styles.
  let probe = null;
  function colour(token) {
    if (!probe) {
      probe = make('span');
      probe.hidden = true;
      document.body.append(probe);
    }
    probe.style.setProperty('color', `var(${token})`);
    return getComputedStyle(probe).color;
  }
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
  const PREFS = new Set(['code-font', 'terminal-font-size', 'terminal-option-meta', 'terminal-copy-on-select', 'terminal-osc52-clipboard',
    'terminal-font-family', 'terminal-line-height', 'terminal-cursor-style', 'terminal-cursor-blink', 'terminal-scrollback']);
  poly.on('prefs', event => {
    if (!PREFS.has(event?.key)) return;
    readPrefs();
    // Apply updated settings immediately and refit columns. Defer reading `--mono` until after other `prefs` handlers
    // have updated the root font custom property.
    queueMicrotask(() => {
      const family = font();
      for (const view of views.values()) {
        const term = view.term;
        if (!term) continue;
        if (term.options.fontFamily !== family) term.options.fontFamily = family;
        if (term.options.fontSize !== prefs.size) term.options.fontSize = prefs.size;
        if (term.options.macOptionIsMeta !== prefs.meta) term.options.macOptionIsMeta = prefs.meta;
        if (term.options.lineHeight !== prefs.lineHeight) term.options.lineHeight = prefs.lineHeight;
        if (term.options.cursorStyle !== prefs.cursorStyle) term.options.cursorStyle = prefs.cursorStyle;
        if (term.options.cursorBlink !== prefs.cursorBlink) term.options.cursorBlink = prefs.cursorBlink;
        if (term.options.scrollback !== prefs.scrollback) term.options.scrollback = prefs.scrollback;
        fit(view);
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
    if (text === null || view.replaying) return true;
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
      error: true, action: 'Copy', run: () => navigator.clipboard.writeText(text).catch(error => poly.ui.toast(error.message)),
    }));
  }

  // ---- One shell, drawn -----------------------------------------------------------------------------------------------
  function viewFor(id) {
    let view = views.get(id);
    if (view) return view;
    const pane = make('div', 'wb-term-pane');
    const host = make('div', 'wb-term-host');
    const ended = make('div', 'wb-term-ended');
    ended.hidden = true;
    const failed = make('div', 'wb-term-ended wb-term-failed');
    failed.hidden = true;
    const warning = make('div', 'wb-term-warning');
    warning.hidden = true;
    pane.append(warning, host, failed, ended);
    view = { id, pane, host, ended, failed, command: null, warning, dismissedWorkspace: null, programTitle: '', records: new Map(), term: null, fit: null, find: null, base: 0, syncing: false, replaying: false, buffer: [], queue: '', sending: false, resizeTimer: null, fitTimer: null, drawing: false, gone: false };
    views.set(id, view);
    // A shell is drawn once its place has a size, since xterm.js measures its cells when it opens; a resize refits it.
    view.observer = new ResizeObserver(() => {
      if (!host.clientWidth || !host.clientHeight) return;
      if (!view.term) draw(view);
      else {
        clearTimeout(view.fitTimer);
        view.fitTimer = setTimeout(() => fit(view), 60);
      }
    });
    view.observer.observe(host);
    // Shell context menu; the find bar input keeps the native text context menu.
    pane.addEventListener('contextmenu', event => { if (!event.target.closest?.('.wb-term-find')) contextMenu(view, event); });
    return view;
  }
  // Not while the kept output is drawn again at its own sizes (`sync`), which fits it at its end.
  function fit(view) {
    if (!view.term || view.replaying || !view.host.clientWidth || !view.host.clientHeight) return;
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
  async function draw(view) {
    if (view.drawing || view.term) return;
    view.drawing = true;
    let xterm;
    try { xterm = await load(); } catch (error) {
      view.drawing = false;
      showEnded(view, `The terminal could not load: ${error.message}`);
      return;
    }
    if (view.gone) return;
    lib = xterm;
    const term = new xterm.Terminal({
      fontFamily: font(), fontSize: prefs.size, lineHeight: prefs.lineHeight, cursorStyle: prefs.cursorStyle, cursorBlink: prefs.cursorBlink, scrollback: prefs.scrollback,
      macOptionIsMeta: prefs.meta, theme: theme(), minimumContrastRatio: minimumContrast(),
      // Search match highlights use decorations, which require xterm.js 6's proposed API (`registerDecoration`).
      allowProposedApi: true,
      linkHandler: { activate: (event, uri) => openLink(event, uri), allowNonHttpProtocols: false },
    });
    view.fit = new xterm.FitAddon();
    term.loadAddon(view.fit);
    term.loadAddon(new xterm.WebLinksAddon((event, uri) => openLink(event, uri)));
    // File paths in output (with optional `:line` and `:line:col`) open directly in the editor (`fileLinks`).
    term.registerLinkProvider(fileLinks(view, term));
    term.attachCustomKeyEventHandler(event => !forPage(event));
    term.parser.registerOscHandler(52, data => osc52(view, data));
    // Track failed commands via shell integration marks (`commandMarks`).
    term.parser.registerOscHandler(133, data => commandMarks(view, data));
    // The tab's title and state from the program itself: its title (OSC 0 and 2) and OSC 7501 (`programTitle`,
    // `programStatus`), and a key the person types marks a finished record seen.
    term.onTitleChange(title => programTitle(view, title));
    term.parser.registerOscHandler(7501, data => programStatus(view, data));
    term.onKey(() => seen(view));
    term.open(view.host);
    // WebGL renders onto a canvas; the default DOM renderer writes inline styles for 24-bit colours, which CSP blocks.
    // Fall back to the default renderer only if WebGL is unavailable or its context is lost.
    try {
      const webgl = new xterm.WebglAddon();
      webgl.onContextLoss(() => webgl.dispose());
      term.loadAddon(webgl);
    } catch { /* the default renderer draws */ }
    view.term = term;
    view.drawing = false;
    term.onData(data => input(view, data));
    term.onResize(({ cols, rows }) => {
      // Ignore synthetic resize events during buffered output replay so we do not resize the live PTY.
      if (view.replaying) return;
      clearTimeout(view.resizeTimer);
      if (exited(view.id)) return;
      view.resizeTimer = setTimeout(() => poly.post(`/api/terminals/${enc(view.id)}/resize`, { cols, rows }).catch(() => {}), 80);
    });
    // Copy on select: copy user selections to the clipboard on mouse release. Skip while the find bar is open because
    // search highlights also move xterm's selection.
    term.onSelectionChange(() => {
      if (!prefs.copy || !term.hasSelection() || (view.find && !view.find.bar.hidden)) return;
      navigator.clipboard.writeText(term.getSelection()).catch(error => poly.ui.toast(error.message));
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
    view.term.write(skip > 0 ? data.slice(skip) : data);
  };
  async function sync(view) {
    view.syncing = true;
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
      fit(view);
      view.base = shot.seq;
      for (const event of view.buffer) after(view, event);
      if (shot.info) infos.set(view.id, shot.info);
      showState(view);
      retitle(view.id);
    } catch (error) {
      if (!view.gone) showEnded(view, error.message);
    } finally {
      view.replaying = false;
      view.syncing = false;
      view.buffer = [];
    }
  }
  poly.on('terminal', event => {
    const view = views.get(event?.id);
    if (!view || !view.term) return;
    if (view.syncing) view.buffer.push(event);
    else if (typeof event.data === 'string') after(view, event);
  });
  // Serialize outgoing keystrokes in order, batching input typed while a request is in flight. Ignore input generated
  // during replay (`sync`), such as xterm's replies to historical terminal query sequences.
  function input(view, data) {
    if (exited(view.id) || view.replaying) return;
    view.queue += data;
    send(view);
  }
  async function send(view) {
    if (view.sending || !view.queue) return;
    view.sending = true;
    const data = view.queue;
    view.queue = '';
    try { await poly.post(`/api/terminals/${enc(view.id)}/write`, { data }); }
    catch (error) { poly.ui.toast(error.message); }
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
    if (!view.warning.hidden) {
      view.warning.title = `Terminal opened in ${info.cwd}`;
      view.warning.replaceChildren(make('span', '', "This terminal is outside this chat's workspaces"),
        kit.button('Open new terminal', 'btn', () => create()),
        kit.button('Dismiss', 'btn', () => { view.dismissedWorkspace = key; view.warning.hidden = true; }));
    }
    if (!exited(view.id)) { view.ended.hidden = true; view.ended.replaceChildren(); return; }
    dropLive(view, false);
    showEnded(view, `Exited with code ${info.exited}`, true);
    // Offer "Ask the agent" for a shell that exited with a non-zero status.
    if (info.exited !== 0) view.ended.insertBefore(kit.button('Ask the agent', 'btn', () => askAgent(`${titleOf(view.id)} exited with code ${info.exited}`, lastLines(view))), view.ended.lastChild);
  }
  function showEnded(view, words, restart = false) {
    view.ended.replaceChildren(make('span', 'wb-term-ended-words', words));
    if (restart) view.ended.append(kit.button('Restart', 'btn', () => restartShell(view)));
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
    const body = String(output).replace(/\r\n?/g, '\n').split('\n').map(line => line.trimEnd()).join('\n').replace(/^\n+|\n+$/g, '');
    const kept = body.split('\n').slice(-200).join('\n');
    const fence = '`'.repeat(Math.max(3, ...(kept.match(/`+/g) || []).map(run => run.length + 1)));
    if (!poly.composer?.insert) { poly.ui.toast('Open the chat to ask its agent'); return; }
    poly.composer.insert(`${heading}:\n${fence}text\n${kept}\n${fence}\n`);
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
      const path = place[1];
      if (!path || !path.includes('/') || path.endsWith('/') || /^\.{1,2}$/.test(path) || path === '~') continue;
      found.push({ start, end: start + value.length, path, line: place[2] ? Number(place[2]) : null });
    }
    return found;
  }
  function fileLinks(view, term) {
    return {
      provideLinks(y, callback) {
        const line = term.buffer.active.getLine(y - 1);
        const text = line ? line.translateToString(true) : '';
        const links = pathLinks(text).map(link => ({
          range: { start: { x: link.start + 1, y }, end: { x: link.end, y } },
          text: text.slice(link.start, link.end),
          decorations: { underline: true, pointerCursor: true },
          activate(event) {
            if (event?.button !== undefined && event.button !== 0) return;
            const cwd = String(infos.get(view.id)?.cwd || '').replace(/\/+$/, '');
            const whole = /^~?\//.test(link.path) ? link.path : `${cwd}/${link.path}`;
            poly.workbench?.openFile(whole, link.line ? { line: link.line } : {});
          },
        }));
        callback(links.length ? links : undefined);
      },
    };
  }
  async function restartShell(view) {
    try {
      const info = await poly.post(`/api/terminals/${enc(view.id)}/restart`, {});
      infos.set(view.id, info);
      hideFailed(view);
      showState(view);
      if (view.term) {
        await sync(view);
        fit(view);
        view.term.focus();
      }
    } catch (error) { poly.ui.toast(error.message); }
  }
  function dropView(id) {
    const view = views.get(id);
    if (!view) return;
    view.gone = true;
    view.observer.disconnect();
    clearTimeout(view.resizeTimer);
    clearTimeout(view.fitTimer);
    view.term?.dispose();
    view.pane.remove();
    views.delete(id);
  }

  // Web links open in the user's browser.
  function openLink(event, uri) {
    if (event?.button !== undefined && event.button !== 0) return;
    let url = null;
    try { url = new URL(uri); } catch { return; }
    if (url.protocol === 'http:' || url.protocol === 'https:') poly.open('browser', { url: url.href }).catch(error => poly.ui.toast(error.message));
  }

  // The shell's menu, as VS Code's and Orca's terminals have theirs: Add to message, Copy, Paste, Select All; the tab's own
  // Split right and Split down (core.js `splitTab`, a new shell in a new pane beside); Clear, xterm's own (the scrollback
  // and the screen but the prompt's line, VS Code's Clear). Add to message and Copy are there off without a selection.
  // Paste, Select All and Clear leave the keys in the terminal (`focus`), so that Return runs what was pasted there and ⌘C
  // copies what was selected, even where the message box had them before the right-click.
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
      { label: 'Copy', key: '⌘C', disabled: !selected, run: () => navigator.clipboard.writeText(selected).catch(error => poly.ui.toast(error.message)) },
      { label: 'Paste', key: '⌘V', focus: here, run: () => navigator.clipboard.readText().then(text => { if (text) view.term.paste(text); here(); }, error => poly.ui.toast(error.message)) },
      { label: 'Select All', focus: here, run: () => view.term.selectAll() },
      '-', split('right'), split('down'),
      '-', { label: 'Clear', focus: here, run: () => view.term.clear() },
    ]);
  }
  // Insert the selection as a fenced code block (using a fence longer than any backtick run in it). Nothing reaches an
  // agent until the user sends the message.
  function addToMessage(text) {
    const body = String(text).replace(/\r\n?/g, '\n').split('\n').map(line => line.trimEnd()).join('\n').replace(/^\n+|\n+$/g, '');
    const fence = '`'.repeat(Math.max(3, ...(body.match(/`+/g) || []).map(run => run.length + 1)));
    poly.composer?.insert(`${fence}text\n${body}\n${fence}\n`);
  }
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
  const findHere = () => { const view = focused(); if (!view) return false; findCode().then(found => found.openFind(view)).catch(error => poly.ui.toast(error.message)); return true; };
  const step = direction => { const open = focused()?.find; if (!open || open.bar.hidden) return false; search(open, direction); return true; };
  poly.commands.register('terminal.find', { key: '⌘F', run: findHere });
  poly.commands.register('terminal.find-next', { key: '⌘G', run: () => step(1) });
  poly.commands.register('terminal.find-prev', { key: '⇧⌘G', run: () => step(-1) });

  // ---- Tabs ------------------------------------------------------------------------------------------------------------
  // One shell per tab (`terminal:{shell id}`). Migrates legacy `terminals.splits.{chat}` pairs on first list by opening
  // the second shell of each pair in a split pane beside its primary shell after restoring tabs with saved positions.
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
    opencode: 'opencode', kilo: 'kilo', pi: 'pi-acp', 'pi-acp': 'pi-acp', kiro: 'kiro', 'kiro-cli': 'kiro', cursor: 'cursor', 'cursor-agent': 'cursor',
    copilot: 'github-copilot-cli', 'github-copilot-cli': 'github-copilot-cli', hermes: 'hermes', devin: 'devin', grok: 'grok', autohand: 'autohand',
    junie: 'junie', sigit: 'sigit', dsh: 'dsh', kimi: 'kimi-code', 'kimi-code': 'kimi-code', qwen: 'qwen-code', 'qwen-code': 'qwen-code',
    mcode: 'minimax-code', 'minimax-code': 'minimax-code', qodercli: 'qoder', qoder: 'qoder', qoderclicn: 'qoder-cn', qodercn: 'qoder-cn',
    'qoder-cn': 'qoder-cn', codebuddy: 'codebuddy-code', 'codebuddy-code': 'codebuddy-code', mimo: 'mimo-code', 'mimo-code': 'mimo-code',
    vibe: 'mistral-vibe', 'vibe-acp': 'mistral-vibe', 'mistral-vibe': 'mistral-vibe', goose: 'goose', droid: 'factory-droid',
    'factory-droid': 'factory-droid', auggie: 'auggie', cline: 'cline', muse: 'muse-code', 'muse-code': 'muse-code',
    'command-code': 'command-code', commandcode: 'command-code', cmdc: 'command-code', poolside: 'poolside', omp: 'omp',
    'gitlab-duo': 'gitlab-duo', cortex: 'cortex-code', 'cortex-code': 'cortex-code' };
  const markOf = app => {
    if (!app) return null;
    if (Object.hasOwn(APP_MARKS, app)) return APP_MARKS[app];
    const agents = poly.agentsOf?.(poly.state.project?.id) || [];
    return agents.find(agent => agent.installed && (agent.id === app || String(agent.command || '').split('/').pop() === app))?.id || null;
  };
  const REPLY = '\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\';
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
    if (body.trim() === '?') {
      // A question put while the kept output is drawn again was answered long ago (`input` sends nothing then).
      input(view, REPLY);
      return true;
    }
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
    const view = tab.shell ? views.get(tab.shell) : null;
    const info = infos.get(tab.shell);
    const title = view?.programTitle || titleOf(tab.shell);
    const entries = view ? [...view.records] : [];
    const first = state => entries.find(([, record]) => record.state === state);
    const lead = first('blocked') || first('working') || first('done') || first('error') || first('idle');
    const record = lead?.[1];
    const words = !record ? '' : record.state === 'blocked' ? WAITING[record.kind] || 'Needs input'
      : record.state === 'working' ? 'Working' : record.state === 'done' ? 'Done' : record.state === 'error' ? 'Failed' : '';
    const said = record?.msg ? record.msg.replace(HIDDEN, '') : '';
    const app = lead ? appOf(view, lead[0]) || appOf(view, '') : null;
    return {
      title,
      tooltip: [title, [words, said].filter(Boolean).join(': '), info?.cwd].filter(Boolean).join('\n'),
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
    tab.title = look.title;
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
    tab.title = title;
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
    poly.post(`/api/terminals/${enc(shell)}/close`, removeChat ? { removeChat } : {}).catch(error => poly.ui.toast(error.message));
    return true;
  }
  // When the engine removes an empty terminal-created chat after its last terminal closes (`engine.ts`
  // `lastTerminalClosed`), reset the view to a new chat in that project so the next terminal or message creates a fresh
  // chat cleanly (`projects.js` `deleteChat`). Chats kept by the engine stay as-is.
  poly.on('index', () => {
    const project = poly.state.project;
    if (!leaving || leaving !== poly.state.chatId || !project || project.chats?.some(item => item.id === leaving)) return;
    leaving = null;
    poly.newChat(project.id, { reveal: false }).catch(error => poly.ui.toast(error.message));
  });
  function forget(tab) {
    tabs = tabs.filter(other => other !== tab);
    if (!tab.shell) return;
    infos.delete(tab.shell);
    dropView(tab.shell);
  }
  // Detach a terminal tab without killing the shell when switching chats (preserving its slot), or forget its slot when
  // the engine closed it.
  function takeOut(tab, { forgetPlace = false } = {}) {
    tabs = tabs.filter(other => other !== tab);
    if (tab.shell) dropView(tab.shell);
    if (!poly.tabs.has(tab.id)) return;
    Promise.resolve(poly.tabs.close(tab.id, { forget: forgetPlace })).catch(error => poly.ui.toast(error.message));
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
      else if (!holding || waiting?.id === info.id) next.push({ id: `terminal:${info.id}`, shell: info.id, box: null, title: null });
    }
    for (const tab of [...tabs]) if (!next.includes(tab)) takeOut(tab, { forgetPlace: true });
    tabs = next;
    for (const id of [...views.keys()]) if (!tabOf(id)) dropView(id);
    if (waiting) openWhenListed = null;
    // A tab without a kept place opened before one with a kept place would have the frame drop that place as a closed
    // shell's (core.js `openTab`): a saved pair's second shell opens last.
    const paired = pairs.get(chatId) || {};
    pairs.delete(chatId);
    const second = tab => !poly.tabs.has(tab.id) && infos.has(paired[tab.shell]?.of) && paired[tab.shell].of !== tab.shell;
    for (const tab of [...tabs.filter(tab => !second(tab)), ...tabs.filter(second)]) {
      if (waiting && tab.shell === waiting.id) show(tab, { front: true, pane: waiting.pane, beside: waiting.beside });
      else if (second(tab)) show(tab, { beside: { tab: `terminal:${paired[tab.shell].of}`, side: paired[tab.shell].direction === 'down' ? 'down' : 'right' } });
      else show(tab);
    }
    for (const view of views.values()) showState(view);
    if (waiting?.focus) focusView(viewFor(waiting.id));
  }
  function list() {
    const id = chatId;
    if (!id) return Promise.resolve();
    const kept = poly.store.get(`terminals.splits.${id}`, null);
    if (kept) {
      poly.store.set(`terminals.splits.${id}`, undefined);
      if (typeof kept === 'object' && !Array.isArray(kept)) pairs.set(id, kept);
    }
    const reading = poly.get(`/api/chats/${enc(id)}/terminals`).then(
      shells => { if (id === chatId) reconcile(shells); },
      error => { if (id === chatId) poly.ui.toast(error.message); },
    );
    listing = reading;
    reading.finally(() => { if (listing === reading) listing = null; });
    return reading;
  }
  poly.on('terminals', event => { if (event?.chat && event.chat === chatId) list(); });
  poly.on('chat', () => { for (const view of views.values()) showState(view); });
  poly.on('index', () => { for (const view of views.values()) showState(view); });

  // On chat switch: keep running shells alive, detach their tabs while preserving layout slots, and tear down DOM
  // views. The newly selected chat's tabs reopen with their ids in their saved positions.
  kit.on('route', () => {
    const id = poly.state.chatId || null;
    if (id === chatId) return;
    leaving = null;
    for (const tab of [...tabs]) takeOut(tab);
    tabs = [];
    for (const id of [...views.keys()]) dropView(id);
    infos.clear();
    chatId = id;
    list();
  });
  // Update visible terminals and any open find decorations immediately on theme or mode changes.
  poly.on('theme', () => {
    const colours = theme();
    const contrast = minimumContrast();
    for (const view of views.values()) {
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
    const tab = { id: `terminal:new:${poly.state.project?.id || ''}`, shell: null, box: make('div', 'wb-term'), title: 'Terminal' };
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
    if (holder && poly.tabs.has(holder.id)) Promise.resolve(poly.tabs.close(holder.id, { forget: true })).catch(error => poly.ui.toast(error.message));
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
      const like = [...views.values()].find(view => view.term);
      const size = like ? { cols: like.term.cols, rows: like.term.rows } : { cols: 100, rows: 24 };
      let info;
      opening.set(id, (opening.get(id) || 0) + 1);
      try {
        info = await poly.post(`/api/chats/${enc(id)}/terminals`, { ...size, shell: poly.store.get('terminal-shell', ''), ...(command ? { command } : {}), ...(folder ? { folder } : {}) });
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
      poly.ui.toast(error.message);
      // A shell another request opened meanwhile, waiting on this one (`reconcile`), gets its tab now.
      if (id === chatId) list();
    }
    return null;
  }
  const create = (options = {}) => openShell(options, true);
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

  return { create, split, toggle };
}
