// Live Markdown preview for CodeMirror 6: edits the file's underlying text directly while hiding Markdown syntax
// markers away from the active selection and rendering inline images, HTML entities, math (KaTeX), Mermaid diagrams,
// tables, fenced code blocks, and YAML front matter metadata. Typing always edits the raw Markdown directly with no
// lossy round-trip conversion. Lazy-loaded on the first Markdown file opened in Preview (`final-files/pane.js`
// `previewIn`) into the tab's CodeMirror editor (`editor.js`).
import * as cm from '../vendor/codemirror/codemirror.js';
// Marked's inline lexer parses raw HTML tags for open-tag tracking; reuses the page's bundled copy (`conversation.js`).
import '../final-conversation/marked.min.js';
// Shared reply math syntax so Markdown renders identically in Preview, Side by side, and conversation replies.
import { mathAt, mathCloses, mathOpens, renderDiagram, renderMath } from '../final-conversation/rich.js';

const { Decoration, WidgetType, ViewPlugin, StateField, StateEffect, EditorView, HighlightStyle, syntaxHighlighting, syntaxTree, tags: t } = cm;

// ---- Math: reply math syntax (`rich.js`, `mathAt`, `mathOpens`, `mathCloses`) parsed into tree nodes -----------------
const fenceName = (state, info) => state.sliceDoc(info.from, info.to).split(/\s+/, 1)[0].toLowerCase();
const math = {
  defineNodes: [{ name: 'MathBlock', block: true }, 'MathInline', 'MathContent'],
  parseBlock: [{
    name: 'MathBlock', before: 'FencedCode',
    parse(cx, line) {
      if (line.indent >= line.baseIndent + 4) return false;
      const open = mathOpens(line.text.slice(line.pos));
      if (open === null) return false;
      const from = cx.lineStart + line.pos, indent = line.baseIndent, content = [];
      const part = (start, text) => { if (text.trim()) content.push(cx.elt('MathContent', start, start + text.length)); };
      // The opener, `$$` or `\[`, is two characters.
      part(from + 2, open.text);
      let { closed } = open;
      while (!closed && cx.nextLine() && (line.text.trim() === '' || !(line.baseIndent < indent))) {
        const found = mathCloses(line.text.slice(line.basePos), open.close);
        part(cx.lineStart + line.basePos, found.text);
        ({ closed } = found);
      }
      if (closed) cx.nextLine();
      cx.addElement(cx.elt('MathBlock', from, cx.prevLineEnd(), content));
      return true;
    },
    endLeaf: (_, line) => line.indent < line.baseIndent + 4 && mathOpens(line.text.slice(line.pos)) !== null,
  }],
  parseInline: [{
    name: 'MathInline', before: 'Escape',
    parse(cx, next, pos) {
      if (next !== 36 && next !== 92) return -1;
      const found = mathAt(cx.slice(pos, cx.end));
      if (!found) return -1;
      // A `$$` that opens nothing stays text, its second dollar too.
      return found.text === undefined ? pos + found.raw.length : cx.addElement(cx.elt('MathInline', pos, pos + found.raw.length));
    },
  }],
};

// A widget's drawing changes its height after the editor measured it (KaTeX, Mermaid, a picture): measured again.
const measured = new WeakMap();
function remeasure(view, node) {
  const watch = new ResizeObserver(() => view.requestMeasure());
  watch.observe(node);
  measured.set(node, watch);
}
// `display`: drawn as display math; `block`: standing on lines of its own.
class MathWidget extends WidgetType {
  constructor(text, display, raw, end, block) { super(); Object.assign(this, { text, display, raw, end, block }); }
  eq(other) { return other.text === this.text && other.display === this.display && other.raw === this.raw && other.end === this.end && other.block === this.block; }
  toDOM(view) {
    const node = document.createElement(this.block ? 'div' : 'span');
    node.className = this.block ? 'wb-md-math wb-md-math-block' : 'wb-md-math';
    node.textContent = this.raw;
    // A click puts the caret in its source, which then shows.
    node.addEventListener('mousedown', event => {
      event.preventDefault();
      view.dispatch({ selection: { anchor: view.posAtDOM(node) + this.end } });
      view.focus();
    });
    renderMath(node, this.text, this.display);
    remeasure(view, node);
    return node;
  }
  destroy(node) { measured.get(node)?.disconnect(); }
}
// Each math range in the document as a widget; `$$`/`\[` blocks and `math`/`latex` fences render as blocks, matching
// conversation replies (`conversation.js`, `appendProse`).
function mathRanges(state) {
  const found = [];
  syntaxTree(state).iterate({ enter(node) {
    const block = node.name === 'MathBlock';
    const info = node.name === 'FencedCode' ? node.node.getChild('CodeInfo') : null;
    const fenced = info !== null && ['math', 'latex'].includes(fenceName(state, info));
    if (!block && node.name !== 'MathInline' && !fenced) return undefined;
    const raw = state.sliceDoc(node.from, node.to);
    let text, end, display = true;
    if (block || fenced) {
      const parts = node.node.getChildren(block ? 'MathContent' : 'CodeText');
      if (!parts.length) return false;
      end = parts[parts.length - 1].to - node.from;
      text = parts.map(part => state.sliceDoc(part.from, part.to)).join(block ? '\n' : '');
    } else {
      ({ text, display } = mathAt(raw) ?? {});
      end = raw.length - (raw.startsWith('$$') ? 2 : raw.startsWith('$') ? 1 : 2);
    }
    if (typeof text === 'string' && text.trim()) found.push(Decoration.replace({ block: block || fenced, widget: new MathWidget(text, display, raw, end, block || fenced) }).range(node.from, node.to));
    return false;
  } });
  return Decoration.set(found, true);
}
// Rendered except where the focused editor's selection overlaps it, revealing the source for editing.
const focusChanged = StateEffect.define();
const mathField = StateField.define({
  create(state) { const all = mathRanges(state); return { focused: false, all, shown: all }; },
  update(value, tr) {
    const focused = tr.effects.find(effect => effect.is(focusChanged))?.value ?? value.focused;
    const all = tr.docChanged || syntaxTree(tr.startState) !== syntaxTree(tr.state) ? mathRanges(tr.state) : value.all;
    if (all === value.all && !tr.selection && focused === value.focused) return value;
    let shown = all;
    if (focused) {
      for (const range of tr.state.selection.ranges) {
        shown = shown.update({ filterFrom: range.from, filterTo: range.to, filter: (from, to) => (range.empty ? range.from < from || range.from > to : range.from >= to || range.to <= from) });
      }
    }
    return { focused, all, shown };
  },
  provide: field => EditorView.decorations.from(field, value => value.shown),
});

