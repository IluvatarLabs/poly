// Light, dark or as the system is, the theme of each, Increase contrast and the appearance preferences, applied
// before the page draws: a plain script in the head, no global. The mode is kept under `poly:appearance`, each mode's
// theme under `poly:theme-light` and `poly:theme-dark`, as `poly.store` writes them. The root's `data-theme-choice`
// is the mode chosen, `data-theme` the one in force, `data-palette` the theme in force, `data-contrast` "more" with
// Increase contrast. Settings changes them by the `poly-theme` event (detail: a mode, `{ light }` or `{ dark }` with
// a theme's id, `{ codeFont }`, `{ codeFontSize }`, or `{}` for the rest); another window follows by `storage`. Poly
// Dark's and Poly Light's values are in styles.css and themes.css; every other theme is its own sheet,
// `final-settings/themes/<id>.css`, linked before its theme is put in force: while the page is read, by the parser,
// which draws nothing until it has it; later, once it has loaded.
(() => {
  'use strict';
  const KEY = 'poly:appearance';
  // Every theme (`settings.js` `THEMES`, with their names), their tokens' contrast held by `npm run check:tokens`. A saved
  // theme not among them takes its mode's first (`paint`).
  const THEMES = {
    light: [
      'poly-light', 'poly-white', 'codex-light', 'ayu-light', 'catppuccin-latte', 'everforest-light', 'flexoki-light',
      'gruvbox-light', 'kanagawa-lotus', 'one-light', 'rose-pine-dawn', 'solarized-light', 'tokyo-night-day',
      'github-light', 'github-light-default', 'github-light-high-contrast', 'gruvbox-light-hard',
      'gruvbox-light-medium', 'gruvbox-light-soft', 'horizon-bright', 'light-plus', 'material-theme-lighter',
      'min-light', 'night-owl-light', 'pierre-light', 'pierre-light-protanopia-deuteranopia', 'pierre-light-soft',
      'pierre-light-tritanopia', 'pierre-light-vibrant', 'slack-ochin', 'snazzy-light', 'vitesse-light',
    ],
    dark: [
      'poly-dark', 'poly-black', 'codex-dark', 'ayu-dark', 'ayu-mirage', 'catppuccin-mocha', 'dracula',
      'everforest-dark', 'flexoki-dark', 'gruvbox-dark', 'kanagawa', 'nord', 'one-dark', 'rose-pine',
      'solarized-dark', 'tokyo-night', 'andromeeda', 'catppuccin-frappe', 'catppuccin-macchiato',
      'dark-plus', 'dracula-soft', 'github-dark', 'github-dark-default', 'github-dark-dimmed',
      'github-dark-high-contrast', 'gruvbox-dark-hard', 'gruvbox-dark-medium', 'gruvbox-dark-soft', 'horizon',
      'houston', 'kanagawa-dragon', 'kanagawa-wave', 'laserwave', 'material-theme', 'material-theme-darker',
      'material-theme-ocean', 'material-theme-palenight', 'min-dark', 'minimax-dark', 'monokai', 'night-owl', 'one-dark-pro',
      'pierre-dark', 'pierre-dark-protanopia-deuteranopia', 'pierre-dark-soft', 'pierre-dark-tritanopia',
      'pierre-dark-vibrant', 'plastic', 'poimandres', 'red', 'rose-pine-moon', 'slack-dark', 'synthwave-84', 'vesper',
      'vitesse-black', 'vitesse-dark',
    ],
  };
  const PAGE = { light: 'poly:theme-light', dark: 'poly:theme-dark', codeFont: 'poly:code-font', codeFontSize: 'poly:code-font-size', snippets: 'poly:css-snippets' };
  const SNIPPET_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}\.css$/;
  const PAGE_PARAMS = new URLSearchParams(location.search);
  const PAGE_TOKEN = PAGE_PARAMS.get('token');
  const NO_SNIPPETS = PAGE_PARAMS.has('no-snippets');
  // Default code font (`styles.css`'s `--mono`), after a user-specified font, so that a name not on this Mac falls back.
  const MONO = 'ui-monospace, "SF Mono", Menlo, monospace';
  const root = document.documentElement;
  // A font size the person chose: whole or half pixels (`pages.js` `pixels`), so that 15.5 is kept and 15.3 is not.
  const half = value => Number.isFinite(value) && Math.round(value * 2) === value * 2;
  const system = matchMedia('(prefers-color-scheme: dark)');
  const moreContrast = matchMedia('(prefers-contrast: more)');
  const lessMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const read = key => { try { return localStorage.getItem(key); } catch { return null; } };
  const write = (key, value) => { try { localStorage.setItem(key, value); } catch { /* the choice holds until the page closes */ } };
  const remove = key => { try { localStorage.removeItem(key); } catch { /* ignore */ } };
  const stored = key => { try { return JSON.parse(read(key)); } catch { return null; } };
  const fail = detail => document.dispatchEvent(new CustomEvent('poly-appearance-error', { detail }));
  // "graphite" and `poly:theme`: Dark and a palette chosen before 0.2.0, which stand until chosen again.
  const choiceOf = value => (value === 'graphite' ? 'dark' : value === 'dark' || value === 'light' ? value : 'system');
  const linked = new Set(['poly-light', 'poly-dark']);
  let painting = 0;
  function sheet(id, then) {
    if (linked.has(id)) return then();
    const href = `final-settings/themes/${id}.css`;
    if (document.currentScript && document.readyState === 'loading') {
      document.write(`<link rel="stylesheet" href="${href}">`);
      linked.add(id);
      return then();
    }
    const link = Object.assign(document.createElement('link'), { rel: 'stylesheet', href });
    link.onload = () => { linked.add(id); then(); };
    link.onerror = () => { link.remove(); fail(`The theme ${id} could not be loaded.`); };
    // Keep theme sheets before user CSS snippets so snippets always win the cascade.
    const firstSnippet = document.head.querySelector('link[data-poly-snippet]');
    if (firstSnippet) document.head.insertBefore(link, firstSnippet);
    else document.head.append(link);
  }
  function snippetHref(name, stamp) {
    const base = `/api/appearance/snippets/${encodeURIComponent(name)}`;
    const params = new URLSearchParams();
    if (PAGE_TOKEN) params.set('token', PAGE_TOKEN);
    if (stamp) params.set('v', String(stamp));
    const q = params.toString();
    return q ? `${base}?${q}` : base;
  }
  // Keep lazily appended app stylesheets (`rich.css`, `session.css`, `pages.css`, etc.) before user CSS snippets
  // without touching already-loaded snippet `<link>` elements.
  let headObserver = null;
  function watchHead() {
    if (headObserver) return;
    headObserver = new MutationObserver(records => {
      const firstSnippet = document.head.querySelector('link[data-poly-snippet]');
      if (!firstSnippet) return;
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (!(node instanceof Element) || node.matches('link[data-poly-snippet]')) continue;
          if (!node.matches('link[rel="stylesheet"], style')) continue;
          if (firstSnippet.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) {
            document.head.insertBefore(node, firstSnippet);
          }
        }
      }
    });
    headObserver.observe(document.head, { childList: true });
  }
  let snippetSeq = 0;
  function syncSnippets({ reload = false } = {}) {
    watchHead();
    const raw = NO_SNIPPETS ? [] : stored(PAGE.snippets);
    const wanted = Array.isArray(raw) ? [...new Set(raw.filter(name => typeof name === 'string' && SNIPPET_NAME.test(name)))] : [];
    const existing = new Map();
    for (const node of document.head.querySelectorAll('link[data-poly-snippet]')) {
      const name = node.dataset.polySnippet;
      if (!existing.has(name)) existing.set(name, []);
      existing.get(name).push(node);
    }
    const stamp = reload ? `${Date.now()}-${++snippetSeq}` : '';
    for (const [name, nodes] of existing) {
      if (!wanted.includes(name)) for (const node of nodes) node.remove();
    }
    for (const name of wanted) {
      const current = existing.get(name) || [];
      // Keep unchanged snippets in place so WebKit does not re-parse them on unrelated toggles.
      if (current.length && !reload) continue;
      const next = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: snippetHref(name, stamp) });
      next.dataset.polySnippet = name;
      if (current.length) {
        // Swap after load so reloading a snippet never flashes unstyled content.
        const removeOld = () => { for (const old of current) old.remove(); };
        next.onload = removeOld;
        next.onerror = () => { next.remove(); removeOld(); };
        document.head.append(next);
      } else {
        next.onerror = () => next.remove();
        document.head.append(next);
      }
    }
  }
  let lastNativeAppearance = '';
  function syncNativeAppearance() {
    if (document.readyState === 'loading') return;
    const translucent = stored('poly:translucent-sidebar') === true;
    const choice = root.dataset.themeChoice || choiceOf(read(KEY));
    const theme = root.dataset.theme || (choice === 'system' ? (system.matches ? 'dark' : 'light') : choice);
    const key = `${translucent}:${choice}:${theme}`;
    if (key === lastNativeAppearance) return;
    lastNativeAppearance = key;
    window.webkit?.messageHandlers?.appearance?.postMessage({ translucent, choice, theme }).catch(error => {
      lastNativeAppearance = '';
      root.dataset.translucentSidebar = 'false';
      fail(error.message);
    });
  }
  function paint(value) {
    const choice = choiceOf(value);
    const mode = choice === 'system' ? (system.matches ? 'dark' : 'light') : choice;
    const rawTheme = stored(PAGE[mode]) || stored('poly:theme');
    const palette = THEMES[mode].includes(rawTheme) ? rawTheme : THEMES[mode][0];
    const ticket = ++painting;
    sheet(palette, () => {
      if (ticket !== painting) return;
      // Each is written only when it changes: the page hears a change of `data-theme` or `data-palette` (`core.js`).
      const set = (name, value) => { if (root.dataset[name] !== value) root.dataset[name] = value; };
      set('themeChoice', choice);
      set('theme', mode);
      set('palette', palette);
      customColors(mode);
      syncNativeAppearance();
    });
  }
  // Parse a CSS colour (`#rgb`/`#rrggbb`, `rgb(...)`, `color(srgb ...)`, `color(display-p3 ...)`) to sRGB in [0, 1].
  function parseRgb(raw) {
    if (!raw) return null;
    const v = raw.trim();
    const hex = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(v);
    if (hex) {
      let h = hex[1];
      if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
      return [parseInt(h.slice(0, 2), 16) / 255, parseInt(h.slice(2, 4), 16) / 255, parseInt(h.slice(4, 6), 16) / 255];
    }
    const rgb = /^rgba?\(\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)/i.exec(v);
    if (rgb) return [Number(rgb[1]) / 255, Number(rgb[2]) / 255, Number(rgb[3]) / 255];
    const srgb = /^color\(\s*srgb\s+([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)/i.exec(v);
    if (srgb) return [Number(srgb[1]), Number(srgb[2]), Number(srgb[3])];
    const p3 = /^color\(\s*display-p3\s+([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)/i.exec(v);
    if (p3) {
      const lin = p3.slice(1, 4).map(Number).map(c => (c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4));
      return [
        1.2249401 * lin[0] - .2249404 * lin[1],
        -.0420569 * lin[0] + 1.0420571 * lin[1],
        -.0196376 * lin[0] - .0786361 * lin[1] + 1.0982735 * lin[2],
      ].map(c => Math.min(1, Math.max(0, c))).map(c => (c <= .0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - .055));
    }
    return null;
  }
  const luminance = rgb => {
    const [r, g, b] = rgb.map(c => (c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4));
    return r * .2126 + g * .7152 + b * .0722;
  };
  const contrastRatio = (a, b) => {
    const [l1, l2] = [luminance(a), luminance(b)];
    return (Math.max(l1, l2) + .05) / (Math.min(l1, l2) + .05);
  };
  const mixRgb = (bg, text, pct) => {
    const t = pct / 100;
    return [bg[0] + (text[0] - bg[0]) * t, bg[1] + (text[1] - bg[1]) * t, bg[2] + (text[2] - bg[2]) * t];
  };
  const quantize8 = rgb => rgb.map(c => Math.round(Math.min(1, Math.max(0, c)) * 255) / 255);
  function tokenRgb(name, override) {
    if (override) return parseRgb(override);
    const raw = getComputedStyle(root).getPropertyValue(name).trim();
    const direct = parseRgb(raw);
    if (direct || !raw || !document.body) return direct;
    const probe = document.createElement('span');
    probe.hidden = true;
    probe.style.color = raw;
    document.body.append(probe);
    const resolved = parseRgb(getComputedStyle(probe).color);
    probe.remove();
    return resolved;
  }
  // Raise the mix share toward `--text` until `--muted`/`--faint` reaches WCAG AA (4.5:1) on both `--bg` and
  // `--sidebar` (or 100% if even full `--text` falls short on a custom surface/ink pair).
  function mutedMixPct(basePct, bg, sidebar, text) {
    if (!bg || !text) return basePct;
    const grounds = sidebar ? [bg, sidebar] : [bg];
    const ok = pct => {
      const exact = mixRgb(bg, text, pct);
      const rounded = quantize8(exact);
      return grounds.every(ground => contrastRatio(exact, ground) >= 4.5 && contrastRatio(rounded, ground) >= 4.5);
    };
    if (ok(basePct)) return basePct;
    if (!ok(100)) return 100;
    let lo = basePct;
    let hi = 100;
    for (let i = 0; i < 16; i += 1) {
      const mid = (lo + hi) / 2;
      if (ok(mid)) hi = mid; else lo = mid;
    }
    let out = Math.min(100, Math.ceil(hi * 10) / 10);
    while (out < 100 && !ok(out)) out = Math.min(100, Math.round((out + .1) * 10) / 10);
    return out;
  }
  function customColors(mode) {
    const colors = stored(`poly:colors-${mode}`) || {};
    const tokens = ['bg', 'sidebar', 'panel-bg', 'overlay-bg', 'surface-raised', 'surface-input', 'surface-strong', 'bubble-bg', 'code-bg',
      'text', 'text-strong', 'syntax-text', 'accent', 'accent-strong', 'focus', 'on-accent', 'muted', 'faint', 'border', 'border-strong', 'input-border'];
    for (const key of tokens) root.style.removeProperty(`--${key}`);
    const put = (key, value) => root.style.setProperty(`--${key}`, value);
    const valid = value => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);
    const surface = valid(colors.surface) ? colors.surface : null;
    const ink = valid(colors.ink) ? colors.ink : null;
    if (surface) {
      for (const key of ['bg', 'sidebar', 'panel-bg', 'code-bg']) put(key, surface);
      for (const key of ['overlay-bg', 'surface-raised', 'surface-input']) put(key, 'color-mix(in srgb, var(--bg), var(--text) 6%)');
      for (const key of ['surface-strong', 'bubble-bg']) put(key, 'color-mix(in srgb, var(--bg), var(--text) 12%)');
    }
    if (ink) for (const key of ['text', 'text-strong', 'syntax-text']) put(key, ink);
    if (valid(colors.accent)) {
      for (const key of ['accent', 'accent-strong', 'focus']) put(key, colors.accent);
      put('on-accent', luminance(parseRgb(colors.accent)) > .179 ? '#000000' : '#ffffff');
    }
    const bgRgb = tokenRgb('--bg', surface);
    const sidebarRgb = tokenRgb('--sidebar', surface);
    const textRgb = tokenRgb('--text', ink);
    if (typeof colors.contrast === 'number' && colors.contrast >= 0 && colors.contrast <= 100) {
      const pct = mutedMixPct(55 + colors.contrast * .45, bgRgb, sidebarRgb, textRgb);
      for (const key of ['muted', 'faint']) put(key, `color-mix(in srgb, var(--bg), var(--text) ${pct}%)`);
      // The person's lines are written on the root, over every sheet, where Increase contrast's own blocks cannot reach
      // them; with it on, each is drawn at the stronger of theirs and its floor (`MORE_FLOOR`).
      const line = 10 + colors.contrast * .6;
      const floor = moreWanted() ? MORE_FLOOR[mode] || MORE_FLOOR.dark : { border: 0, edge: 0 };
      put('border', `color-mix(in srgb, var(--bg), var(--text) ${Math.max(line, floor.border)}%)`);
      for (const key of ['border-strong', 'input-border']) put(key, `color-mix(in srgb, var(--bg), var(--text) ${Math.max(line, floor.edge)}%)`);
    } else if ((surface || ink) && bgRgb && textRgb) {
      // When custom surface or ink overrides make the theme's own muted colour fall below 4.5:1, derive readable muted text.
      const currentMuted = tokenRgb('--muted', null);
      const grounds = sidebarRgb ? [bgRgb, sidebarRgb] : [bgRgb];
      if (!currentMuted || !grounds.every(ground => contrastRatio(currentMuted, ground) >= 4.5)) {
        const pct = mutedMixPct(77.5, bgRgb, sidebarRgb, textRgb);
        for (const key of ['muted', 'faint']) put(key, `color-mix(in srgb, var(--bg), var(--text) ${pct}%)`);
      }
    }
  }
  // Increase contrast over the Colors dialog's Contrast: the share of the text mixed into the page that draws a line at
  // Increase contrast's 1.5:1 (`--border`) and 2:1 (`--border-strong`, `--input-border`) on the page, the sidebar and a
  // raised surface of every theme of the mode, the least that holds for all of them (`npm run check:tokens` holds them).
  const MORE_FLOOR = { light: { border: 34, edge: 48 }, dark: { border: 27, edge: 38 } };
  // Code font and size on the root; '' and no size restore the defaults (`--mono`, 13 px).
  function code() {
    const font = String(stored(PAGE.codeFont) || '').trim();
    const size = Number(stored(PAGE.codeFontSize));
    // A name is quoted as one family; a list the user wrote (a comma or a quote in it) is taken as written.
    if (font) root.style.setProperty('--mono', `${/[,"']/.test(font) ? font : `"${font}"`}, ${MONO}`);
    else root.style.removeProperty('--mono');
    if (half(size) && size >= 10 && size <= 20) root.style.setProperty('--code-size', `${size}px`);
    else root.style.removeProperty('--code-size');
  }
  // Increase contrast: every theme's stronger lines (`[data-contrast="more"]`, styles.css and each theme's sheet). The
  // person's switch (Settings › Appearance, `poly:increase-contrast`) where they have set it; else the system's Increase
  // contrast, followed as it changes, as VS Code follows it by default (`window.autoDetectHighContrast`, on).
  function moreWanted() {
    const choice = stored('poly:increase-contrast');
    return typeof choice === 'boolean' ? choice : moreContrast.matches;
  }
  // The person's own line colours (`customColors`) follow it as it changes, so that it takes effect over them too.
  function contrast() {
    const more = moreWanted();
    const was = root.dataset.contrast === 'more';
    if (more) { if (!was) root.dataset.contrast = 'more'; } else if ('contrast' in root.dataset) delete root.dataset.contrast;
    if (more !== was && root.dataset.theme) customColors(root.dataset.theme);
  }
  function appearance() {
    motion();
    contrast();
    const translucent = stored('poly:translucent-sidebar') === true;
    root.dataset.translucentSidebar = String(translucent);
    syncNativeAppearance();
    // One-time migration from 0.3.18 `sidebar-agent-icon` toggle into unified `agent-marks`.
    if (read('poly:sidebar-agent-icon') !== null) {
      if (stored('poly:sidebar-agent-icon') === false) write('poly:agent-marks', JSON.stringify('none'));
      remove('poly:sidebar-agent-icon');
    }
    // Settings › Appearance › Mark agents by: Logo, Color (`styles.css`), Tag (chat-list pie), or None (hidden in chat lists).
    const marksChoice = stored('poly:agent-marks');
    root.dataset.agentMarks = marksChoice === 'color' || marksChoice === 'tag' || marksChoice === 'none' ? marksChoice : 'logo';
    // UI font size moves the whole scale (styles.css): captions two under the body, secondary text one under, the
    // headings one, two and four over; none under 12 px, whatever is chosen, in whole or half pixels. Chat font size sets
    // the conversation's reading text alone (`--text-reading`); none chosen, it stays the body's, which the scale sets.
    const size = Number(stored('poly:ui-font-size'));
    for (const [name, offset] of [['xs', -2], ['sm', -1], ['base', 0], ['md', 1], ['lg', 2], ['heading', 4]]) {
      if (half(size) && size >= 12 && size <= 24) root.style.setProperty(`--text-${name}`, `${Math.max(12, size + offset)}px`);
      else root.style.removeProperty(`--text-${name}`);
    }
    const chat = Number(stored('poly:chat-font-size'));
    if (half(chat) && chat >= 12 && chat <= 24) root.style.setProperty('--text-reading', `${chat}px`);
    else root.style.removeProperty('--text-reading');
    // A Markdown file's drawn page: its headings 2, 1.5 and 1.25 times the body, as GitHub's.
    for (const [name, times] of [['h1', 2], ['h2', 1.5], ['h3', 1.25]]) {
      if (half(size) && size >= 12 && size <= 24) root.style.setProperty(`--text-${name}`, `${size * times}px`);
      else root.style.removeProperty(`--text-${name}`);
    }
    // Apply chat content width, chat display style, and message jump rail visibility before first paint.
    const widthChoice = stored('poly:chat-width');
    root.dataset.chatWidth = widthChoice === 'wide' || widthChoice === 'full' ? widthChoice : 'standard';
    const styleChoice = stored('poly:chat-style');
    root.dataset.chatStyle = styleChoice === 'plain' || styleChoice === 'terminal' ? styleChoice : 'bubbles';
    root.dataset.jumpRail = stored('poly:show-message-rail') === false ? 'off' : 'on';
    root.dataset.statusBar = stored('poly:status-bar') === false ? 'hidden' : 'shown';
    for (const kind of ['ui', 'content']) {
      const font = stored(`poly:${kind}-font`);
      const property = kind === 'ui' ? '--font' : '--content-font';
      const trimmed = typeof font === 'string' ? font.trim() : '';
      if (trimmed) root.style.setProperty(property, `${/[,"']/.test(trimmed) ? trimmed : JSON.stringify(trimmed)}, system-ui, sans-serif`);
      else root.style.removeProperty(property);
    }
  }
  // Reuse the page's existing reduced-motion rules, including its slower spinners.
  // CSSOM changes their condition only; Off restores the normal authored animations.
  const motionRules = new Set();
  function motion() {
    const choice = stored('poly:reduce-motion');
    for (const sheet of document.styleSheets) {
      for (const rule of sheet.cssRules) {
        if (rule instanceof CSSMediaRule && rule.conditionText === '(prefers-reduced-motion: reduce)') motionRules.add(rule);
      }
    }
    for (const rule of motionRules) rule.media.mediaText = choice === 'on' ? 'all' : choice === 'off' ? 'not all' : '(prefers-reduced-motion: reduce)';
    // For what a script moves (`final-sidebar/glide.js`, an image's arrow keys).
    root.toggleAttribute('data-reduce-motion', choice === 'on' || (choice !== 'off' && lessMotion.matches));
  }
  const refreshColors = () => { if (root.dataset.theme) customColors(root.dataset.theme); };
  document.addEventListener('DOMContentLoaded', () => {
    appearance(); refreshColors(); syncSnippets();
    // A sheet linked later (a pane's) takes Reduce motion's choice as it loads.
    document.addEventListener('load', event => { if (event.target.localName === 'link') motion(); }, true);
  }, { once: true });
  window.addEventListener('load', refreshColors, { once: true });
  document.addEventListener('poly-snippets', event => syncSnippets(event.detail || {}));
  paint(read(KEY));
  code();
  appearance();
  if (document.readyState !== 'loading') syncSnippets();
  system.addEventListener('change', () => paint(read(KEY)));
  moreContrast.addEventListener('change', contrast);
  lessMotion.addEventListener('change', motion);
  window.addEventListener('storage', event => {
    appearance();
    if (event.key === KEY || event.key === PAGE.light || event.key === PAGE.dark || event.key?.startsWith('poly:colors-')) paint(read(KEY));
    if (event.key === PAGE.codeFont || event.key === PAGE.codeFontSize) code();
    if (event.key === PAGE.snippets) syncSnippets();
  });
  document.addEventListener('poly-theme', event => {
    const detail = event.detail;
    if (typeof detail === 'string') {
      write(KEY, choiceOf(detail));
    } else if (detail && typeof detail === 'object') {
      for (const mode of ['light', 'dark']) if (THEMES[mode].includes(detail[mode])) write(PAGE[mode], JSON.stringify(detail[mode]));
      if ('codeFont' in detail) write(PAGE.codeFont, JSON.stringify(String(detail.codeFont || '').trim()));
      if ('codeFontSize' in detail) write(PAGE.codeFontSize, JSON.stringify(detail.codeFontSize));
    }
    paint(read(KEY));
    code();
    appearance();
  });
})();
