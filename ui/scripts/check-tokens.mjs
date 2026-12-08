#!/usr/bin/env node
/**
 * The tokens' linter (`npm run check:tokens`): a static read of the style sheets, the theme sheets and the page's own
 * scripts. It checks what is written there, and only that:
 *  1. Each theme's tokens, as written (an alpha composited over the ground it is read against):
 *     - text: --fg and --fg-strong >= 4.5:1, and secondary text (--fg-muted, --fg-faint) >= 7:1, against --bg,
 *       --sidebar and --surface-raised; secondary text >= 4.5:1 on a selected row (--list-active); --link, --success,
 *       --warn and --danger >= 4.5:1; --accent >= 2.6:1 against --bg (preventing faint selection-color accents);
 *     - lines, against --bg, --sidebar and --surface-raised: by default --border >= 1.15:1, --border-strong and
 *       --input-border >= 1.4:1, keeping dividers subtle without disappearing: 1.15 matches classic dark-theme hairlines
 *       (VS Code Dark Modern's #2B2B2B is 1.16 on its editor), and 1.4 matches VS Code's input edges (Dark Modern 1.49,
 *       Light Modern 1.48 to 1.57). With Increase contrast (`[data-contrast="more"]`, each theme's own block) --border >=
 *       1.5:1 and the edges >= 2:1 for higher divider visibility; that block sets the three line tokens and nothing else.
 *  2. Every font size written in a first-party sheet (`font-size` and the `font` shorthand) is a --text-* token,
 *     --code-size, inherit, or a px/rem value of 12 px or more; em, %, calc() and the size keywords are refused, since
 *     their size cannot be read here. The --text-* tokens are 12 px or more. A size written in the page's own scripts
 *     (`font-size: Npx`, `fontSize: 'Npx'`) is 12 px or more (the vendored Mermaid bundle, `diagrams.js`, is left out:
 *     its floor is set where it draws, `diagram-frame.js`).
 *  3. No broken or orphaned theme between public/settings.js, public/theme.js and public/final-settings/themes/*.css;
 *     each theme's card in Settings › Appearance has its three colours with --card-accent on --card-bg >= 4.5:1
 *     (public/final-settings/theme-cards.css); and every first-party sheet's braces balance.
 *  4. 12 px only for compact captions: ages and times, counts, badges, ids and key caps (section 5 below says
 *     how a rule's selector is judged).
 * NOT checked: the page as drawn. An opacity, a colour mixed in a component's own rule (`color-mix(...)` outside the
 * tokens), a size set while the page runs, or text drawn on a ground other than the four above; those need the page
 * rendered in a browser, which this check does not start.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const PUBLIC_DIR = join(ROOT, 'public');
const THEMES_DIR = join(PUBLIC_DIR, 'final-settings', 'themes');
const UI_SRC_DIR = join(ROOT, 'ui', 'src');

// Every theme `settings.js` offers, light first.
const EXPECTED_THEMES = [
  'poly-light', 'poly-white', 'codex-light', 'ayu-light', 'catppuccin-latte', 'everforest-light', 'flexoki-light',
  'gruvbox-light', 'kanagawa-lotus', 'one-light', 'rose-pine-dawn', 'solarized-light', 'tokyo-night-day',
  'github-light', 'github-light-default', 'github-light-high-contrast', 'gruvbox-light-hard', 'gruvbox-light-medium',
  'gruvbox-light-soft', 'horizon-bright', 'light-plus', 'material-theme-lighter', 'min-light', 'night-owl-light',
  'pierre-light', 'pierre-light-protanopia-deuteranopia', 'pierre-light-soft', 'pierre-light-tritanopia',
  'pierre-light-vibrant', 'slack-ochin', 'snazzy-light', 'vitesse-light', 'poly-dark', 'poly-black', 'codex-dark',
  'ayu-dark', 'ayu-mirage', 'catppuccin-mocha', 'dracula', 'everforest-dark', 'flexoki-dark', 'gruvbox-dark',
  'kanagawa', 'nord', 'one-dark', 'rose-pine', 'solarized-dark', 'tokyo-night', 'andromeeda',
  'catppuccin-frappe', 'catppuccin-macchiato', 'dark-plus', 'dracula-soft', 'github-dark', 'github-dark-default',
  'github-dark-dimmed', 'github-dark-high-contrast', 'gruvbox-dark-hard', 'gruvbox-dark-medium', 'gruvbox-dark-soft',
  'horizon', 'houston', 'kanagawa-dragon', 'kanagawa-wave', 'laserwave', 'material-theme', 'material-theme-darker',
  'material-theme-ocean', 'material-theme-palenight', 'min-dark', 'monokai', 'night-owl', 'one-dark-pro',
  'pierre-dark', 'pierre-dark-protanopia-deuteranopia', 'pierre-dark-soft', 'pierre-dark-tritanopia',
  'pierre-dark-vibrant', 'plastic', 'poimandres', 'red', 'rose-pine-moon', 'slack-dark', 'synthwave-84', 'vesper',
  'vitesse-black', 'vitesse-dark',
];
const BASE_THEMES = new Set(['poly-dark', 'poly-light']);

function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

function parseBlocks(css) {
  const clean = stripComments(css);
  const blocks = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let match;
  while ((match = re.exec(clean))) {
    const selector = match[1].trim();
    const body = match[2];
    const props = {};
    for (const part of body.split(';')) {
      const idx = part.indexOf(':');
      if (idx === -1) continue;
      const name = part.slice(0, idx).trim();
      const value = part.slice(idx + 1).trim();
      if (name && value) props[name] = value;
    }
    blocks.push({ selector, props });
  }
  return blocks;
}

function resolveVar(name, tokens, depth = 0) {
  if (depth > 12) return null;
  let raw = tokens[name];
  if (!raw) return null;
  const varMatch = /^var\(\s*(--[a-z0-9-]+)(?:\s*,\s*([^)]+))?\s*\)$/i.exec(raw);
  if (varMatch) {
    const inner = resolveVar(varMatch[1], tokens, depth + 1);
    return inner ?? (varMatch[2] ? varMatch[2].trim() : null);
  }
  return raw;
}

/**
 * A colour as written in a theme, to its hex: a hex itself; `var(--x)`; `color-mix(in srgb, A, B p%)`, which mixes in
 * sRGB as written, as the browser does for `in srgb`; and `color(display-p3 r g b)`, converted to sRGB. Null where the
 * value is none of these.
 */