// ---- Mermaid: a `mermaid` fence drawn as its diagram, whole lines, the caret stepping over it ------------------------
class DiagramWidget extends WidgetType {
  constructor(code) { super(); this.code = code; }
  eq(other) { return other.code === this.code; }
  toDOM(view) {
    const node = document.createElement('div');
    node.className = 'wb-md-diagram';
    renderDiagram(node, this.code);
    remeasure(view, node);
    return node;
  }
  destroy(node) { measured.get(node)?.disconnect(); }
}
function diagrams(state) {
  const found = [];
  syntaxTree(state).iterate({ enter(node) {
    if (node.name !== 'FencedCode') return node.type.is('BlockContext') ? undefined : false;
    if (node.node.getChildren('CodeMark').length !== 2) return false;
    const info = node.node.getChild('CodeInfo');
    if (!info || fenceName(state, info) !== 'mermaid') return false;
    const code = node.node.getChildren('CodeText').map(part => state.sliceDoc(part.from, part.to)).join('');
    found.push(Decoration.replace({ block: true, widget: new DiagramWidget(code) }).range(state.doc.lineAt(node.from).from, state.doc.lineAt(node.to).to));
    return false;
  } });
  return Decoration.set(found, true);
}
const diagramField = StateField.define({
  create: diagrams,
  update: (value, tr) => (tr.docChanged || syntaxTree(tr.startState) !== syntaxTree(tr.state) ? diagrams(tr.state) : value),
  provide: field => [EditorView.decorations.from(field), EditorView.atomicRanges.of(view => view.state.field(field))],
});

