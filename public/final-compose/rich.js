// Rich message box built on ProseMirror (`prosemirror.js` beside this file). It sits over the composer's textarea, which
// remains the canonical source of the sent message: edits here mirror to the textarea with an `input` event, and
// programmatic writes (drafts, fills, insertions) sync back in. Loaded whenever Settings › General's "Plain text
// composer" is off (the default).
//
// Behavior:
// - Enter follows the composer's send key (`composer.js` `boxKey`, `sendsBy`) everywhere, including inside code blocks
//   and lists, so rich formatting never alters chat-box send shortcuts.
// - When Enter does not send (⇧Enter, ⌥Enter, or Enter under ⌘Enter send mode): a line that is an opening fence (```,
//   ```lang, ~~~) converts to a code block keeping its language; inside a block it inserts a newline preserving indent;
//   a closing fence on its own line or two empty lines exit the block. ↓ on the last line or ↑ on the first exits too,
//   and Backspace at the start unwraps the block back to plain lines. Tab stays the composer's own, and ⌘Enter when not
//   sending does nothing (ProseMirror's `exitCode` is not bound).
// - Markdown input rules format inline as typed: **bold**, *italic*, `code`, and line-leading #, -, 1., and >. Backspace
//   immediately after undoes an input rule. No formatting toolbar.
// - Loaded/pasted text becomes one paragraph per line, with fenced blocks (including unclosed ones) parsed as code blocks.
// - Serialization (`toText`) reproduces the exact typed markdown by storing original syntax tokens on each node/mark
//   (list indent/marker/space, heading space, blockquote prefix, code fence and closing line, emphasis `*` or `_`).
//   Nothing is escaped or rewritten except closing an unclosed block before following content and adding the separating
//   blank line after a list or blockquote (`needsBlankLineBetween`). Lists only start from an unindented marker at column
//   0; non-sending Enter splits a list item or lifts an empty item out of the list (`splitOrLiftListItem`), and Tab does
//   not nest lists.
import * as pm from './prosemirror.js';

// prosemirror-markdown's schema, each node and mark holding the characters it was typed with (above). Its `Schema` is the
// class of the bundled schema.
const base = pm.schema;
const withAttrs = (spec, attrs) => ({ ...spec, attrs: { ...(spec.attrs || {}), ...attrs } });
const nodeSpecs = base.spec.nodes
  .update('list_item', withAttrs(base.spec.nodes.get('list_item'), { indent: { default: '' }, marker: { default: '-' }, space: { default: ' ' } }))
  .update('heading', withAttrs(base.spec.nodes.get('heading'), { space: { default: ' ' } }))
  .update('blockquote', withAttrs(base.spec.nodes.get('blockquote'), { prefix: { default: '> ' } }))
  .update('code_block', withAttrs(base.spec.nodes.get('code_block'), { fence: { default: '```' }, close: { default: '' } }));
const schema = new base.constructor({
  nodes: nodeSpecs,
  marks: base.spec.marks.update('em', withAttrs(base.spec.marks.get('em'), { marker: { default: '*' } })),
});
const { nodes, marks } = schema;