function resolveColor(value, tokens, depth = 0) {
  if (!value || depth > 12) return null;
  const v = value.trim();
  if (parseHexColor(v)) return v;
  const variable = /^var\(\s*(--[a-z0-9-]+)(?:\s*,\s*([^)]+))?\s*\)$/i.exec(v);
  if (variable) return resolveColor(tokens[variable[1]] ?? variable[2] ?? null, tokens, depth + 1);
  const p3 = /^color\(\s*display-p3\s+([0-9.]+)\s+([0-9.]+)\s+([0-9.]+)\s*\)$/i.exec(v);
  if (p3) {
    const lin = p3.slice(1, 4).map(Number).map(c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    const rgb = [
      1.2249401 * lin[0] - 0.2249404 * lin[1],
      -0.0420569 * lin[0] + 1.0420571 * lin[1],
      -0.0196376 * lin[0] - 0.0786361 * lin[1] + 1.0982735 * lin[2],
    ].map(c => Math.min(1, Math.max(0, c))).map(c => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055));
    return `#${rgb.map(c => Math.round(c * 255).toString(16).padStart(2, '0')).join('')}`;
  }
  const mix = /^color-mix\(\s*in\s+srgb\s*,\s*(.+?)\s*,\s*(.+?)\s*\)$/i.exec(v);
  if (mix) {
    const part = text => {
      const share = /^(.*?)\s+([0-9.]+)%$/.exec(text.trim());
      return share ? { color: share[1], share: Number(share[2]) / 100 } : { color: text.trim(), share: null };
    };
    const [a, b] = [part(mix[1]), part(mix[2])];
    const shareB = b.share ?? (a.share !== null ? 1 - a.share : 0.5);
    const shareA = a.share ?? 1 - shareB;
    const [ca, cb] = [parseHexColor(resolveColor(a.color, tokens, depth + 1)), parseHexColor(resolveColor(b.color, tokens, depth + 1))];
    if (!ca || !cb) return null;
    const total = shareA + shareB;
    const out = ['r', 'g', 'b', 'a'].map(key => (ca[key] * shareA + cb[key] * shareB) / total);
    return `#${out.slice(0, 3).map(c => Math.round(c).toString(16).padStart(2, '0')).join('')}${out[3] < 1 ? Math.round(out[3] * 255).toString(16).padStart(2, '0') : ''}`;
  }
  return null;
}

function parseHexColor(value) {
  if (!value || typeof value !== 'string') return null;
  const trimmed = value.trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(trimmed);
  if (!hex) return null;
  let h = hex[1];
  if (h.length === 3 || h.length === 4) {
    h = [...h].map(ch => ch + ch).join('');
  }
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
  return { r, g, b, a };
}

function compositeOver(fg, bg) {
  if (fg.a >= 1) return { r: fg.r, g: fg.g, b: fg.b, a: 1 };
  const a = fg.a;
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1,
  };
}