// ---- Front matter: hidden while the selection is not in it, and never holding the caret ------------------------------
const fenceRow = text => /^-{3,}$/.test(text.trim());
const blockScalar = text => /^[>|][+-]?$/.test(text);
const mappingLike = text => text.startsWith('-') || /:\s/.test(text);
const indented = text => /^[ \t]/.test(text);
const lineEnd = (text, at) => { const end = text.indexOf('\n', at); return end === -1 ? text.length : text[end - 1] === '\r' ? end - 1 : end; };
const nextLine = (text, at) => (text[at] === '\r' && text[at + 1] === '\n' ? at + 2 : text[at] === '\n' ? at + 1 : at);
const skipSpace = (text, at) => { while (at < text.length && /\s/.test(text[at])) at++; return at; };
function quoted(text, at, whole) {
  const quote = text[at];
  let value = '', index = at + 1;
  while (index < text.length) {
    const char = text[index];
    if (quote === '"' && char === '\\') {
      if (index + 1 >= text.length) return null;
      const next = text[index + 1];
      value += next === 'n' ? '\n' : next === 'r' ? '\r' : next === 't' ? '\t' : next;
      index += 2; continue;
    }
    if (quote === "'" && char === "'" && text[index + 1] === "'") { value += "'"; index += 2; continue; }
    if (char === quote) return whole && text.slice(index + 1).trim().length ? null : { value, nextIndex: index + 1 };
    value += char; index += 1;
  }
  return null;
}
function scalar(text) {
  if (text.startsWith('[') || text.startsWith('{') || blockScalar(text)) return null;
  return text[0] === '"' || text[0] === "'" ? quoted(text, 0, true)?.value ?? null : text;
}
function flowList(text) {
  const items = [];
  let at = 1;
  while (at < text.length) {
    at = skipSpace(text, at);
    if (text[at] === ']') return text.slice(at + 1).trim() ? null : items;
    let item;
    if (text[at] === '"' || text[at] === "'") item = quoted(text, at, false);
    else if (text[at] === '[' || text[at] === '{') item = null;
    else {
      let end = at;
      while (end < text.length && text[end] !== ',' && text[end] !== ']') end++;
      const value = text.slice(at, end).trim();
      item = !value || mappingLike(value) ? null : { value, nextIndex: end };
    }
    if (!item) break;
    items.push(item.value);
    at = skipSpace(text, item.nextIndex);
    if (text[at] === ',') { at++; continue; }
    if (text[at] === ']') return text.slice(at + 1).trim() ? null : items;
    break;
  }
  return null;
}
function frontEntries(text) {
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n'), entries = [];
  let any = false, index = 0;
  while (index < lines.length) {
    const line = lines[index], trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || indented(line)) { index++; continue; }
    const colon = line.indexOf(':'), key = colon < 0 ? '' : line.slice(0, colon).trim();
    if (colon <= 0 || !key || key.startsWith('-')) { index++; continue; }
    any = true;
    const rest = line.slice(colon + 1).trim();
    if (!rest) {
      // A list under the key, `- item` a line.
      const items = [];
      let at = index + 1, listed = false;
      for (let found; at < lines.length && (found = /^[ \t]*-[ \t]*(.*)$/.exec(lines[at])); at++) {
        listed = true;
        const item = found[1].trim();
        const value = item[0] === '"' || item[0] === "'" ? scalar(item) : mappingLike(item) ? null : scalar(item);
        if (value !== null) items.push(value);
      }
      if (listed) { if (items.length) entries.push({ key, value: items }); index = at; continue; }
      if (lines[index + 1] !== undefined && indented(lines[index + 1]) && lines[index + 1].trim()) { index++; continue; }
      entries.push({ key, value: '' }); index++; continue;
    }
    const value = blockScalar(rest) || rest.startsWith('{') ? null : rest.startsWith('[') ? flowList(rest) : scalar(rest);
    if (value !== null && (!Array.isArray(value) || value.length)) entries.push({ key, value });
    index++;
  }
  return { entries, any };
}
// The text's front matter, `---` lines around `key: value` lines at its very start, or null; Side by side's too
// (`conversation.js`, `renderMarkdown`).
export function frontMatter(text) {
  const start = text.charCodeAt(0) === 65279 ? 1 : 0, first = lineEnd(text, start);
  if (!fenceRow(text.slice(start, first))) return null;
  const from = nextLine(text, first);
  for (let at = from; at < text.length;) {
    const end = lineEnd(text, at);
    if (fenceRow(text.slice(at, end))) {
      const { entries, any } = frontEntries(text.slice(from, at));
      return any ? { body: text.slice(nextLine(text, end)), entries } : null;
    }
    at = nextLine(text, end);
  }
  return null;
}
// Front matter entries rendered as a "Metadata" box above the editor: each key beside its value, list items as chips,
// showing the first eight entries with a "Show more" toggle.
export function drawMetadata(slot, entries, shown) {
  if (!entries?.length) { slot.replaceChildren(); return; }
  const make = (tag, className, text) => { const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; };
  const box = make('div', 'wb-md-meta'), list = make('dl', 'wb-md-meta-list');
  list.append(...(shown.all ? entries : entries.slice(0, 8)).flatMap(({ key, value }) => {
    const name = make('dt', '', key), told = make('dd');
    name.title = key;
    if (!Array.isArray(value)) told.append(make('span', 'wb-md-meta-value', value === '' ? '""' : value));
    else { const chips = make('span', 'wb-md-meta-chips'); chips.append(...value.map(item => make('span', 'wb-md-meta-chip', item === '' ? '""' : item))); told.append(chips); }
    return [name, told];
  }));
  box.append(make('div', 'wb-md-meta-title', 'Metadata'), list);
  if (entries.length > 8) {
    const more = make('button', 'wb-md-meta-more', shown.all ? 'Show less' : 'Show more');
    more.type = 'button';
    more.setAttribute('aria-expanded', String(shown.all));
    more.addEventListener('click', () => { shown.all = !shown.all; drawMetadata(slot, entries, shown); });
    box.append(more);
  }
  slot.replaceChildren(box);
}
function front(state) {
  const found = state.doc.line(1).text.includes('---') ? frontMatter(state.sliceDoc()) : null;
  const end = found && state.doc.length - found.body.length - 1;
  return { ranges: end == null ? Decoration.none : Decoration.set(Decoration.replace({ block: true }).range(0, state.doc.lineAt(end).to)), entries: found?.entries ?? null };
}
// Re-parse only when an edit could create, modify, or remove front matter (within its lines, or typing `---` or `:`).
function frontChanged(value, tr) {
  if (!tr.docChanged) return false;
  const { changes, startState, state } = tr;
  let end = value.ranges.iter().to;
  if (!value.ranges.size) {
    const after = startState.doc.line(1).to + 1, node = syntaxTree(startState).resolveInner(after, 1);
    end = node.name === 'Document' ? after : node.to + 1;
  }
  if (changes.touchesRange(0, end)) return true;
  if (value.ranges.size) return false;
  let found = false;
  changes.iterChanges((_from, _to, fromB, toB, inserted) => {
    found ||= /---|:/.test(inserted.toString()) || fenceRow(state.doc.lineAt(fromB).text) || fenceRow(state.doc.lineAt(toB).text);
  });
  return found;
}
const frontField = StateField.define({
  create: front,
  update: (value, tr) => (frontChanged(value, tr) ? front(tr.state) : { ranges: value.ranges.map(tr.changes), entries: value.entries }),
  provide: field => [
    EditorView.decorations.compute([field, 'selection'], state => (state.selection.main.empty || state.selection.main.from >= state.field(field).ranges.iter().to ? state.field(field).ranges : Decoration.none)),
    EditorView.atomicRanges.of(view => view.state.field(field).ranges),
  ],
});

