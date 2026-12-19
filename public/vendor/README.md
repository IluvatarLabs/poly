# Vendored page libraries

Copied in as their packages publish them, and loaded by the page with `import()` by relative path only when first
used. Each is MIT-licensed; its licence is beside it.

## `xterm/`: xterm.js, the terminal

| File | Package | Version | Licence |
|---|---|---|---|
| `xterm.mjs` | `@xterm/xterm`, `lib/xterm.mjs` | 6.0.0 | MIT, `xterm/LICENSE` |
| `xterm.css` | `@xterm/xterm`, `css/xterm.css` | 6.0.0 | MIT, `xterm/LICENSE` |
| `addon-webgl.mjs` | `@xterm/addon-webgl`, `lib/addon-webgl.mjs` | 0.19.0 | MIT, the xterm.js authors |
| `addon-fit.mjs` | `@xterm/addon-fit`, `lib/addon-fit.mjs` | 0.11.0 | MIT, the xterm.js authors |
| `addon-web-links.mjs` | `@xterm/addon-web-links`, `lib/addon-web-links.mjs` | 0.12.0 | MIT, the xterm.js authors |
| `addon-search.mjs` | `@xterm/addon-search`, `lib/addon-search.mjs` | 0.16.0 | MIT, the xterm.js authors |
| `addon-unicode11.mjs` | `@xterm/addon-unicode11`, `lib/addon-unicode11.mjs` | 0.9.0 | MIT, the xterm.js authors |

One local change to `addon-webgl.mjs` 0.19.0, upstream's own fix (xterm.js `7a6e724b`, issue #5818, in no stable
release yet): the renderer's cursor-blink manager is registered for disposal (`this._cursorBlinkStateManager=
this._register(new be)`). Without it, a terminal closed or parked while focused kept its 600 ms blink interval and a
frame request every tick for the page's life, and held the whole terminal and its WebGL renderer in memory.

The fit addon sizes a terminal to its panel, the web-links addon makes addresses in a shell's output clickable, and the
unicode11 addon provides Unicode 11 emoji and wide-character cell widths.

The search addon (`@xterm/addon-search@0.16.0`, compatible with xterm.js 6.0.0) provides find-in-terminal. Its marks
are xterm.js decorations (`src/DecorationManager.ts` in the package): a match's background is drawn by the renderer on
WebGL's canvas (the default renderer would write an inline `style` attribute, which the page's CSP refuses), and its
border is set through `element.style`, which the policy allows. The page turns on `allowProposedApi`, without which
xterm.js 6 refuses `registerDecoration`, and passes the colours as `#RRGGBB`, the format the addon requires
(`terminals.js`).

## `codemirror/`: CodeMirror 6, the editor

`codemirror.js` is one ES module, bundled once with esbuild 0.28.2 from `cm-entry.js`, by the command written at the
top of that file, run where these packages are installed (`npm install --save-exact` of each):

| Package | Version | Licence |
|---|---|---|
| `codemirror` | 6.0.2 | MIT, `codemirror/LICENSE` |
| `@codemirror/view`, `state`, `language`, `commands`, `search`, `autocomplete`, `lint` | 6.43.15, 6.7.6, 6.13.1, 6.11.1, 6.7.2, 6.20.4, 6.9.8 | MIT, Marijn Haverbeke and others |
| `@codemirror/lang-javascript`, `-json`, `-css`, `-sass`, `-less`, `-html`, `-xml`, `-markdown`, `-sql`, `-python`, `-rust`, `-cpp`, `-java`, `-go`, `-php`, `-yaml` | 6.2.5, 6.0.2, 6.3.1, 6.0.2, 6.0.2, 6.4.12, 6.1.0, 6.5.2, 6.10.0, 6.2.1, 6.0.2, 6.0.3, 6.0.2, 6.0.1, 6.0.2, 6.1.3 | MIT, the same |
| `@codemirror/legacy-modes` (shell, swift, toml, ruby, dockerfile, clike) | 6.5.5 | MIT, the same |
| `@lezer/common`, `lr`, `highlight` and the grammars the languages bring | 1.5.6, 1.4.12, 1.2.5 | MIT, the same |
| `style-mod`, `w3c-keyname`, `crelt`, `@marijn/find-cluster-break` | 4.1.5, 2.2.8, 1.0.7, 1.0.4 | MIT, Marijn Haverbeke |