function relativeLuminance({ r, g, b }) {
  const chan = c => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * chan(r) + 0.7152 * chan(g) + 0.0722 * chan(b);
}

function contrastRatio(fgHex, bgHex) {
  const bg = parseHexColor(bgHex);
  const fgRaw = parseHexColor(fgHex);
  if (!bg || !fgRaw) return null;
  const fg = compositeOver(fgRaw, bg);
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function walkFiles(dir, extensions, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      if (entry === 'node_modules' || entry === 'vendor' || entry === 'themes') continue;
      walkFiles(full, extensions, out);
    } else if (extensions.has(extname(entry))) {
      out.push(full);
    }
  }
  return out;
}

const errors = [];

// ---- 1. Parse base dark & light tokens from public/styles.css ------------------------------------------------------
const stylesCss = readFileSync(join(PUBLIC_DIR, 'styles.css'), 'utf8');
const styleBlocks = parseBlocks(stylesCss);

const sharedRoot = {};
const darkBase = {};
const lightBase = {};

const darkMore = {};
const lightMore = {};
for (const block of styleBlocks) {
  const sel = block.selector.replace(/\s+/g, ' ');
  // Increase contrast's blocks: Poly Light's names its mode; Poly Dark's is also the bare root's.
  if (sel.includes('[data-contrast="more"]')) {
    Object.assign(sel.includes('[data-theme="light"]') ? lightMore : darkMore, block.props);
  } else if (sel === ':root') {
    Object.assign(sharedRoot, block.props);
  } else if (sel.includes(':root[data-theme="dark"]')) {
    Object.assign(darkBase, block.props);
  } else if (sel.includes(':root[data-theme="light"]')) {
    Object.assign(lightBase, block.props);
  }
}

const LINES = ['--border', '--border-strong', '--input-border'];
// Each theme's tokens by default, and with Increase contrast: Poly's increased block over its base, then the theme's own
// blocks (its default block is matched by `:root:root[data-palette]`, one more class than Poly's base, and its
// increased block by one more again, so each wins over Poly's of its kind wherever the sheets are linked).
const themeMaps = new Map();
const moreMaps = new Map();
themeMaps.set('poly-dark', { ...sharedRoot, ...darkBase });
themeMaps.set('poly-light', { ...sharedRoot, ...lightBase });
moreMaps.set('poly-dark', { ...sharedRoot, ...darkBase, ...darkMore });
moreMaps.set('poly-light', { ...sharedRoot, ...lightBase, ...lightMore });
for (const [name, more] of [['styles.css dark', darkMore], ['styles.css light', lightMore]]) {
  for (const token of LINES) if (!more[token]) errors.push(`[contrast-more] ${name}: Increase contrast's block does not set ${token}`);
  for (const token of Object.keys(more)) if (!LINES.includes(token)) errors.push(`[contrast-more] ${name}: Increase contrast's block sets ${token}, not a line`);
}

// ---- 2. Verify theme CSS files & settings.js / theme.js theme lists ------------------------------------------------
const diskThemeFiles = readdirSync(THEMES_DIR)
  .filter(name => name.endsWith('.css'))
  .sort();
const diskThemeIds = diskThemeFiles.map(name => name.replace(/\.css$/, ''));