// ---- Pictures and entities -------------------------------------------------------------------------------------------
class InlineWidget extends WidgetType {
  constructor(text, source, title) { super(); Object.assign(this, { text, source, title }); }
  eq(other) { return other.text === this.text && other.source === this.source && other.title === this.title; }
  // The editor takes a click on it, which puts the caret beside it, so its source shows.
  ignoreEvent() { return false; }
  toDOM(view) {
    if (this.source === null) { const span = document.createElement('span'); span.textContent = this.text; return span; }
    const image = document.createElement('img');
    image.className = 'wb-md-picture';
    image.alt = this.text;
    if (this.title !== null) image.title = this.title;
    image.onload = () => view.requestMeasure();
    image.src = this.source;
    return image;
  }
  destroy(node) { node.onload = null; }
}
const decodeEntity = text => new DOMParser().parseFromString(text, 'text/html').documentElement.textContent;
const unbracket = text => (/^<.*>$/s.test(text) ? text.slice(1, -1) : text);
const labelOf = text => text.slice(1, -1).trim().replace(/\s+/g, ' ').toLowerCase();
// A reference picture's target, from the text's link definitions (`[label]: target`), read once a tree.
const references = new WeakMap();
function definitions(state) {
  const tree = syntaxTree(state);
  if (references.has(tree)) return references.get(tree);
  const found = new Map();
  tree.iterate({ enter(node) {
    if (node.name !== 'LinkReference') return undefined;
    const label = node.node.getChild('LinkLabel'), url = node.node.getChild('URL');
    if (label && url && !found.has(labelOf(state.sliceDoc(label.from, label.to)))) found.set(labelOf(state.sliceDoc(label.from, label.to)), unbracket(state.sliceDoc(url.from, url.to)));
    return false;
  } });
  references.set(tree, found);
  return found;
}
function picture(node, state) {
  const marks = node.getChildren('LinkMark');
  if (marks.length < 2) return null;
  const alt = state.sliceDoc(marks[0].to, marks[1].from);
  const url = node.getChild('URL'), label = node.getChild('LinkLabel'), title = node.getChild('LinkTitle');
  let target;
  if (url) target = unbracket(state.sliceDoc(url.from, url.to));
  else {
    const named = label ? state.sliceDoc(label.from, label.to) : '';
    target = definitions(state).get(labelOf(named.length > 2 ? named : `[${alt}]`));
  }
  return target === undefined ? null : { alt, target, title: title ? state.sliceDoc(title.from + 1, title.to - 1) : null };
}

