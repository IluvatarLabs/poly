// The file-tab editor: CodeMirror 6, loaded lazily the first time a file opens, with syntax highlighting, line numbers,
// in-file search, and go-to-line. Receives the page's CSP style nonce (`EditorView.cspNonce`) and uses the page's CSS
// tokens so it automatically tracks theme changes.

let library = null;
const load = () => {
  library ||= import('./vendor/codemirror/codemirror.js');
  library.catch(() => { library = null; });
  return library;
};

// The syntax modes, in the order the editor's footer lists them: what names each (a file's extension, or the whole name of
// one without, the first its id), its label, and its CodeMirror mode, a language package where there is one.
const legacy = mode => cm => cm.StreamLanguage.define(cm[mode]);
export const EDITOR_LANGUAGES = [
  ['', 'Plain text', () => []],
  ['md mdx markdown', 'Markdown', cm => cm.markdown()],
  ['ts mts cts', 'TypeScript', cm => cm.javascript({ typescript: true })],
  ['tsx', 'TSX', cm => cm.javascript({ typescript: true, jsx: true })],
  ['js mjs cjs jsx', 'JavaScript', cm => cm.javascript({ jsx: true })],
  ['py', 'Python', cm => cm.python()],
  ['json jsonc', 'JSON', cm => cm.json()],
  ['html htm vue svelte', 'HTML', cm => cm.html()],
  ['css', 'CSS', cm => cm.css()],
  ['scss', 'SCSS', cm => cm.sass()],
  ['sass', 'Sass', cm => cm.sass({ indented: true })],
  ['less', 'Less', cm => cm.less()],
  ['sh bash zsh makefile', 'Shell', legacy('shell')],
  ['swift', 'Swift', legacy('swift')],
  ['rs', 'Rust', cm => cm.rust()],
  ['go', 'Go', cm => cm.go()],
  ['yaml yml', 'YAML', cm => cm.yaml()],
  ['toml', 'TOML', legacy('toml')],
  ['xml svg plist', 'XML', cm => cm.xml()],
  ['sql', 'SQL', cm => cm.sql()],
  ['cpp c h cc cxx hpp hh', 'C / C++', cm => cm.cpp()],
  ['cs', 'C#', legacy('csharp')],
  ['java', 'Java', cm => cm.java()],
  ['kt kts', 'Kotlin', legacy('kotlin')],
  ['dart', 'Dart', legacy('dart')],
  ['rb', 'Ruby', legacy('ruby')],
  ['php', 'PHP', cm => cm.php()],
  ['dockerfile', 'Dockerfile', legacy('dockerFile')],
].map(([names, label, mode]) => ({ id: names.split(' ')[0], names: names.split(' '), label, mode }));
export function languageFor(path) {
  const name = String(path || '').split('/').pop().toLowerCase();
  const extension = name.slice(name.lastIndexOf('.') + 1);
  return EDITOR_LANGUAGES.find(item => item.names.includes(extension)) || EDITOR_LANGUAGES[0];
}