// ---- In: text to the document -----------------------------------------------------------------------------------------
// T3's `parseOpeningFence` and `isClosingFence`: a fence at the line's start, its info string kept as typed.
const OPEN_FENCE = /^(`{3,}|~{3,})([^\n]*)$/;
const isClosingFence = (line, fence) => { const run = /^(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1]; return Boolean(run) && run[0] === fence[0] && run.length >= fence.length; };
const paragraph = line => nodes.paragraph.create(null, line ? schema.text(line) : null);
const codeBlock = (fence, params, text, close = '') => nodes.code_block.create({ fence, params: params || '', close }, text ? schema.text(text) : null);
export function textToDoc(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  for (let at = 0; at < lines.length; at += 1) {
    const open = OPEN_FENCE.exec(lines[at]);
    if (!open || (open[1][0] === '`' && open[2].includes('`'))) { blocks.push(paragraph(lines[at])); continue; }
    const body = [];
    let end = at + 1;
    while (end < lines.length && !isClosingFence(lines[end], open[1])) body.push(lines[end++]);
    blocks.push(codeBlock(open[1], open[2], body.join('\n'), end < lines.length ? `\n${lines[end]}` : ''));
    at = end;
  }
  return nodes.doc.create(null, blocks.length ? blocks : [paragraph('')]);
}

// ---- Out: the document to the text that is sent -----------------------------------------------------------------------
const ORDER = ['link', 'strong', 'em', 'code'];
const OPEN_MARK = { strong: () => '**', em: mark => mark.attrs.marker || '*', code: () => '`', link: () => '[' };
const CLOSE_MARK = { strong: () => '**', em: mark => mark.attrs.marker || '*', code: () => '`', link: mark => `](${mark.attrs.href})` };
function inlineText(node) {
  let out = '';
  let active = [];
  const close = from => { for (let at = active.length - 1; at >= from; at -= 1) out += CLOSE_MARK[active[at].type.name]?.(active[at]) ?? ''; };
  node.forEach(child => {
    const wanted = child.isText ? [...child.marks].sort((a, b) => ORDER.indexOf(a.type.name) - ORDER.indexOf(b.type.name)) : [];
    let kept = 0;
    while (kept < active.length && kept < wanted.length && active[kept].eq(wanted[kept])) kept += 1;
    close(kept);
    for (let at = kept; at < wanted.length; at += 1) out += OPEN_MARK[wanted[at].type.name]?.(wanted[at]) ?? '';
    active = wanted;
    if (child.isText) out += child.text;
    else if (child.type === nodes.hard_break) out += '\n';
    else if (child.type === nodes.image) out += `![${child.attrs.alt || ''}](${child.attrs.src})`;
  });
  close(0);
  return out;
}
// T3's `codeBlockSource`: the fence and info string as typed, the text, and the closing line as typed; a fence longer than
// any closing fence inside the code; an unclosed block followed by another block closed, so the next block stays its own.
function codeSource(node, followed) {
  let fence = node.attrs.fence || '```';
  let close = node.attrs.close || '';
  const text = node.textContent;
  const longest = Math.max(0, ...text.split('\n').filter(line => isClosingFence(line, fence)).map(line => /^[`~]+/.exec(line)[0].length));
  if (longest > 0) { fence = fence[0].repeat(longest + 1); if (close) close = `\n${fence}`; }
  if (!close && followed) close = `\n${fence}`;
  return `${fence}${node.attrs.params || ''}${text ? '\n' : ''}${text}${close}`;
}
// T3's `listItemPrefix`: the item's indent, marker and space as typed (no space after the marker of an empty item that
// was typed with none).
const itemPrefix = item => `${item.attrs.indent || ''}${item.attrs.marker || '-'}${item.attrs.space ?? ' '}`;
function blockText(node, followed = false) {
  switch (node.type) {
    case nodes.paragraph: return inlineText(node);
    case nodes.heading: return `${'#'.repeat(node.attrs.level)}${node.attrs.space ?? ' '}${inlineText(node)}`;
    case nodes.horizontal_rule: return '---';
    case nodes.code_block: return codeSource(node, followed);
    // T3's `walkBlockquote`: each line of the quote begins with the quote's prefix.
    case nodes.blockquote: {
      const lines = [];
      node.forEach((child, _offset, index) => lines.push(`${node.attrs.prefix ?? '> '}${blockText(child, index < node.childCount - 1)}`));
      return lines.join('\n');
    }
    // T3's `walkList`: each item its prefix, then its blocks a line apart; a list inside it writes its own prefixes.
    case nodes.bullet_list: case nodes.ordered_list: {
      const items = [];
      node.forEach(item => {
        const parts = [];
        item.forEach((child, _offset, index) => parts.push(blockText(child, index < item.childCount - 1)));
        items.push(`${itemPrefix(item)}${parts.join('\n')}`);
      });
      return items.join('\n');
    }
    default: return node.textContent;
  }
}
// T3's `serializeDoc`: blocks a line apart; after a list or a quote, a blank line before the paragraph that follows it,
// as a second ⏎ left it (`needsBlankLineBetween`).
const LISTS = () => [nodes.bullet_list, nodes.ordered_list];
function blankBetween(blocks, index) {
  const previous = blocks[index - 1];
  const block = blocks[index];
  const emptyParagraph = node => node?.type === nodes.paragraph && node.content.size === 0;
  if (LISTS().includes(previous.type)) {
    let next = index;
    while (emptyParagraph(blocks[next])) next += 1;
    return blocks[next]?.type === nodes.paragraph;
  }
  if (previous.type === nodes.blockquote) return block.type === nodes.paragraph && block.content.size > 0;
  return false;
}
function blocksText(parent) {
  const blocks = [];
  parent.forEach(block => blocks.push(block));
  let out = '';
  blocks.forEach((block, index) => {
    if (index > 0) out += blankBetween(blocks, index) ? '\n\n' : '\n';
    out += blockText(block, index < blocks.length - 1);
  });
  return out;
}
export const toText = doc => blocksText(doc);

// ---- Typing rules ------------------------------------------------------------------------------------------------------
// The match begins with the character before the opening marker (or the line's start); the character typed last, which
// closes it, is not inserted: the rule's transaction stands in its place.
function markRule(pattern, type, attrs = null) {
  return new pm.InputRule(pattern, (state, match, start, end) => {
    const [, lead, text] = match;
    return state.tr.replaceWith(start + lead.length, end, schema.text(text, [type.create(attrs)])).removeStoredMark(type);
  }, { inCodeMark: false });
}
// A list, as T3's `listNormalizationPlugin` begins one: only from a marker at the very start of a line of the message's
// own (not inside a list or a quote, not indented), its marker and space kept on its item; anything else stays as typed.
const LIST_START = /^([-+*]|\d{1,9}[.)])([ \t])$/;
const listRule = new pm.InputRule(LIST_START, (state, match, start, end) => {
  const $start = state.doc.resolve(start);
  if ($start.depth !== 1 || $start.parent.type !== nodes.paragraph || $start.parentOffset !== 0) return null;
  const [, marker, space] = match;
  const type = /\d/.test(marker) ? nodes.ordered_list : nodes.bullet_list;
  const tr = state.tr.delete(start, end);
  let wrapped = null;
  pm.wrapInList(type, type === nodes.ordered_list ? { order: parseInt(marker, 10) || 1 } : null)(state.apply(tr), next => { wrapped = next; });
  if (!wrapped) return null;
  for (const step of wrapped.steps) tr.step(step);
  const $at = tr.doc.resolve(tr.mapping.map(start));
  for (let depth = $at.depth; depth > 0; depth -= 1) {
    if ($at.node(depth).type === nodes.list_item) { tr.setNodeMarkup($at.before(depth), null, { indent: '', marker, space }); break; }
  }
  return tr;
});
const rules = pm.inputRules({ rules: [
  listRule,
  pm.wrappingInputRule(/^(>)([ \t])$/, nodes.blockquote, match => ({ prefix: `${match[1]}${match[2]}` })),
  pm.textblockTypeInputRule(/^(#{1,3})([ \t])$/, nodes.heading, match => ({ level: match[1].length, space: match[2] })),
  markRule(/(^|[\s(])\*\*([^*\s][^*]*?)\*\*$/, marks.strong),
  markRule(/(^|[\s(])\*([^*\s][^*]*?)\*$/, marks.em, { marker: '*' }),
  markRule(/(^|[\s(])_([^_\s][^_]*?)_$/, marks.em, { marker: '_' }),
  markRule(/(^|[\s(])`([^`]+)`$/, marks.code),
] });
// (Rules never fire in a code block: ProseMirror's own default, `inCode` false.)

// ---- Code blocks (T3's `convertCodeFenceOnEnter`, its indented new line, closing fence, two empty lines) ----------------
const inCode = state => state.selection.$from.parent.type.spec.code === true && state.selection.$from.sameParent(state.selection.$to);
function fenceToBlock(state, dispatch) {
  const { $from, empty } = state.selection;
  if (!empty || $from.depth !== 1 || $from.parent.type !== nodes.paragraph || $from.parentOffset !== $from.parent.content.size) return false;
  const open = OPEN_FENCE.exec($from.parent.textContent);
  if (!open || (open[1][0] === '`' && open[2].includes('`'))) return false;
  if (dispatch) {
    const start = $from.before();
    const tr = state.tr.replaceWith(start, $from.after(), codeBlock(open[1], open[2], ''));
    dispatch(tr.setSelection(pm.TextSelection.create(tr.doc, start + 1)).scrollIntoView());
  }
  return true;
}
// Leaves the block: its content up to `keep` stays, a paragraph after it takes the caret; `close`, the closing line typed,
// kept on the block (T3's `close`), else none.
function leaveBlock(state, dispatch, keep, close = '') {
  const { $from } = state.selection;
  const start = $from.start();
  const block = $from.parent;
  const tr = state.tr;
  if (close) tr.setNodeMarkup($from.before(), null, { ...block.attrs, close });
  // A block left with nothing in it goes, a paragraph in its place.
  if (!keep) {
    tr.replaceWith($from.before(), $from.after(), nodes.paragraph.create());
    dispatch(tr.setSelection(pm.TextSelection.create(tr.doc, $from.before() + 1)).scrollIntoView());
    return true;
  }
  if (keep < block.content.size) tr.delete(start + keep, start + block.content.size);
  const after = tr.mapping.map($from.after());
  tr.insert(after, nodes.paragraph.create());
  dispatch(tr.setSelection(pm.TextSelection.create(tr.doc, after + 1)).scrollIntoView());
  return true;
}
function codeEnter(state, dispatch) {
  if (!inCode(state)) return false;
  const { $from, $to } = state.selection;
  const text = $from.parent.textContent;
  const offset = $from.parentOffset;
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1;
  const line = text.slice(lineStart, offset);
  const atEnd = $to.parentOffset === text.length;
  if (dispatch && atEnd && isClosingFence(line, $from.parent.attrs.fence || '```')) return leaveBlock(state, dispatch, Math.max(0, lineStart - 1), `\n${line}`);
  if (dispatch && atEnd && line === '' && text.slice(0, offset).endsWith('\n\n')) return leaveBlock(state, dispatch, offset - 2);
  const indent = /^[ \t]*/.exec(text.slice(lineStart))[0];
  if (dispatch) dispatch(state.tr.insertText(`\n${indent.slice(0, Math.max(0, offset - lineStart))}`, $from.pos, $to.pos).scrollIntoView());
  return true;
}
// Backspace at a block's very start: its lines, paragraphs again.
function unwrapCode(state, dispatch) {
  const { $from, empty } = state.selection;
  if (!empty || !$from.parent.type.spec.code || $from.parentOffset !== 0) return false;
  if (dispatch) {
    const lines = $from.parent.textContent.split('\n').map(paragraph);
    const tr = state.tr.replaceWith($from.before(), $from.after(), lines);
    dispatch(tr.setSelection(pm.TextSelection.create(tr.doc, $from.before() + 1)).scrollIntoView());
  }
  return true;
}
// ↓ on a block's last line, or ↑ on its first, where nothing is beyond it: a paragraph there takes the caret.
function arrowOut(direction) {
  return (state, dispatch) => {
    if (!inCode(state) || !state.selection.empty) return false;
    const { $from } = state.selection;
    const text = $from.parent.textContent;
    const down = direction > 0;
    if (down ? text.indexOf('\n', $from.parentOffset) >= 0 : text.lastIndexOf('\n', $from.parentOffset - 1) >= 0) return false;
    const index = $from.index($from.depth - 1);
    const parent = $from.node($from.depth - 1);
    if (down ? index < parent.childCount - 1 : index > 0) return false;
    if (dispatch) {
      const at = down ? $from.after() : $from.before();
      const tr = state.tr.insert(at, nodes.paragraph.create());
      dispatch(tr.setSelection(pm.TextSelection.create(tr.doc, at + 1)).scrollIntoView());
    }
    return true;
  };
}
// T3's `nextOrderedMarkerText`: the next number ("3." after "2.", "4)" after "3)"); a bullet stays the bullet it was.
const nextMarker = marker => { const number = /^(\d+)([.)])$/.exec(marker); return number ? `${Number(number[1]) + 1}${number[2]}` : marker; };
const numbered = marker => /^\d+[.)]$/.test(marker);
// T3's `alignListItemWithSiblings` and `renumberFollowingItems` (`composer-rich-text-doc.ts`): the item the caret is in
// takes the indent of the item before it (else after it) and that item's marker, the next number after a numbered one;
// the numbered items after it carry on from it.
function alignItem(tr) {
  const $pos = tr.selection.$from;
  if ($pos.depth < 3 || $pos.node(-1).type !== nodes.list_item) return;
  const item = $pos.node(-1);
  const list = $pos.node(-2);
  const index = $pos.index(-2);
  const sibling = index > 0 ? list.child(index - 1) : index + 1 < list.childCount ? list.child(index + 1) : null;
  if (!sibling) return;
  const marker = typeof sibling.attrs.marker === 'string' ? sibling.attrs.marker : '-';
  const attrs = { ...item.attrs, indent: sibling.attrs.indent, marker: index > 0 && numbered(marker) ? nextMarker(marker) : marker };
  tr.setNodeMarkup($pos.before(-1), undefined, attrs);
  if (!numbered(attrs.marker)) return;
  const listPos = $pos.before(-2);
  let pos = listPos + 1;
  let previous = attrs.marker;
  tr.doc.nodeAt(listPos).forEach((child, _, at) => {
    if (at > index) {
      previous = nextMarker(previous);
      if (child.attrs.marker !== previous) tr.setNodeMarkup(pos, undefined, { ...child.attrs, marker: previous });
    }
    pos += child.nodeSize;
  });
}
// T3's `splitOrLiftListItem`, which its Enter that does not send runs in a list item (`ComposerPromptEditorTiptap.tsx`):
// the item split, the new one with a single space after its marker and aligned with its siblings; or, where the split
// does not apply (an empty item), the empty item lifted out of its list.
function splitOrLift(state, dispatch) {
  const $from = state.selection.$from;
  if ($from.depth < 2 || $from.node(-1).type !== nodes.list_item) return false;
  const empty = $from.parent.content.size === 0;
  const move = (inner, done) => pm.splitListItem(nodes.list_item, { space: ' ' })(inner, done) || (empty && pm.liftListItem(nodes.list_item)(inner, done));
  if (!dispatch) return move(state);
  return move(state, tr => { alignItem(tr); dispatch(tr.scrollIntoView()); });
}
const newLine = pm.chainCommands(splitOrLift, pm.baseKeymap.Enter);
// A chord of the page's commands that means nothing to the box goes past the editor to the page (`keys.js`): Delete
// Chat's ⇧⌘⌫, Terminal's ⌃`, Send in Background's ⌘⏎, Toggle Sidebar's ⌘B over no selection, Next Tab's ⌃Tab. ProseMirror's
// own keydown would keep most of them from the page whether it acts on them or not (its `captureKeyDown` takes every
// Backspace and Enter; its keymap ⌃` and ⌘B), and the page hears keys after the box (`keys.js`). T3 Code's rich box lets a
// bound app command run the same way (`ComposerPromptEditorTiptap.tsx` `handleDOMEvents.keydown`, `hasCommandForKeyDown`;
// `keybindings.ts` `isRichTextBoldShortcut`: "With no selection an app binding on the chord wins"). The box keeps its own
// (`ownChord`): undo and redo, select all and the clipboard, the caret's moves and deletions (an arrow or ⌫ with one of ⌘,
// ⌥ or ⌃, ⇧ extending the selection; a Mac field's ⌃ letters), a new line (⇧⏎, ⌥⏎), and a mark's chord (⌘B, ⌘I, ⌃`) over
// selected text.
const MAC = typeof navigator !== 'undefined' && /Mac|iP(hone|[oa]d)/.test(navigator.platform);
const MOVES = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);
const EMACS = new Set(['KeyA', 'KeyB', 'KeyD', 'KeyE', 'KeyF', 'KeyH', 'KeyK', 'KeyL', 'KeyN', 'KeyO', 'KeyP', 'KeyT', 'KeyV', 'KeyY']);
function ownChord(event, selected) {
  const held = Number(event.metaKey) + Number(event.altKey) + Number(event.ctrlKey);
  if (MOVES.has(event.key)) return held <= 1;
  if (event.key === 'Backspace' || event.key === 'Delete') return held <= 1 && !(event.shiftKey && held === 1);
  if (event.key === 'Enter') return !event.metaKey && !event.ctrlKey;
  const primary = MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  if (primary && !event.altKey) {
    if (['KeyZ'].includes(event.code)) return true;
    if (!event.shiftKey && ['KeyY', 'KeyA', 'KeyC', 'KeyV', 'KeyX'].includes(event.code)) return true;
    if (!event.shiftKey && ['KeyB', 'KeyI'].includes(event.code)) return selected;
  }
  if (event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
    if (event.code === 'Backquote') return selected;
    if (MAC && EMACS.has(event.code)) return true;
  }
  return false;
}
// Escape belongs to the page, as in the plain textarea: ProseMirror's default selects the parent node and its keydown
// handler (`captureKeyDown`) swallows the key before it can reach the page's turn-stop handler.
const { Escape: _parentNode, ...baseKeys } = pm.baseKeymap;
const formatKeys = pm.keymap({
  'Mod-z': pm.undo, 'Shift-Mod-z': pm.redo, 'Mod-y': pm.redo, Backspace: pm.chainCommands(pm.undoInputRule, unwrapCode),
  'Mod-b': pm.toggleMark(marks.strong), 'Mod-i': pm.toggleMark(marks.em), 'Ctrl-`': pm.toggleMark(marks.code),
  Enter: newLine, 'Shift-Enter': newLine, 'Alt-Enter': newLine,
  ArrowDown: arrowOut(1), ArrowUp: arrowOut(-1),
});

let sheet = null;
function styles() {
  if (sheet) return;
  sheet = document.createElement('link');
  sheet.rel = 'stylesheet';
  sheet.href = './final-compose/rich.css';
  document.head.append(sheet);
}

/**
 * The editor over `textarea`. `hooks`: `keydown(event)`, `paste(event)`, `blur()`, the composer's own; `menuOpen()`,
 * whether its @, / or $ list is open (it takes the keys first); `placeholder()` and
 * `editable()`, read at each drawing; `attributes()`, the box's names for a screen reader.
 */
export function mountRich(textarea, hooks) {
  styles();
  const host = document.createElement('div');
  host.className = 'composer-rich-host';
  textarea.after(host);
  let quiet = false;
  const view = new pm.EditorView(host, {
    state: pm.EditorState.create({ doc: textToDoc(textarea.value), plugins: [rules, formatKeys, pm.keymap(baseKeys), pm.history()] }),
    editable: () => hooks.editable(),
    attributes: state => ({
      class: 'composer-rich markdown', role: 'textbox', 'aria-multiline': 'true', spellcheck: 'true', 'data-placeholder': hooks.placeholder() || '',
      ...(state.doc.childCount === 1 && state.doc.firstChild.type === nodes.paragraph && !state.doc.firstChild.content.size ? { 'data-empty': '' } : {}),
      ...hooks.attributes(),
    }),
    nodeViews: { code_block: node => codeView(node) },
    handleKeyDown: (editorView, event) => {
      // An input method's composition is its own (key 229 is Safari's confirming Enter): nothing here takes it.
      if (event.isComposing || event.keyCode === 229) return false;
      if (hooks.menuOpen()) { hooks.keydown(event); return event.defaultPrevented; }
      // The composer's keys first, Enter's sending and Tab's among them, wherever the caret is (the header).
      hooks.keydown(event);
      if (event.defaultPrevented) return true;
      // An Enter the composer did not send: a fence made a block, a block's own new line, else the keymap's (a list's next
      // item, a new paragraph). ⌘Enter it did not send does nothing, in a block as outside one: ProseMirror's `exitCode`
      // would leave the block, a key acting there unlike anywhere else in the box.
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) return true;
      if (event.key === 'Enter') return fenceToBlock(editorView.state, editorView.dispatch) || codeEnter(editorView.state, editorView.dispatch);
      return false;
    },
    handlePaste: (editorView, event) => {
      hooks.paste(event);
      if (event.defaultPrevented) return true;
      const text = event.clipboardData?.getData('text/plain');
      if (!text) return false;
      // Text pasted goes in as it stands: in a code block as text, elsewhere a paragraph a line, its fences blocks.
      const { state } = editorView;
      const tr = inCode(state) ? state.tr.insertText(text) : state.tr.replaceSelection(new pm.Slice(textToDoc(text).content, 1, 1));
      editorView.dispatch(tr.scrollIntoView());
      return true;
    },
    handleDOMEvents: {
      keydown: (editorView, event) => {
        if (event.isComposing || event.keyCode === 229) return false;
        if (event.key === 'Escape') { hooks.keydown(event); return true; }
        // A page command's chord the box has no use for: the composer's own keys first, then the editor leaves it alone,
        // calling no `preventDefault`, so the page's command runs (above).
        if ((event.metaKey || event.ctrlKey || event.altKey) && !ownChord(event, !editorView.state.selection.empty) && hooks.appKey?.(event)) {
          hooks.keydown(event);
          return true;
        }
        return false;
      },
      blur: () => { hooks.blur(); return false; },
      // A file from Finder or from Files is the composer's (`drop` on the box): the editor puts nothing in for it.
      drop: (editorView, event) => [...(event.dataTransfer?.types || [])].some(type => type === 'Files' || type === 'application/x-poly-path'),
    },
    dispatchTransaction(tr) {
      const state = view.state.apply(tr);
      view.updateState(state);
      if (tr.docChanged && !quiet) {
        textarea.value = toText(state.doc);
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      }
    },
  });

  // ---- The text: what the composer reads and writes -------------------------------------------------------------------
  // What a change made by the composer itself writes is already in the textarea: no event goes back to it.
  function replaceDoc(doc, addToHistory = false) {
    quiet = true;
    try {
      const tr = view.state.tr.replaceWith(0, view.state.doc.content.size, doc.content);
      tr.setSelection(pm.TextSelection.atEnd(tr.doc));
      view.dispatch(addToHistory ? tr : tr.setMeta('addToHistory', false));
    } finally { quiet = false; }
  }
  // The text of the caret's block up to the caret, after a newline where it is not the message's first, so that a `/`
  // counts only at the start; null for a selection.
  function before() {
    const { $from, empty } = view.state.selection;
    if (!empty) return null;
    if (!$from.parent.isTextblock) return '';
    const own = $from.parent.textBetween(0, $from.parentOffset, '\n', leaf => (leaf.type === nodes.hard_break ? '\n' : '￼'));
    return view.state.doc.firstChild === $from.node(1) && $from.depth === 1 ? own : `\n${own}`;
  }
  function after() {
    const { $to } = view.state.selection;
    if (!$to.parent.isTextblock) return '';
    const own = $to.parent.textBetween($to.parentOffset, $to.parent.content.size, '\n', leaf => (leaf.type === nodes.hard_break ? '\n' : '￼'));
    return view.state.doc.lastChild === $to.node(1) && $to.depth === 1 ? own : `${own}\n`;
  }
  return {
    dom: view.dom,
    before,
    // The caret is on the box's first line, or its last (↑ and ↓ through the chat's messages).
    firstLine: () => !String(before() ?? '\n').includes('\n'),
    lastLine: () => !after().includes('\n'),
    // Each insertion is a step of the editor's own undo (⌘Z), as every reference's box keeps it.
    replaceBefore(count, text) {
      const { from } = view.state.selection;
      view.dispatch(view.state.tr.insertText(text, Math.max(0, from - count), from).scrollIntoView());
    },
    // At the caret, after a space; or on its own line, the caret on the line after it, as the textarea puts it.
    insert(text, ownLine) {
      const { state } = view;
      if (!text) return;
      if (ownLine) {
        const tr = state.tr.deleteSelection();
        const { $from } = tr.selection;
        if ($from.parent.type.spec.code) { tr.insertText(`${$from.parentOffset && $from.parent.textContent[$from.parentOffset - 1] !== '\n' ? '\n' : ''}${text}\n`); view.dispatch(tr.scrollIntoView()); return; }
        const lineStart = !$from.parentOffset || $from.nodeBefore?.type === nodes.hard_break;
        const slice = new pm.Slice(textToDoc(text).content, 1, 1);
        if (!lineStart) tr.split(tr.selection.from);
        tr.replaceSelection(slice).split(tr.selection.from);
        view.dispatch(tr.scrollIntoView());
        return;
      }
      const { $from } = state.selection;
      const previous = $from.parent.textBetween(Math.max(0, $from.parentOffset - 1), $from.parentOffset, '\n', '￼');
      view.dispatch(state.tr.insertText(`${previous && !/\s/.test(previous) ? ' ' : ''}${text}`).scrollIntoView());
    },
    // Lines put back ahead of what is typed, the caret after them.
    prepend(text) {
      const head = textToDoc(text).content;
      const tr = view.state.tr.insert(0, head);
      view.dispatch(tr.setSelection(pm.TextSelection.near(tr.doc.resolve(head.size), -1)).scrollIntoView());
    },
    // The textarea's text, written by the composer: a draft read, the box emptied by a send (no undo step), or a recalled
    // message (`undoable`, so that ⌘Z takes it back).
    setText(text, undoable = false) { replaceDoc(textToDoc(text), undoable); },
    focus() { view.focus(); },
    refresh() { view.setProps({}); },
    destroy() { view.destroy(); host.remove(); },
  };
}

// A code block in the box: the conversation's own frame (`chat.css`, `.code-block`), the language typed after its fence
// at its head where one was, its text in the code face with no spell check.
function codeView(node) {
  const dom = document.createElement('div');
  dom.className = 'code-block composer-code';
  const head = document.createElement('div');
  head.className = 'code-head';
  head.contentEditable = 'false';
  const pre = document.createElement('pre');
  const code = document.createElement('code');
  code.spellcheck = false;
  pre.append(code);
  const label = () => { const language = String(node.attrs.params || '').trim(); head.textContent = language; head.hidden = !language; };
  label();
  dom.append(head, pre);
  return {
    dom, contentDOM: code,
    update(next) {
      if (next.type !== node.type) return false;
      node = next;
      label();
      return true;
    },
    ignoreMutation: mutation => head.contains(mutation.target),
  };
}