// ---- Raw HTML: shown as its source; while an element it opens is open, its pictures and entities stay source
// (following HTML tag-closing rules: void elements, raw text, and implied end tags) ------------------------------------
const TAG = /^<\/?([a-z][a-z\d:-]*)(?=[\s/>])/i;
const VOID = new Set(['area', 'base', 'basefont', 'bgsound', 'br', 'col', 'embed', 'hr', 'img', 'image', 'input', 'keygen', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const RAW_TEXT = ['iframe', 'noembed', 'noframes', 'noscript', 'plaintext', 'script', 'style', 'textarea', 'title', 'xmp'];
const CLOSES_P = new Set(['address', 'article', 'aside', 'blockquote', 'center', 'dd', 'details', 'dialog', 'dir', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'li', 'listing', 'main', 'menu', 'nav', 'ol', 'p', 'plaintext', 'pre', 'search', 'section', 'summary', 'table', 'ul', 'xmp']);
const HEADINGS = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'], RUBY = ['dd', 'dt', 'li', 'optgroup', 'option', 'p', 'rb', 'rp', 'rt', 'rtc'];
const CLOSES = new Map([['button', ['button']], ['dd', ['dd', 'dt']], ['dt', ['dd', 'dt']], ...HEADINGS.map(tag => [tag, HEADINGS]), ['li', ['li']],
  ['optgroup', ['option', 'optgroup']], ['option', ['option']], ['rb', RUBY], ['rp', RUBY.slice(0, -1)], ['rt', RUBY.slice(0, -1)], ['rtc', RUBY],
  ['select', ['select']], ['tbody', ['thead', 'tbody']], ['td', ['td', 'th']], ['thead', ['tbody', 'tfoot']], ['tfoot', ['thead', 'tbody']], ['th', ['td', 'th']], ['tr', ['tr']]]);
function htmlTags(state, from, to, open, counts) {
  for (const token of globalThis.marked.Lexer.lexInline(state.sliceDoc(from, to))) {
    if (token.type !== 'html') continue;
    const name = TAG.exec(token.raw)?.[1];
    if (!name) continue;
    const tag = name.toLowerCase(), closing = token.raw.startsWith('</'), raw = RAW_TEXT.find(each => counts.has(each));
    if (raw === 'plaintext' || (raw !== undefined && (!closing || tag !== raw)) || (!closing && tag === 'form' && counts.has('form'))) continue;
    const inSelect = counts.has('select');
    let cut = closing && counts.has(tag) ? open.lastIndexOf(tag) : -1;
    if (!closing) {
      const closes = tag === 'optgroup' && !inSelect ? CLOSES.get('option') ?? []
        : ['rb', 'rp', 'rt', 'rtc'].includes(tag) && !counts.has('ruby') ? [] : CLOSES.get(tag) ?? [];
      for (const each of closes) if (counts.has(each)) cut = cut === -1 ? open.lastIndexOf(each) : Math.min(cut, open.lastIndexOf(each));
      if (CLOSES_P.has(tag) && counts.has('p')) cut = cut === -1 ? open.lastIndexOf('p') : Math.min(cut, open.lastIndexOf('p'));
      if (inSelect && ['input', 'keygen', 'textarea'].includes(tag)) cut = cut === -1 ? open.lastIndexOf('select') : Math.min(cut, open.lastIndexOf('select'));
    }
    if (cut !== -1) {
      for (const each of open.splice(cut)) { const count = counts.get(each); if (count === 1) counts.delete(each); else if (count !== undefined) counts.set(each, count - 1); }
    }
    if (!closing && !(tag === 'select' && inSelect) && !token.raw.endsWith('/>') && !VOID.has(tag)) { open.push(tag); counts.set(tag, (counts.get(tag) ?? 0) + 1); }
  }
}

// ---- Marks, line decorations, and widgets for the visible viewport ---------------------------------------------------
const hidden = Decoration.replace({});
const quoteLine = Decoration.line({ class: 'wb-md-quote' });
const ruleLine = Decoration.line({ class: 'wb-md-rule' });
const listLine = Decoration.line({ class: 'wb-md-list' });
const separatorLine = Decoration.line({ class: 'wb-md-separator' });

// ---- Lists: a bullet for `-`/`*`/`+`, the number kept in the same slot, a task's `[ ]`/`[x]` a box a click ticks, and
// each item's lines hung at its depth. Copied from atomic-editor (https://github.com/kenforthewin/atomic-editor at
// b6ed65f, `src/inline-preview.ts`: `BulletWidget`, `TaskCheckboxWidget`, `LIST_*_EM`, `nearestListItem`,
// `listItemDepth`, `sameListItem` and its `ListMark` and `TaskMarker` cases; `src/styles/inline-preview.css`: the list
// rules), its types taken out, its box not ticked in a read-only file. MIT License, Copyright (c) 2026 Kenny Bergquist:
// Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
// documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
// rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to
// permit persons to whom the Software is furnished to do so, subject to the following conditions: The above copyright
// notice and this permission notice shall be included in all copies or substantial portions of the Software. THE
// SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
// WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
// COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
// OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
class BulletWidget extends WidgetType {
  eq() { return true; }
  toDOM() {
    const span = document.createElement('span');
    span.className = 'wb-md-list-marker wb-md-bullet';
    span.textContent = '•';
    return span;
  }
  ignoreEvent() { return false; }
}
const BULLET_WIDGET = new BulletWidget();
class TaskCheckboxWidget extends WidgetType {
  constructor(checked) { super(); this.checked = checked; }
  eq(other) { return other.checked === this.checked; }
  toDOM(view) {
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = this.checked;
    input.className = 'wb-md-list-marker wb-md-task';
    input.setAttribute('contenteditable', 'false');
    input.setAttribute('aria-label', this.checked ? 'Done' : 'To do');
    input.addEventListener('mousedown', event => { event.preventDefault(); event.stopPropagation(); });
    input.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      if (view.state.readOnly) return;
      const pos = view.posAtDOM(input);
      if (pos < 0) return;
      const current = view.state.doc.sliceString(pos, pos + 3);
      const next = /\[x\]/i.test(current) ? '[ ]' : '[x]';
      if (current === next) return;
      view.dispatch({ changes: { from: pos, to: pos + 3, insert: next } });
    });
    return input;
  }
  ignoreEvent(event) { return event.type === 'mousedown' || event.type === 'click'; }
}
const LIST_BASE_EM = 0.8;
const LIST_ALCOVE_EM = 1.2;
const LIST_LEVEL_EM = 0.6;
function nearestListItem(node) {
  for (let current = node; current; current = current.parent) if (current.name === 'ListItem') return current;
  return null;
}
function listItemDepth(item) {
  let depth = 0;
  for (let parent = item.parent; parent; parent = parent.parent) if (parent.name === 'ListItem') depth++;
  return depth;
}
const sameListItem = (a, b) => a?.name === 'ListItem' && a.from === b.from && a.to === b.to;
const replaceOn = (found, from, to, spec = {}) => { if (from < to) found.push(Decoration.replace(spec).range(from, to)); };
// A list mark: its item's lines hung at its depth, their leading spaces hidden; a bullet drawn as `•`, a number kept in
// the marker's slot, a task's `- ` hidden (its box is the `TaskMarker`'s).
function listMark(state, tree, node, found) {
  const { doc } = state;
  const line = doc.lineAt(node.from);
  const taskLead = line.text.match(/^(\s*[-*+]\s+)\[[ xX]\]/);
  const taskFrom = taskLead != null ? line.from + taskLead[1].length : undefined;
  const listItem = nearestListItem(node.node);
  if (listItem) {
    const padding = LIST_BASE_EM + LIST_ALCOVE_EM + listItemDepth(listItem) * LIST_LEVEL_EM;
    const lastLine = doc.lineAt(listItem.to);
    for (let number = doc.lineAt(listItem.from).number; number <= lastLine.number; number++) {
      const ownedLine = doc.line(number);
      const contentOffset = ownedLine.text.search(/\S/);
      if (contentOffset < 0) continue;
      const contentFrom = ownedLine.from + contentOffset;
      if (!sameListItem(nearestListItem(tree.resolve(contentFrom, 1)), listItem)) continue;
      const markerLine = ownedLine.number === line.number;
      found.push(Decoration.line({ attributes: { style: `padding-left: ${padding}em; text-indent: ${markerLine ? `-${LIST_ALCOVE_EM}` : '0'}em` } }).range(ownedLine.from));
      replaceOn(found, ownedLine.from, contentFrom);
    }
  }
  const hasTrailingSpace = doc.sliceString(node.to, node.to + 1) === ' ';
  const markEnd = hasTrailingSpace ? node.to + 1 : node.to;
  if (taskFrom !== undefined) { replaceOn(found, node.from, taskFrom); return; }
  const markText = doc.sliceString(node.from, node.to);
  if (markText === '-' || markText === '*' || markText === '+') { replaceOn(found, node.from, markEnd, { widget: BULLET_WIDGET }); return; }
  found.push(Decoration.mark({ class: 'wb-md-list-marker' }).range(node.from, node.to));
  if (hasTrailingSpace) replaceOn(found, node.to, markEnd);
}
// A task's `[ ]`/`[x]` and the space after it: a box, its line struck through once done.
function taskMarker(state, node, found) {
  const { doc } = state;
  const checked = /\[x\]/i.test(doc.sliceString(node.from, node.to));
  const replaceTo = node.to < doc.length && doc.sliceString(node.to, node.to + 1) === ' ' ? node.to + 1 : node.to;
  replaceOn(found, node.from, replaceTo, { widget: new TaskCheckboxWidget(checked) });
  if (checked) found.push(Decoration.line({ class: 'wb-md-task-done' }).range(doc.lineAt(node.from).from));
}
const cellMark = Decoration.mark({ class: 'wb-md-cell' });
const codeLine = (state, number, first, last, info, found) => found.push(Decoration.line({
  class: ['wb-md-code', first ? 'wb-md-code-first' : '', last ? 'wb-md-code-last' : ''].filter(Boolean).join(' '),
  attributes: first && info ? { 'data-language': state.sliceDoc(info.from, info.to) } : undefined,
}).range(state.doc.line(number).from));