// Syntax token colours mapped to the page's CSS variables: keywords and tags share the keyword colour, comments are
// italicized, and unmapped tokens inherit the base code text colour.
function highlight(cm) {
  const t = cm.tags;
  return cm.HighlightStyle.define([
    { tag: [t.keyword, t.controlKeyword, t.operatorKeyword, t.definitionKeyword, t.moduleKeyword, t.modifier, t.self, t.tagName, t.heading], color: 'var(--syntax-keyword)' },
    { tag: [t.string, t.special(t.string), t.regexp, t.character, t.inserted], color: 'var(--syntax-string)' },
    { tag: [t.comment, t.lineComment, t.blockComment, t.docComment, t.meta], color: 'var(--syntax-comment)', fontStyle: 'italic' },
    { tag: [t.number, t.integer, t.float, t.bool, t.null, t.atom, t.unit], color: 'var(--syntax-number)' },
    { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName], color: 'var(--syntax-function)' },
    { tag: [t.propertyName, t.attributeName, t.labelName], color: 'var(--syntax-property)' },
    { tag: [t.heading, t.strong], fontWeight: '600' },
    { tag: [t.emphasis], fontStyle: 'italic' },
    { tag: [t.link, t.url], textDecoration: 'underline' },
    { tag: [t.deleted, t.invalid], color: 'var(--danger)' },
  ]);
}
// Base editor appearance: monospace code font (`--mono` and `--code-size`, 13 px default) with 1.54 line height (20 px at
// 13 px), using page surface and text tokens with no resting border.
function look(cm) {
  return cm.EditorView.theme({
    '&': { height: '100%', color: 'var(--syntax-text)', backgroundColor: 'var(--bg)', fontSize: 'var(--code-size, 13px)' },
    '&.cm-focused': { outline: 'none' },
    '.cm-scroller': { fontFamily: 'var(--mono)', lineHeight: '1.54' },
    '.cm-content': { caretColor: 'var(--fg)', padding: '8px 0' },
    '.cm-gutters': { backgroundColor: 'var(--bg)', color: 'var(--fg-faint)', border: 'none' },
    '.cm-lineNumbers .cm-gutterElement': { padding: '0 12px 0 16px' },
    '.cm-activeLine': { backgroundColor: 'var(--hover)' },
    '.cm-activeLineGutter': { backgroundColor: 'transparent', color: 'var(--fg-muted)' },
    '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--fg)' },
    '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': { backgroundColor: 'var(--selection)' },
    '.cm-selectionMatch': { backgroundColor: 'var(--hover)' },
    '.cm-searchMatch': { backgroundColor: 'var(--search-match)' },
    '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'var(--search-match-current)' },
    '.cm-panels': { backgroundColor: 'var(--bg-raised)', color: 'var(--fg)' },
    '.cm-panels.cm-panels-top': { borderBottom: '1px solid var(--border)' },
    '.cm-panels.cm-panels-bottom': { borderTop: '1px solid var(--border)' },
    '.cm-panel input, .cm-panel button, .cm-textfield, .cm-button': { fontFamily: 'var(--font)', fontSize: '13px' },
    '.cm-foldPlaceholder': { backgroundColor: 'var(--hover)', border: 'none', color: 'var(--fg-muted)' },
    '.cm-tooltip': { backgroundColor: 'var(--bg-raised)', border: '1px solid var(--border)', color: 'var(--fg)' },
  });
}

// Large-file thresholds (default 100 MB, scaling line count proportionally from 20 MB / 300,000 lines): large files
// open with expensive features disabled (no syntax highlighting, no syntax folding, no word wrap). `features()` enables
// them on demand.
const LARGE_LINES = 300 * 1000;
function isLarge(text, limit) {
  if (text.length > limit) return true;
  const maxLines = Math.max(LARGE_LINES, Math.round((limit / (20 * 1024 * 1024)) * LARGE_LINES));
  let lines = 1;
  for (let at = text.indexOf('\n'); at !== -1; at = text.indexOf('\n', at + 1)) if (++lines > maxLines) return true;
  return false;
}

// Line-level diff used by Compare (`final-files/pane.js`) and external reloads (`replace`): common prefix and suffix
// lines are trimmed first, then the remaining middle is matched by LCS (falling back to full replace past 4M cells).
export function lineDiff(a, b) {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const x = a.slice(start, endA), y = b.slice(start, endB);
  const rows = [];
  for (let i = 0; i < start; i++) rows.push({ kind: 'same', left: i + 1, right: i + 1, text: a[i] });
  if (x.length * y.length > 4e6) {
    x.forEach((text, i) => rows.push({ kind: 'del', left: start + i + 1, text }));
    y.forEach((text, j) => rows.push({ kind: 'add', right: start + j + 1, text }));
  } else {
    const n = x.length, m = y.length;
    const table = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) table[i][j] = x[i] === y[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    let i = 0, j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && x[i] === y[j]) { rows.push({ kind: 'same', left: start + i + 1, right: start + j + 1, text: x[i] }); i++; j++; }
      else if (i < n && (j >= m || table[i + 1][j] >= table[i][j + 1])) { rows.push({ kind: 'del', left: start + i + 1, text: x[i] }); i++; }
      else { rows.push({ kind: 'add', right: start + j + 1, text: y[j] }); j++; }
    }
  }
  for (let k = 0; k < a.length - endA; k++) rows.push({ kind: 'same', left: endA + k + 1, right: endB + k + 1, text: a[endA + k] });
  return rows;
}