// A theme is drawn over the base of the mode it is offered in (`theme.js` sets the root's `data-theme`), whatever its
// sheet's `color-scheme` says; some light palettes omit `color-scheme`.
const lightIds = new Set((/light:\s*\[([\s\S]*?)\n\s*\],/.exec(readFileSync(join(PUBLIC_DIR, 'settings.js'), 'utf8'))?.[1] ?? '')
  .match(/\[\s*['"]([a-z0-9-]+)['"]/g)?.map(entry => entry.replace(/^\[\s*['"]/, '').replace(/['"]$/, '')) ?? []);
for (const id of diskThemeIds) {
  const css = readFileSync(join(THEMES_DIR, `${id}.css`), 'utf8');
  const blocks = parseBlocks(css);
  const paletteBlock = blocks.find(b => b.selector.includes(`data-palette="${id}"`) && !b.selector.includes('data-contrast'));
  const moreBlock = blocks.find(b => b.selector.includes(`data-palette="${id}"`) && b.selector.includes('[data-contrast="more"]'));
  if (!paletteBlock) {
    errors.push(`[theme-file] public/final-settings/themes/${id}.css missing [data-palette="${id}"] block`);
    continue;
  }
  if (!moreBlock) {
    errors.push(`[theme-file] public/final-settings/themes/${id}.css missing its Increase contrast block, [data-palette="${id}"][data-contrast="more"]`);
    continue;
  }
  for (const token of LINES) if (!moreBlock.props[token]) errors.push(`[contrast-more] ${id}: Increase contrast's block does not set ${token}`);
  for (const token of Object.keys(moreBlock.props)) if (!LINES.includes(token)) errors.push(`[contrast-more] ${id}: Increase contrast's block sets ${token}, not a line`);
  const scheme = lightIds.has(id) || paletteBlock.props['color-scheme'] === 'light' ? 'light' : 'dark';
  const base = scheme === 'light' ? lightBase : darkBase;
  themeMaps.set(id, { ...sharedRoot, ...base, ...paletteBlock.props });
  moreMaps.set(id, { ...sharedRoot, ...base, ...(scheme === 'light' ? lightMore : darkMore), ...paletteBlock.props, ...moreBlock.props });
}

// Parse THEMES from public/settings.js
const settingsJs = readFileSync(join(PUBLIC_DIR, 'settings.js'), 'utf8');
const settingsThemesMatch = /export const THEMES\s*=\s*\{([\s\S]*?)\};/.exec(settingsJs);
if (!settingsThemesMatch) {
  errors.push('[settings] Could not find `export const THEMES = { ... };` in public/settings.js');
} else {
  const block = settingsThemesMatch[1];
  const referenced = [...block.matchAll(/\[\s*['"]([a-z0-9-]+)['"]\s*,\s*['"][^'"]+['"]\s*\]/g)].map(m => m[1]);
  const pushed = [...settingsJs.matchAll(/THEMES\.(?:light|dark)\.push\(\[\s*['"]([a-z0-9-]+)['"]/g)].map(m => m[1]);
  const allReferenced = [...new Set([...referenced, ...pushed])];

  for (const id of allReferenced) {
    if (!BASE_THEMES.has(id) && !diskThemeIds.includes(id)) {
      errors.push(`[settings] Broken theme reference in public/settings.js: "${id}" has no CSS file`);
    }
  }
  for (const id of diskThemeIds) {
    if (!allReferenced.includes(id)) {
      errors.push(`[themes] Orphaned theme CSS file not in public/settings.js THEMES: "${id}"`);
    }
  }
  const expectedSet = new Set(EXPECTED_THEMES);
  for (const id of EXPECTED_THEMES) {
    if (!allReferenced.includes(id)) {
      errors.push(`[settings] Missing required theme in public/settings.js THEMES: "${id}"`);
    }
  }
  for (const id of allReferenced) {
    if (!expectedSet.has(id)) {
      errors.push(`[settings] Unexpected extra theme in public/settings.js THEMES: "${id}"`);
    }
  }
}

// Parse THEMES from public/theme.js to ensure head loader matches settings.js
const themeJs = readFileSync(join(PUBLIC_DIR, 'theme.js'), 'utf8');
const themeJsMatch = /const THEMES\s*=\s*\{([\s\S]*?)\};/.exec(themeJs);
if (!themeJsMatch) {
  errors.push('[theme.js] Could not find `const THEMES = { ... };` in public/theme.js');
} else {
  const ids = [...themeJsMatch[1].matchAll(/['"]([a-z0-9-]+)['"]/g)]
    .flatMap(m => m[1].split(/\s+/));
  const uniqueIds = [...new Set(ids)];
  for (const id of EXPECTED_THEMES) {
    if (!uniqueIds.includes(id)) {
      errors.push(`[theme.js] Missing required theme in public/theme.js THEMES: "${id}"`);
    }
  }
  for (const id of uniqueIds) {
    if (!EXPECTED_THEMES.includes(id)) {
      errors.push(`[theme.js] Unexpected extra theme in public/theme.js THEMES: "${id}"`);
    }
  }
}

// ---- 2b. Each theme's card in Settings › Appearance ------------------------------------------------------------------
// Verify each theme's swatch card (`final-settings/theme-cards.css`, `.theme-card[data-palette=<id>]`) defines all
// three colours (`--card-sidebar`, `--card-bg`, `--card-accent`) so theme menus never render a blank "Aa" glyph, and
// that `.theme-glyph.theme-card` meets WCAG AA (>= 4.5:1) for `--card-accent` on `--card-bg`.
const CARD_COLOURS = ['--card-sidebar', '--card-bg', '--card-accent'];
const cardBlocks = parseBlocks(readFileSync(join(PUBLIC_DIR, 'final-settings', 'theme-cards.css'), 'utf8'));
for (const id of EXPECTED_THEMES) {
  const card = cardBlocks.find(block => block.selector.split(',').some(one => one.trim() === `.theme-card[data-palette="${id}"]`));
  if (!card) { errors.push(`[theme-card] ${id}: no .theme-card[data-palette="${id}"] rule in public/final-settings/theme-cards.css`); continue; }
  for (const token of CARD_COLOURS) {
    if (!card.props[token]) errors.push(`[theme-card] ${id}: its card sets no ${token}`);
    else if (!parseHexColor(resolveColor(card.props[token], {}))) errors.push(`[theme-card] ${id}: its card's ${token} (${card.props[token]}) is not a colour`);
  }
  const cardBg = card.props['--card-bg'] ? resolveColor(card.props['--card-bg'], {}) : null;
  const cardAccent = card.props['--card-accent'] ? resolveColor(card.props['--card-accent'], {}) : null;
  if (cardBg && cardAccent) {
    const ratio = contrastRatio(cardAccent, cardBg);
    if (ratio === null) {
      errors.push(`[theme-card] ${id}: could not compute contrast for --card-accent (${card.props['--card-accent']}) on --card-bg (${card.props['--card-bg']})`);
    } else if (ratio < 4.5) {
      errors.push(`[theme-card] ${id}: --card-accent (${card.props['--card-accent']}) on --card-bg (${card.props['--card-bg']}) = ${ratio.toFixed(2)}:1 (min 4.5:1)`);
    }
  }
}

// ---- 3. Text and divider contrast across every theme --------------------------------------------------------------
// Secondary text is held to 7:1 (WCAG AAA) so muted labels stay crisp and never wash out into the background.
const GROUNDS = ['--bg', '--sidebar', '--surface-raised'];
const LINE_CHECKS = GROUNDS.flatMap(ground => [['--border', ground, 1.15], ['--border-strong', ground, 1.4], ['--input-border', ground, 1.4]]);
const MORE_CHECKS = GROUNDS.flatMap(ground => [['--border', ground, 1.5], ['--border-strong', ground, 2], ['--input-border', ground, 2]]);
const CONTRAST_CHECKS = [
  ...GROUNDS.flatMap(ground => [
    ['--fg', ground, 4.5],
    ['--fg-strong', ground, 4.5],
    ['--fg-muted', ground, 7],
    ['--fg-faint', ground, 7],
  ]),
  ...LINE_CHECKS,
  ['--fg-muted', '--list-active', 4.5],
  ['--fg-faint', '--list-active', 4.5],
  ['--link', '--bg', 4.5],
  // Guard against broken selection-background hexes (`1.15–2.34:1`) returning in `--accent`, while keeping intentional
  // brand accents (`pierre-light-vibrant` 2.62:1, `everforest-light` 2.69:1, `codex-light` 2.86:1).
  ['--accent', '--bg', 2.6],
  ['--success', '--bg', 4.5],
  ['--success', '--surface-raised', 4.5],
  ['--warn', '--bg', 4.5],
  ['--warn', '--surface-raised', 4.5],
  ['--danger', '--bg', 4.5],
  ['--danger', '--surface-raised', 4.5],
];

let checkedPairs = 0;
for (const [label, maps, checks] of [['contrast', themeMaps, CONTRAST_CHECKS], ['contrast-more', moreMaps, MORE_CHECKS]]) for (const id of EXPECTED_THEMES) {
  const tokens = maps.get(id);
  if (!tokens) {
    errors.push(`[${label}] Missing theme token map for "${id}"`);
    continue;
  }
  for (const [fgToken, bgToken, minRatio] of checks) {
    const fgVal = resolveColor(`var(${fgToken})`, tokens) ?? resolveVar(fgToken, tokens);
    const bgVal = resolveColor(`var(${bgToken})`, tokens) ?? resolveVar(bgToken, tokens);
    if (!fgVal || !bgVal) {
      errors.push(`[${label}] ${id}: missing token ${!fgVal ? fgToken : bgToken}`);
      continue;
    }
    const ratio = contrastRatio(fgVal, bgVal);
    checkedPairs += 1;
    if (ratio === null) {
      errors.push(`[${label}] ${id}: could not parse color for ${fgToken}=${fgVal} on ${bgToken}=${bgVal}`);
    } else if (ratio < minRatio) {
      errors.push(
        `[${label}] ${id}: ${fgToken} (${fgVal}) on ${bgToken} (${bgVal}) = ${ratio.toFixed(2)}:1 (min ${minRatio}:1)`,
      );
    }
  }
}

// Increase contrast over the Colors dialog's Contrast (`theme.js` `MORE_FLOOR`): a person's own lines are drawn at the
// stronger of theirs and a floor, a share of the text mixed into the page, which must reach Increase contrast's 1.5:1
// and 2:1 on every ground of every theme of its mode.
const floorMatch = /const MORE_FLOOR = \{ light: \{ border: (\d+), edge: (\d+) \}, dark: \{ border: (\d+), edge: (\d+) \} \};/.exec(themeJs);
if (!floorMatch) errors.push('[contrast-more] public/theme.js: `const MORE_FLOOR = { light: { border, edge }, dark: { border, edge } };` not found');
else {
  const floors = { light: { border: Number(floorMatch[1]), edge: Number(floorMatch[2]) }, dark: { border: Number(floorMatch[3]), edge: Number(floorMatch[4]) } };
  for (const id of EXPECTED_THEMES) {
    const tokens = themeMaps.get(id);
    if (!tokens) continue;
    const mode = lightIds.has(id) ? 'light' : 'dark';
    for (const [kind, min] of [['border', 1.5], ['edge', 2]]) {
      const line = resolveColor(`color-mix(in srgb, var(--bg), var(--text) ${floors[mode][kind]}%)`, tokens);
      for (const ground of GROUNDS) {
        const under = resolveColor(`var(${ground})`, tokens);
        const ratio = line && under ? contrastRatio(line, under) : null;
        checkedPairs += 1;
        if (ratio === null) errors.push(`[contrast-more] ${id}: MORE_FLOOR's ${kind} line could not be read on ${ground}`);
        else if (ratio < min) errors.push(`[contrast-more] ${id}: MORE_FLOOR.${mode}.${kind} (${floors[mode][kind]}% of the text) on ${ground} = ${ratio.toFixed(2)}:1 (min ${min}:1)`);
      }
    }
  }
}

// ---- 4. Font sizes: every one written is a token or 12 px or more ---------------------------------------------------
// The built bundle (public/ui) is ui/src's, read there; vendor/ is skipped by `walkFiles`.
const cssFiles = [...walkFiles(PUBLIC_DIR, new Set(['.css'])).filter(file => !file.startsWith(join(PUBLIC_DIR, 'ui'))),
  ...walkFiles(UI_SRC_DIR, new Set(['.css']))];
const jsFiles = [...walkFiles(PUBLIC_DIR, new Set(['.js'])).filter(file => !file.startsWith(join(PUBLIC_DIR, 'ui'))
  && !file.endsWith(join('final-conversation', 'diagrams.js'))), ...walkFiles(UI_SRC_DIR, new Set(['.ts', '.tsx']))];

// Every sheet whole: its braces balance, read outside comments and strings, and none closes a rule never opened. A rule
// left open swallows every rule after it, which a browser drops without a word.
for (const file of cssFiles) {
  const text = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, comment => comment.replace(/[^\n]/g, ' '));
  let depth = 0;
  let line = 1;
  let quote = null;
  const opened = [];
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '\n') line += 1;
    if (quote) { if (char === quote && text[i - 1] !== '\\') quote = null; continue; }
    if (char === '"' || char === '\'') { quote = char; continue; }
    if (char === '{') { depth += 1; opened.push(line); }
    if (char === '}') {
      depth -= 1;
      opened.pop();
      if (depth < 0) { errors.push(`[braces] ${relative(ROOT, file)}:${line}: a } that closes no rule`); depth = 0; }
    }
  }
  if (depth > 0) errors.push(`[braces] ${relative(ROOT, file)}: ${depth} rule${depth === 1 ? '' : 's'} never closed, the first opened at line ${opened[0]}`);
}

const pxOf = (value, unit) => (unit.toLowerCase() === 'rem' ? Number(value) * 16 : Number(value));
const SIZE_OK = /^(?:var\(\s*--(?:text-[a-z0-9-]+|code-size)\s*(?:,\s*[0-9.]+(?:px|rem))?\s*\)|inherit|initial|unset|revert)$/i;
// A size as written: a token or keyword is judged by SIZE_OK, a number by its px.
function judgeSize(size, where) {
  const value = size.replace(/\s*!important\s*$/i, '').trim();
  if (SIZE_OK.test(value)) {
    const fallback = /,\s*([0-9.]+)(px|rem)\s*\)$/i.exec(value);
    if (fallback && pxOf(fallback[1], fallback[2]) < 12) errors.push(`[font-floor] ${where}: ${value}: fallback under 12px`);
    return;
  }
  const number = /^([0-9]*\.?[0-9]+)(px|rem)$/i.exec(value);
  if (number) { if (pxOf(number[1], number[2]) < 12) errors.push(`[font-floor] ${where}: ${value} (${pxOf(number[1], number[2])}px) < 12px`); return; }
  errors.push(`[font-floor] ${where}: ${value}: not a --text-* token or a px/rem size, so its size cannot be checked`);
}
// The size in a `font` shorthand: the part before its family, after style, variant and weight, before any /line-height.
function shorthandSize(value) {
  if (/^(?:inherit|initial|unset|revert)$/i.test(value.trim())) return null;
  const parts = value.replace(/\s*\/\s*[^\s]+/, '').match(/var\([^)]*\)|[^\s,]+/g) || [];
  return parts.find(part => /^(?:[0-9]*\.?[0-9]+(?:px|rem|em|%)|var\(\s*--(?:text-[a-z0-9-]+|code-size)\b[^)]*\)|calc\(.*|(?:xx?-)?small|smaller|medium|larger|(?:xx?-)?large)$/i.test(part)) ?? `${value} (no size found)`;
}
let sizesChecked = 0;
for (const file of cssFiles) {
  const rel = relative(ROOT, file);
  const lines = stripComments(readFileSync(file, 'utf8')).split('\n');
  lines.forEach((line, index) => {
    for (const m of line.matchAll(/(?:^|[;{\s])font-size\s*:\s*([^;}]+)/gi)) { sizesChecked += 1; judgeSize(m[1], `${rel}:${index + 1}`); }
    for (const m of line.matchAll(/(?:^|[;{\s])font\s*:\s*([^;}]+)/gi)) {
      const size = shorthandSize(m[1]);
      if (size !== null) { sizesChecked += 1; judgeSize(size, `${rel}:${index + 1} (font)`); }
    }
    for (const m of line.matchAll(/--text-[a-z0-9-]+\s*:\s*([0-9]*\.?[0-9]+)(px|rem)\b/gi)) {
      if (pxOf(m[1], m[2]) < 12) errors.push(`[font-floor] ${rel}:${index + 1}: token ${m[0]} (${pxOf(m[1], m[2])}px) < 12px`);
    }
  });
}
for (const file of jsFiles) {
  const rel = relative(ROOT, file);
  readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
    for (const m of line.matchAll(/(?:font-size\s*:\s*|fontSize\s*:\s*['"`]?)([0-9]*\.?[0-9]+)(px|rem)/g)) {
      sizesChecked += 1;
      if (pxOf(m[1], m[2]) < 12) errors.push(`[font-floor] ${rel}:${index + 1}: ${m[0]} (${pxOf(m[1], m[2])}px) < 12px`);
    }
  });
}

// ---- 5. 12 px only for compact caption kinds -------------------------------------------------------------------------
// 12 px is reserved for ages and times, counts, badges, ids and key caps; every other secondary text is 13, a row's text
// 14 (`styles.css`, the type scale). Each rule that sets 12 px (`--text-xs`, 12px, .75rem) is judged by its subject, the
// last compound of each of its selectors (CSS nesting followed, commas split outside brackets): allowed where one of
// its class names has a word of CAPTION_WORDS or the element is `kbd` or `time`, or where CAPTION_CLASSES names the class
// and why. A 12 px in a script is judged by the selector it is keyed under on its line. PENDING_12 holds any temporary
// exceptions being migrated (to 13 px or onto the caption alone); an entry that no longer fails is an error, so the list
// only shrinks.
const CAPTION_WORDS = new Set(['age', 'time', 'date', 'stamp', 'count', 'number', 'badge', 'kbd', 'key', 'shortcut', 'hash', 'id', 'sha']);
const CAPTION_CLASSES = {
  'chat-pr': 'a pull request\'s number (#123), an id',
  'tag-chip': 'a tag drawn as a chip, a badge',
  'tag-label': 'a tag drawn as a chip on a row, a badge',
  'chat-state': 'a chat\'s state as a pill, a badge',
  'state-label': 'a chat\'s state as a pill, a badge',
  'wb-code': 'a file\'s Git status letter (M, A, D), a badge',
  'theme-glyph': 'the Aa specimen on a theme card, drawn to the card\'s scale',
  'question-recommended': 'the Recommended badge on a question\'s option',
  'usage-ring-inner': 'the percentage inside the usage ring, a number',
  'usage-pop-checked': 'when usage was read (Checked 8:08 PM), a time',
  'usage-foot-checked': 'when usage was read (Checked 8:08 PM), a time',
  'usage-window-reset': 'when a usage window resets (Fri 4:59 PM), a time',
};
const PENDING_12 = new Set([
]);
// A sheet's rules as { selectors, declaration, line }: comments blanked (lines kept), braces and semicolons read
// outside brackets and strings, nested selectors joined to their parents (`&` replaced, else a descendant).
function splitOutside(text, separator) {
  const parts = [];
  let depth = 0;
  let current = '';
  for (const char of text) {
    if (char === '(' || char === '[') depth += 1;
    if (char === ')' || char === ']') depth -= 1;
    if (char === separator && depth === 0) { parts.push(current.trim()); current = ''; } else current += char;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}
function declarations(css) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, comment => comment.replace(/[^\n]/g, ' '));
  const out = [];
  const stack = [];
  let buffer = '';
  let line = 1;
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '\n') line += 1;
    if (quote) { buffer += char; if (char === quote && text[i - 1] !== '\\') quote = null; continue; }
    if (char === '"' || char === '\'') { quote = char; buffer += char; continue; }
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (depth > 0) { buffer += char; continue; }
    if (char === '{') { stack.push(buffer.trim()); buffer = ''; } else if (char === '}' || char === ';') {
      if (buffer.trim()) out.push({ stack: stack.slice(), declaration: buffer.trim(), line });
      if (char === '}') stack.pop();
      buffer = '';
    } else buffer += char;
  }
  return out.map(({ stack: parents, declaration, line: at }) => {
    let selectors = [''];
    for (const part of parents) {
      if (part.startsWith('@')) continue;
      selectors = selectors.flatMap(parent => splitOutside(part, ',').map(own => (own.includes('&') ? own.replace(/&/g, parent) : `${parent} ${own}`).trim()));
    }
    return { selectors: selectors.filter(Boolean), declaration, line: at };
  });
}
// A selector's subject: its last compound, outside brackets, and that compound's element and class names.
function subjectOf(selector) {
  let depth = 0;
  let last = '';
  for (const char of selector) {
    if (char === '(' || char === '[') depth += 1;
    if (char === ')' || char === ']') depth -= 1;
    if (depth === 0 && /[\s>+~]/.test(char)) last = ''; else last += char;
  }
  const bare = last.replace(/::?[a-z-]+(\((?:[^()]|\([^()]*\))*\))?/gi, '');
  return { element: (/^[a-z][a-z0-9-]*/i.exec(bare) || [''])[0].toLowerCase(), classes: [...bare.matchAll(/\.([a-z0-9_-]+)/gi)].map(m => m[1]) };
}
const captionOk = ({ element, classes }) => element === 'kbd' || element === 'time'
  || classes.some(name => name in CAPTION_CLASSES || name.split('-').some(word => CAPTION_WORDS.has(word)));
const TWELVE = /var\(\s*--text-xs\s*\)|(?:^|[\s/])12px\b|(?:^|\s)0?\.75rem\b/i;
const pendingSeen = new Set();
let captionRules = 0;
const judgeTwelve = (rel, line, selector) => {
  const subject = subjectOf(selector);
  if (captionOk(subject)) { captionRules += 1; return; }
  const key = `${rel} .${subject.classes[0] || subject.element}`;
  if (PENDING_12.has(key)) { pendingSeen.add(key); return; }
  errors.push(`[font-12] ${rel}:${line}: ${selector} is 12 px; 12 px is for ages, times, counts, badges, ids and key caps only (13 for other secondary text, 14 for a row's text)`);
};
for (const file of cssFiles) {
  const rel = relative(ROOT, file);
  for (const { selectors, declaration, line } of declarations(readFileSync(file, 'utf8'))) {
    const m = /^(?:font-size|font)\s*:\s*(.+)$/is.exec(declaration);
    if (!m || !TWELVE.test(m[1])) continue;
    for (const selector of selectors) judgeTwelve(rel, line, selector);
  }
}
for (const file of jsFiles) {
  const rel = relative(ROOT, file);
  readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
    if (!/(?:font-size\s*:\s*|fontSize\s*:\s*['"`]?)12px|var\(--text-xs\)/.test(line)) return;
    const keyed = /['"`]([^'"`]+)['"`]\s*:\s*\{[^}]*(?:fontSize|font-size)/.exec(line);
    judgeTwelve(rel, index + 1, keyed ? keyed[1] : `(no selector on the line) ${line.trim().slice(0, 80)}`);
  });
}
for (const key of PENDING_12) if (!pendingSeen.has(key)) errors.push(`[font-12] PENDING_12 entry "${key}" no longer sets 12 px: delete it from the list`);

if (errors.length > 0) {
  console.error(`check:tokens FAILED (${errors.length} issue${errors.length === 1 ? '' : 's'}):`);
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log(
  `check:tokens OK: ${EXPECTED_THEMES.length} themes' tokens (${checkedPairs} pairs: text >= 4.5:1, secondary text >= 7:1, accent >= 2.6:1, lines >= 1.15:1 and 1.4:1, with Increase contrast >= 1.5:1 and 2:1); `
  + `${EXPECTED_THEMES.length} theme cards with their three colours (--card-accent on --card-bg >= 4.5:1); Increase contrast's floor over Colors' Contrast on every theme; ${cssFiles.length} sheets' braces balanced; `
  + `${sizesChecked} font sizes written in ${cssFiles.length} sheets and ${jsFiles.length} scripts >= 12px or a token; ${captionRules} 12 px selectors, each on a caption; ${pendingSeen.size} pending 12 px exceptions. The page as drawn is not checked.`,
);