function drawn(view, address) {
  const { state } = view, found = [], focused = view.hasFocus, ranges = state.selection.ranges;
  const tree = syntaxTree(state);
  // Track raw HTML elements still open at the current viewport position by scanning preceding tags once in order.
  const open = [], counts = new Map();
  let start = 0, read = 0;
  const html = node => { if (node.to > read) { htmlTags(state, node.from, node.to, open, counts); read = node.to; } };
  // A heading's `#`, with the space after it, shows while the caret is on it or the selection crosses it.
  const onHeaderMark = (mark, end) => ranges.some(range => (range.empty ? range.from >= mark.from && range.from <= end : range.from < mark.to && range.to > mark.from));
  for (const { from, to } of view.visibleRanges) {
    tree.iterate({ from: start, to: from, enter: node => { if (node.to <= from && (node.name === 'HTMLTag' || node.name === 'HTMLBlock')) html(node); } });
    tree.iterate({ from, to, enter(node) {
      const name = node.name, parent = node.node.parent;
      if (name === 'MathBlock' || name === 'MathInline') return false;
      const info = name === 'FencedCode' ? node.node.getChild('CodeInfo') : null;
      if (info && ['math', 'latex'].includes(fenceName(state, info))) return false;
      if (name === 'HTMLTag' || name === 'HTMLBlock') { html(node); return undefined; }
      // A backslash escape shows its character alone, as CommonMark and a reply draw it (an escaped table pipe among
      // them), but where the focused selection is on it.
      if (name === 'Escape') {
        if (!(focused && ranges.some(range => (range.empty ? range.from >= node.from && range.from <= node.to : range.from < node.to && range.to > node.from)))) found.push(hidden.range(node.from, node.from + 1));
        return undefined;
      }
      if (name === 'Entity' || name === 'Image') {
        const raw = state.sliceDoc(node.from, node.to);
        if (raw.includes('\n')) return undefined;
        let shown, source = null, title = null;
        if (name === 'Entity') {
          shown = decodeEntity(raw);
          if (shown === raw) return undefined;
        } else {
          const image = picture(node.node, state);
          source = image ? address(image.target) : null;
          if (!source) return undefined;
          ({ alt: shown, title } = image);
        }
        if (/[\t\n\v\f\r\u0085\u2028\u2029]/.test(shown) || open.length) return undefined;
        for (let up = parent; up; up = up.parent) {
          if (up.name === 'Image' || (up.name === 'Link' && (!up.getChild('URL') || up.getChild('LinkTitle')))) return undefined;
          if (focused && ['Emphasis', 'StrongEmphasis', 'Strikethrough', 'Link'].includes(up.name) && ranges.some(range => range.from < up.to && range.to > up.from)) return undefined;
          const mark = up.getChild('HeaderMark');
          if (focused && mark && onHeaderMark(mark, state.sliceDoc(mark.to, mark.to + 1) === ' ' ? mark.to + 1 : mark.to)) return undefined;
        }
        if (focused && ranges.some(range => (range.empty ? range.from >= node.from && range.from <= node.to : range.from < node.to && range.to > node.from))) return undefined;
        found.push(Decoration.replace({ widget: new InlineWidget(shown, source, title) }).range(node.from, node.to));
        return false;
      }
      if (name === 'ListMark' && node.from < node.to) { listMark(state, tree, node, found); return undefined; }
      if (name === 'TaskMarker' && node.from < node.to) { taskMarker(state, node, found); return undefined; }
      const line = (name === 'Blockquote' && parent?.name !== 'Blockquote') ? quoteLine
        : ((name === 'BulletList' || name === 'OrderedList') && parent?.name !== 'ListItem') ? listLine : null;
      if (line) {
        const first = state.doc.lineAt(Math.max(node.from, from)).number, last = state.doc.lineAt(Math.min(node.to, to)).number;
        for (let number = first; number <= last; number++) found.push(line.range(state.doc.line(number).from));
        return undefined;
      }
      if (name === 'HorizontalRule') { found.push(ruleLine.range(state.doc.lineAt(node.from).from), hidden.range(node.from, node.to)); return undefined; }
      if (name === 'QuoteMark') {
        let depth = 0;
        for (let up = parent; up; up = up.parent) if (up.name === 'Blockquote') depth++;
        if (depth <= 1) found.push(hidden.range(node.from, /[\t ]/.test(state.sliceDoc(node.to, node.to + 1)) ? node.to + 1 : node.to));
        return undefined;
      }
      if (name === 'TableHeader' || name === 'TableRow') {
        found.push(Decoration.line({ class: name === 'TableHeader' ? 'wb-md-row wb-md-head' : 'wb-md-row' }).range(state.doc.lineAt(node.from).from));
        return undefined;
      }
      if (name === 'TableCell') { found.push(cellMark.range(node.from, node.to)); return undefined; }
      if (name === 'TableDelimiter') {
        if (parent?.name === 'Table') found.push(separatorLine.range(state.doc.lineAt(node.from).from));
        found.push(hidden.range(node.from, node.to));
        return undefined;
      }
      // Fenced code: its fence lines kept empty, the language named at its top, its lines shaded.
      if (name === 'FencedCode' && node.node.getChildren('CodeMark').length === 2) {
        const open = state.doc.lineAt(node.from), close = state.doc.lineAt(node.to);
        if (close.number <= open.number) return undefined;
        const top = state.doc.lineAt(from).number, bottom = state.doc.lineAt(to).number;
        if (open.number >= top && open.number <= bottom) { found.push(hidden.range(open.from, open.to)); codeLine(state, open.number, true, false, info, found); }
        if (close.number >= top && close.number <= bottom) { found.push(hidden.range(close.from, close.to)); codeLine(state, close.number, false, true, null, found); }
        for (let number = Math.max(open.number + 1, top); number <= Math.min(close.number - 1, bottom); number++) codeLine(state, number, false, false, null, found);
        return undefined;
      }
      if (!parent) return undefined;
      const owner = parent.name;
      const mark = name === 'HeaderMark' || name === 'EmphasisMark' || name === 'StrikethroughMark'
        || (name === 'CodeMark' && owner === 'InlineCode') || ((name === 'LinkMark' || name === 'URL') && owner === 'Link')
        || (name === 'LinkMark' && owner === 'Autolink');
      // Reference links and links with a title keep their source marks visible.
      if (!mark || (owner === 'Link' && (!parent.getChild('URL') || parent.getChild('LinkTitle')))) return undefined;
      const end = name === 'HeaderMark' && state.sliceDoc(node.to, node.to + 1) === ' ' ? node.to + 1 : node.to;
      const shows = focused && (name === 'HeaderMark' ? onHeaderMark(node, end) : ranges.some(range => range.from < parent.to && range.to > parent.from));
      if (!shows) found.push(hidden.range(node.from, end));
      return undefined;
    } });
    start = to;
  }
  return Decoration.set(found, true);
}