/**
 * Mounts an editor in `parent` holding `text`. `onChange` runs after each edit, `onSave` on ⌘S. Inside the editor ⌘L
 * jumps to a line and ⌘F, ⌘G, and ⌘⇧G search in the file; the editor consumes these and Esc so they do not bubble to
 * page-level shortcuts. Files of any size are editable and savable unless `readOnly` is set.
 */
export async function createEditor(parent, { text, path = '', nonce, onChange, onSave, onSaveAs, onMention, wrap = false, readOnly = false, largeBytes }) {
  const cm = await load();
  const own = (run) => view => { run(view); return true; };
  // Main selection's line range and text for "Add selection to message"; null when nothing is selected.
  const selected = view => {
    const range = view.state.selection.main;
    if (range.empty) return null;
    const doc = view.state.doc;
    // A selection that ends at the start of a line ends on the line before it, as an editor's line count reads it.
    const last = doc.lineAt(range.to > range.from && doc.lineAt(range.to).from === range.to ? range.to - 1 : range.to).number;
    return { from: doc.lineAt(range.from).number, to: last, text: doc.sliceString(range.from, range.to) };
  };
  const keys = cm.Prec.highest(cm.keymap.of([
    { key: 'Mod-l', run: cm.gotoLine, preventDefault: true, stopPropagation: true },
    // ⌥K: insert the current selection into the composer message as a file path and line range reference.
    { key: 'Alt-k', run: view => { const range = selected(view); if (!range) return false; onMention(range); return true; }, preventDefault: true, stopPropagation: true },
    { key: 'Mod-f', run: cm.openSearchPanel, preventDefault: true, stopPropagation: true },
    { key: 'Mod-g', run: cm.findNext, shift: cm.findPrevious, preventDefault: true, stopPropagation: true },
    { key: 'Mod-s', run: own(() => onSave()), shift: own(() => onSaveAs()), preventDefault: true, stopPropagation: true },
  ]));
  let quiet = false;
  let large = isLarge(text, largeBytes);
  let wrapped = wrap;
  // The name the language is read from: the file's, or an untitled document's / picked syntax mode (`setPath`).
  let named = String(path || '');
  let previewing = false;
  const wrapping = new cm.Compartment();
  const locked = new cm.Compartment();
  // Markdown Preview reuses this same editor over the live document text, swapping syntax/styling extensions for
  // `final-files/markdown-preview.js`.
  const languageSlot = new cm.Compartment(), previewSlot = new cm.Compartment();
  // Preserve the file's original line endings on write: CodeMirror splits "\n", "\r\n", and "\r" without storing
  // separators (`EditorState.lineSeparator` unset), so unchanged text writes back verbatim and edited lines rejoin with
  // CRLF if the original contained any, CR if it used only CR, and LF otherwise.
  let read = text;
  // Where the reader is in the file (below).
  let place = null;
  const file = () => {
    const now = view.state.doc.toString();
    if (now === read.replace(/\r\n?/g, '\n')) return read;
    return read.includes('\r\n') ? now.replaceAll('\n', '\r\n') : read.includes('\r') ? now.replaceAll('\n', '\r') : now;
  };
  const view = new cm.EditorView({
    parent,
    state: cm.EditorState.create({
      doc: text,
      extensions: [
        cm.basicSetup,
        wrapping.of(wrap && !large ? cm.EditorView.lineWrapping : []),
        cm.EditorView.cspNonce.of(nonce || ''),
        // Shown and selected, never changed (a file read in an encoding Poly does not write, `final-files/pane.js`).
        locked.of(cm.EditorState.readOnly.of(readOnly)),
        keys,
        languageSlot.of(large ? [] : languageFor(named).mode(cm)),
        previewSlot.of([]),
        cm.syntaxHighlighting(highlight(cm)),
        look(cm),
        // A change of the text carries the reader's place through it (below), the person's edit and a read from disk
        // (`replace`, `quiet`) alike, which changes only the lines that differ; only the person's edit edits the file.
        cm.EditorView.updateListener.of(update => {
          if (!update.docChanged) return;
          if (place) place.snapshot = place.snapshot.map(update.changes);
          if (!quiet) onChange();
        }),
      ],
    }),
  });
  view.dom.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) event.stopPropagation();
  });
  // Its place is the editor's own to keep (the panes put back no pixels of it: core.js `putScrollsBack`), as CodeMirror
  // keeps it (`scrollSnapshot`: the line of the file at the top of the view and how far its top is from the view's; VS
  // Code's editor keeps the first wrapped row in sight, `viewModelImpl.ts` `saveState`), read at each scroll while it
  // shows, or that it is at its end, and carried through each change of the text as CodeMirror carries a scroll target
  // through a change (the effect's `map`): an edit above the view that moves no line fires no scroll. CodeMirror holds
  // that line itself while it shows, through a change of width too; hidden behind another tab it finds no scroll area
  // (`viewState.scrollParent`) and holds nothing, so a wrapped file moved, resized, or wrapped again (Word wrap, which the
  // Files menu sets for every open file) while hidden showed again on other lines. It is put back after its tab moves
  // (`tab-moved`) and each time it shows again, as VS Code's editor keeps its view state as another tab takes its place
  // and restores it as the file shows again (`editorWithViewState.ts` `clearInput`, `textFileEditor.ts`
  // `restoreViewState`).
  const scroller = view.scrollDOM;
  scroller.dataset.keepsPlace = '';
  const atEnd = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 1;
  const keepPlace = () => {
    if (!scroller.clientHeight) return;
    place = { snapshot: view.scrollSnapshot(), end: atEnd(), left: scroller.scrollLeft };
  };
  scroller.addEventListener('scroll', keepPlace, { passive: true });
  // At its end once CodeMirror has measured the text in its new width or wrapping.
  let endSeq = 0;
  let jumpFrame = 0;
  const toEnd = left => {
    const seq = ++endSeq;
    view.requestMeasure({ read: () => null, write: () => { if (seq !== endSeq) return; scroller.scrollTop = scroller.scrollHeight; scroller.scrollLeft = left; } });
  };
  // At its end, at its end (`toEnd`); else the snapshot, which CodeMirror applies at its next measure.
  const putBack = () => {
    if (!place) return;
    const { snapshot, end, left } = place;
    if (end) toEnd(left);
    else view.dispatch({ effects: snapshot });
  };
  scroller.addEventListener('tab-moved', putBack);
  let hidden = false;
  const sized = new ResizeObserver(() => {
    if (!scroller.clientWidth) { hidden = true; return; }
    if (!hidden) return;
    hidden = false;
    putBack();
  });
  sized.observe(scroller);
  // Whether its lines wrap: Word wrap, never for a large file, or the preview's own (`markdown-preview.js` `livePreview`).
  const wraps = () => previewing || (wrapped && !large);
  // Its wrapping changed while it shows (Word wrap, a large file's features turned on): every line is laid out again,
  // and CodeMirror left a reader in the lower part of the file 1 to 151 lines off (measured, both engines).
  // The place is read before the change and put back with it, as VS Code's editor captures the first row in sight, by
  // its first character and how far above the view's top it starts, before it applies a new wrapping, and recovers that
  // row after (`viewModelImpl.ts` `_onConfigurationChanged`: `_captureStableViewport`, `recoverViewportStart`). Rows are
  // one line height apart, and turning wrapping on or off keeps each line's first character on its first row, so that row
  // is the top line's first, at the offset into the row in sight. CodeMirror scrolls to the first character's box, which
  // sits below its row's top (`glyph`, 2 px measured). A reader at the end stays at the end, as `putBack` keeps one.
  // Hidden, it has no scroll to read: the place kept is put back as it shows again (`putBack`).
  const rewrap = (was, effects) => {
    if (was === wraps() || !scroller.clientHeight) { view.dispatch({ effects }); return; }
    if (atEnd()) { const left = scroller.scrollLeft; view.dispatch({ effects }); toEnd(left); return; }
    const top = scroller.getBoundingClientRect().top - view.documentTop;
    const line = view.lineBlockAtHeight(top);
    const into = (top - line.top) % view.defaultLineHeight;
    const glyph = (view.coordsAtPos(line.from, 1)?.top ?? view.documentTop + line.top) - view.documentTop - line.top;
    view.dispatch({ effects: [...effects, cm.EditorView.scrollIntoView(line.from, { y: 'start', yMargin: glyph - into })] });
  };
  // A jump to a line is the reader's new place: any pending scroll restoration (`sized`, `toEnd`) is dropped, so that one
  // made while hidden (`openFile` before the tab shows, or exiting Git blame) is not undone by the old place. After
  // CodeMirror's measure frame the place is kept, even where the line was in sight already and fired no scroll.
  const jumpTo = (number, spec) => {
    place = null;
    hidden = false;
    endSeq += 1;
    cancelAnimationFrame(jumpFrame);
    const { doc } = view.state;
    view.dispatch(spec(doc.line(Math.min(Math.max(1, Math.floor(number)), doc.lines))));
    jumpFrame = requestAnimationFrame(() => { jumpFrame = 0; if (!place) keepPlace(); });
  };
  return {
    text: file,
    // Word wrap as the person sets it; a large file stays unwrapped until its features are turned on, and then wraps as set.
    wrap: enabled => {
      const was = wraps();
      wrapped = enabled;
      rewrap(was, [wrapping.reconfigure(enabled && !large ? cm.EditorView.lineWrapping : [])]);
    },
    large: () => large,
    // Read-only again or editable again, as the file read last allows (`final-files/pane.js` `readOnlyOf`).
    readOnly: on => view.dispatch({ effects: locked.reconfigure(cm.EditorState.readOnly.of(Boolean(on))) }),
    features() {
      if (!large) return;
      const was = wraps();
      large = false;
      rewrap(was, [languageSlot.reconfigure(previewing ? [] : languageFor(named).mode(cm)), wrapping.reconfigure(wrapped ? cm.EditorView.lineWrapping : [])]);
    },
    // The preview's extensions in place of the file's language and look, or, with none, the source again; the text,
    // its history and its saves are the editor's own throughout.
    preview: extensions => {
      previewing = Boolean(extensions);
      view.dispatch({ effects: [languageSlot.reconfigure(extensions || large ? [] : languageFor(named).mode(cm)), previewSlot.reconfigure(extensions || [])] });
    },
    // Reconfigures syntax highlighting in place (footer syntax picker, rename, and Save As promotion) without losing
    // undo history or cursor position.
    setPath(next) {
      named = String(next || '');
      if (!large && !previewing) view.dispatch({ effects: languageSlot.reconfigure(languageFor(named).mode(cm)) });
    },
    lines: () => view.state.doc.lines,
    // The file as it is on disk now, put in as VS Code puts a file read again into its editor (`modelService.ts`
    // `updateModel`, `_computeEdits`): the lines it shares with the text shown at its start and at its end stay. Of the
    // lines between, those the two still share stay too (`lineDiff`), so that a file changed both above and below the
    // view keeps the lines in sight, and each run of lines that differ is replaced, all in one change. CodeMirror
    // carries the reader's place, the selection and the undo history through it as through an edit; the whole text
    // replaced lost the reader's place and left the cursor at the same offset in other text.
    replace(next) {
      read = next;
      const was = view.state.doc, now = view.state.toText(next);
      const most = Math.min(was.lines, now.lines);
      let head = 0, tail = 0;
      while (head < most && was.line(head + 1).text === now.line(head + 1).text) head += 1;
      if (head === was.lines && head === now.lines) return;
      while (tail < most - head && was.line(was.lines - tail).text === now.line(now.lines - tail).text) tail += 1;
      const between = (doc, last) => Array.from({ length: last - head }, (_, k) => doc.line(head + 1 + k).text);
      // Where line `n` starts; for the line after the last, one past the end, where its line break would be.
      const start = (doc, n) => (n > doc.lines ? doc.length + 1 : doc.line(n).from);
      // Lines `i` to `ii` (not `ii`) replaced by the new text's `j` to `jj`: whole lines, each with the line break after
      // it; at the end of the text, which has none, with the line break before them; all of it where no line is kept.
      const run = (i, ii, j, jj) => (ii <= was.lines ? { from: start(was, i), to: start(was, ii), insert: now.slice(start(now, j), start(now, jj)) }
        : i > 1 ? { from: start(was, i) - 1, to: was.length, insert: now.slice(start(now, j) - 1) }
        : { from: 0, to: was.length, insert: now });
      const changes = [];
      let i = head + 1, j = head + 1, i0 = i, j0 = j;
      for (const { kind } of lineDiff(between(was, was.lines - tail), between(now, now.lines - tail))) {
        if (kind === 'del') i += 1;
        else if (kind === 'add') j += 1;
        else {
          if (i > i0 || j > j0) changes.push(run(i0, i, j0, j));
          i += 1; j += 1; i0 = i; j0 = j;
        }
      }
      if (i > i0 || j > j0) changes.push(run(i0, i, j0, j));
      // Shown, the place goes with the change as its snapshot carried through it, which CodeMirror applies at its next
      // measure: its own keeping (the line at the view's top, carried through the change) is read again at each update
      // before that measure, against heights the change already moved, so the callers' next dispatch in the same task
      // (`readOnly`, `final-files/pane.js` `recheck`, `reload`) lost it by the height of the lines added above (measured
      // in the page, both engines). At its end it stays at its end, as `putBack` keeps one. Hidden, the place kept is
      // carried (the listener above).
      const set = view.state.changes(changes);
      const shown = Boolean(scroller.clientHeight), end = shown && atEnd(), left = scroller.scrollLeft;
      quiet = true;
      try { view.dispatch({ changes: set, effects: shown && !end ? [view.scrollSnapshot().map(set)] : [] }); }
      finally { quiet = false; }
      if (end) toEnd(left);
    },
    // Highlight and center the requested line.
    goto(number) {
      jumpTo(number, line => ({ selection: { anchor: line.from, head: line.to }, effects: cm.EditorView.scrollIntoView(line.from, { y: 'center' }) }));
      view.focus();
    },
    // The line at the top of the view; null while it does not show.
    topLine() {
      if (!scroller.clientHeight) return null;
      const block = view.lineBlockAtHeight(scroller.getBoundingClientRect().top - view.documentTop);
      return view.state.doc.lineAt(block.from).number;
    },
    // A Markdown file's drawn page left at a line (`final-files/pane.js` `view`): that line at the top; with `caret`, the caret at its start and the focus here (a double-click there).
    showLine(number, caret = false) {
      jumpTo(number, line => ({ ...(caret ? { selection: { anchor: line.from } } : {}), effects: cm.EditorView.scrollIntoView(line.from, { y: 'start' }) }));
      if (caret) view.focus();
    },
    gotoLine: () => cm.gotoLine(view),
    selection: () => selected(view),
    remeasure: () => view.requestMeasure(),
    focus: () => view.focus(),
    destroy: () => { cancelAnimationFrame(jumpFrame); endSeq += 1; sized.disconnect(); view.destroy(); },
  };
}