// Return the link target URL under a document position, if any.
function linkAt(state, pos) {
  for (let node = syntaxTree(state).resolveInner(pos, 1); node; node = node.parent) {
    if (node.name === 'URL') return state.sliceDoc(node.from, node.to);
    if (node.name === 'Link' || node.name === 'Autolink') {
      const url = node.getChild('URL');
      return url ? state.sliceDoc(url.from, url.to) : null;
    }
  }
  return null;
}

// Markdown syntax highlight classes aligned with the page's `.markdown` styles (`chat.css`).
const marks = HighlightStyle.define([
  { tag: t.heading1, class: 'wb-md-h1' },
  { tag: [t.heading2, t.heading3, t.heading4, t.heading5, t.heading6], class: 'wb-md-h2' },
  { tag: [t.link, t.url], color: 'var(--link)', textDecoration: 'underline', textUnderlineOffset: '2px', cursor: 'pointer' },
  { tag: t.monospace, fontFamily: 'var(--mono)', fontSize: 'var(--code-size)', backgroundColor: 'var(--code-inline-bg)', borderRadius: '4px' },
  { tag: t.quote, color: 'var(--fg-muted)' },
  { tag: [t.meta, t.contentSeparator], color: 'var(--fg-faint)' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: t.strong, fontWeight: 'var(--weight-bold)' },
  { tag: t.strikethrough, textDecoration: 'line-through' },
]);
const look = EditorView.theme({
  '&.wb-md-live': { fontSize: 'calc(13px * var(--doc-zoom, 1))', color: 'var(--fg)' },
  '&.wb-md-live .cm-gutters': { display: 'none' },
  '&.wb-md-live .cm-scroller': { fontFamily: 'var(--font)', lineHeight: 'calc(20px * var(--doc-zoom, 1))' },
  '&.wb-md-live .cm-content': { boxSizing: 'border-box', width: '100%', maxWidth: '768px', margin: '0 auto', padding: '20px' },
  '&.wb-md-live .cm-activeLine': { backgroundColor: 'transparent' },
  '&.wb-md-live .cm-line': { padding: '1px 0' },
  '.wb-md-h1': { fontSize: 'calc(18px * var(--doc-zoom, 1))', fontWeight: '600', color: 'var(--fg-strong)' },
  '.wb-md-h2': { fontSize: 'calc(16px * var(--doc-zoom, 1))', fontWeight: '600', color: 'var(--fg-strong)' },
  '&.wb-md-live .cm-line.wb-md-list': { paddingLeft: '12px' },
  // A list's marker slot, bullet, task box and done task, as atomic-editor draws them (`inline-preview.css`), in Poly's
  // colours: the slot and the box together 1.2em, the hang `listMark` sets.
  '.wb-md-list-marker': { display: 'inline-block', width: '0.9em', marginRight: '0.3em', textAlign: 'right', textIndent: '0' },
  '.wb-md-bullet': { color: 'var(--fg-muted)', fontWeight: '700' },
  '.wb-md-task': { width: '1.05em', height: '1.05em', margin: '0 0.31em 0 -0.16em', fontSize: 'inherit', verticalAlign: '0.1em', appearance: 'none', WebkitAppearance: 'none', boxSizing: 'border-box', border: '1.5px solid var(--fg-muted)', borderRadius: '0.22em', background: 'transparent', cursor: 'pointer', position: 'relative', display: 'inline-grid', placeContent: 'center', transform: 'translateY(-0.04em)' },
  '.wb-md-task::after': { content: '""', width: '0.26em', height: '0.5em', borderRight: '0.12em solid var(--accent-fg)', borderBottom: '0.12em solid var(--accent-fg)', transform: 'rotate(45deg) translate(-0.03em, -0.04em)', opacity: '0' },
  '.wb-md-task:checked': { background: 'var(--accent)', borderColor: 'var(--accent)' },
  '.wb-md-task:checked::after': { opacity: '1' },
  '.wb-md-task:focus-visible': { outline: 'none', boxShadow: '0 0 0 2px color-mix(in srgb, var(--accent) 28%, transparent 72%)' },
  '&.wb-md-live .cm-line.wb-md-task-done': { color: 'var(--fg-faint)', textDecoration: 'line-through' },
  '&.wb-md-live .cm-line.wb-md-quote': { borderLeft: '2px solid var(--border)', paddingLeft: '12px', color: 'var(--fg-muted)' },
  '&.wb-md-live .cm-line.wb-md-rule': { background: 'linear-gradient(var(--border), var(--border)) center / 100% 1px no-repeat' },
  '&.wb-md-live .cm-line.wb-md-code': { backgroundColor: 'var(--code-bg)', fontFamily: 'var(--mono)', fontSize: 'var(--code-size)', padding: '0 12px' },
  '.wb-md-code span': { backgroundColor: 'transparent' },
  '&.wb-md-live .cm-line.wb-md-code-first': { position: 'relative', borderTopLeftRadius: '8px', borderTopRightRadius: '8px', paddingRight: '64px' },
  // A code block's language at 13 px, as the chat's own code block heads it (chat.css `.code-head`, the Codex app's size).
  '.wb-md-code-first::after': { position: 'absolute', top: '0', right: '12px', content: 'attr(data-language)', color: 'var(--fg-faint)', fontFamily: 'var(--font)', fontSize: 'var(--text-sm)' },
  '&.wb-md-live .cm-line.wb-md-code-last': { borderBottomLeftRadius: '8px', borderBottomRightRadius: '8px' },
  '&.wb-md-live .cm-line.wb-md-row': { display: 'flex', padding: '0' },
  '&.wb-md-live .cm-line.wb-md-row:not(.wb-md-head)': { borderTop: '1px solid var(--border)' },
  '.wb-md-cell': { flex: '1 1 0', minWidth: '0', overflowWrap: 'anywhere', padding: '4px 8px' },
  '.wb-md-head .wb-md-cell': { fontWeight: '600' },
  '.wb-md-row .cm-widgetBuffer': { display: 'none' },
  '&.wb-md-live .cm-line.wb-md-separator': { fontSize: '0', lineHeight: '0', padding: '0' },
  '.wb-md-picture': { maxWidth: '100%', maxHeight: '320px', border: '1px solid var(--border)', borderRadius: '8px', verticalAlign: 'middle' },
  '.wb-md-math-block, .wb-md-diagram': { overflowX: 'auto' },
});

/**
 * The editor's extensions for Preview: `address` places a picture's target (the file's own, as the drawn preview
 * places it: `final-files/pane.js` `markdownOptions`), `open` opens a clicked link's target as the file writes it.
 */
// `metadata`: the tab's place above the editor, where the front matter's entries are drawn.
export function livePreview({ address, open, metadata }) {
  const shown = { all: false };
  const plugin = ViewPlugin.fromClass(class {
    constructor(view) { this.decorations = drawn(view, address); }
    update(update) {
      if (update.docChanged || update.focusChanged || update.selectionSet || update.viewportChanged || syntaxTree(update.startState) !== syntaxTree(update.state)) {
        this.decorations = drawn(update.view, address);
      }
    }
  }, { decorations: plugin => plugin.decorations });
  return [
    cm.markdown({ base: cm.markdownLanguage, extensions: math }),
    frontField,
    EditorView.updateListener.of(update => {
      const entries = update.state.field(frontField).entries;
      if (update.startState.field(frontField, false)?.entries !== entries) drawMetadata(metadata, entries, shown);
    }),
    mathField,
    EditorView.focusChangeEffect.of((_, focusing) => focusChanged.of(focusing)),
    diagramField,
    plugin,
    cm.Prec.high(syntaxHighlighting(marks)),
    look,
    EditorView.lineWrapping,
    EditorView.editorAttributes.of({ class: 'wb-md-live' }),
    // A click on a link opens it; holding ⌘ keeps the caret where it was.
    EditorView.domEventHandlers({
      mousedown(event, view) {
        if (event.button !== 0 || event.detail > 1 || !(event.metaKey || event.ctrlKey) || !view.state.selection.main.empty) return false;
        const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
        return pos !== null && linkAt(view.state, pos) !== null;
      },
      click(event, view) {
        if (event.button !== 0 || (event.shiftKey && !(event.metaKey || event.ctrlKey)) || event.detail > 1 || !view.state.selection.main.empty) return false;
        const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
        const target = pos === null ? null : linkAt(view.state, pos);
        if (target === null) return false;
        event.preventDefault();
        open(target);
        return true;
      },
    }),
  ];
}
