// Math and Mermaid diagrams, for replies (`conversation.js`) and a Markdown file's Preview and Side by side
// (`final-files/markdown-preview.js`, `renderMarkdown`): one math syntax read the same by both, and both libraries run in
// a frame of the page's own (`diagram-frame.html`), made with the first formula or diagram drawn. Mermaid lays a drawing
// out with inline styles (its `<style>` and `style` attributes, `render` in `diagrams.js`) and offers no way to run
// under a policy that refuses them: its `securityLevel: 'sandbox'` draws in an `about:blank` frame, which takes the
// page's policy, and gives back a frame with a `style` attribute and a `data:` address the page refuses. So it runs as
// GitHub runs it, in a frame of its own whose policy lets those styles apply there alone (`server/routes.ts`,
// `DIAGRAM_HEADERS`), and the page shows the drawing it gives back as an image.
import { poly } from '../core.js';

// ---- Math: one syntax for replies, Side by side and Preview ------------------------------------------------------------
// KaTeX's auto-render delimiters (`$$…$$` and `\[…\]` display, `\(…\)` inline) with the single dollar GitHub's and T3
// Code's Markdown take for inline math: `$…$` on one line, no space just inside either dollar and no digit just after
// the closing one, so that "$5 and $10" stays text (Pandoc's `tex_math_dollars`).
const INLINE = [
  [/^\$\$((?:\\[\s\S]|[^\\$]|\$(?!\$))+?)\$\$/, true],
  [/^\\\[([\s\S]+?)\\\]/, true],
  [/^\\\(([\s\S]+?)\\\)/, false],
  [/^\$([^\s$](?:[^\n$]*?[^\s$])?)\$(?!\d)/, false],
];
/** The math `text` begins with, `{ raw, text, display }`; `{ raw }` alone for a `$$` that opens none, which stays text
 *  (so that its second dollar opens nothing either); or null. */
export function mathAt(text) {
  for (const [pattern, display] of INLINE) {
    const found = pattern.exec(text);
    if (found && found[1].trim()) return { raw: found[0], text: found[1], display };
  }
  return text.startsWith('$$') ? { raw: '$$' } : null;
}
// A display block: a line that begins, after at most three spaces, with `$$` or `\[`, through the first line that ends
// with its closer (`$$`, `\]`), which may be the opening line itself; a closer inside a line is part of the formula, and
// an opening line closed inside itself opens no block (its math is inline). Unclosed, the block holds the rest of what
// holds it, as a fenced code block does (CommonMark 4.5): the one rule both parsers can read, since the Preview's parser
// sees one line ahead (`peekLine`, `@lezer/markdown`).
/** The block `line` opens, `{ close, text, closed }`, `text` the formula's part on that line; or null. */
export function mathOpens(line) {
  const found = /^ {0,3}(\$\$|\\\[)(.*)$/.exec(line);
  if (!found) return null;
  const close = found[1] === '$$' ? '$$' : '\\]', rest = found[2], at = rest.indexOf(close);
  if (at === -1) return { close, text: rest, closed: false };
  return rest.slice(at + close.length).trim() ? null : { close, text: rest.slice(0, at), closed: true };
}
/** A later line of a block that `close` closes: the formula's part on it, and whether it closes the block. */
export function mathCloses(line, close) {
  const end = line.trimEnd();
  return end.endsWith(close) ? { text: end.slice(0, -close.length), closed: true } : { text: line, closed: false };
}

// Marked's extension interface, which keeps math out of code spans and fenced code.
export const mathExtensions = [
  { name: 'math', level: 'block',
    // Where a block opens, so that the paragraph before it ends there; never inside a line.
    start(text) {
      for (const found of text.matchAll(/\n( {0,3}(?:\$\$|\\\[)[^\n]*)/g)) if (mathOpens(found[1])) return found.index;
      return undefined;
    },
    tokenizer(src) {
      const lineEnd = from => { const end = src.indexOf('\n', from); return end === -1 ? src.length : end; };
      let end = lineEnd(0);
      const open = mathOpens(src.slice(0, end));
      if (!open) return undefined;
      let { text, closed } = open;
      while (!closed && end < src.length) {
        const from = end + 1;
        end = lineEnd(from);
        const line = mathCloses(src.slice(from, end), open.close);
        text += `\n${line.text}`;
        closed = line.closed;
      }
      return { type: 'math', raw: src.slice(0, Math.min(src.length, end + 1)), text, display: true, closed };
    } },
  { name: 'mathInline', level: 'inline', start: text => text.search(/\$|\\[(\[]/), tokenizer(src) {
    const found = mathAt(src);
    if (!found) return undefined;
    return found.text === undefined ? { type: 'text', raw: found.raw, text: found.raw } : { type: 'mathInline', ...found };
  } },
];

// ---- The frame Mermaid and KaTeX run in ----------------------------------------------------------------------------------
let frame = null;
const library = () => frame ||= new Promise((resolve, reject) => {
  const node = document.createElement('iframe');
  node.className = 'md-diagram-frame';
  node.title = 'Diagrams';
  node.tabIndex = -1;
  node.setAttribute('aria-hidden', 'true');
  node.setAttribute('sandbox', 'allow-scripts allow-same-origin');
  node.addEventListener('load', () => {
    const win = node.contentWindow;
    if (typeof win?.drawDiagram === 'function' && win.katex) { resolve(win); return; }
    node.remove();
    reject(new Error('Diagrams and math could not load.'));
  }, { once: true });
  node.src = '/final-conversation/diagram-frame.html';
  document.body.append(node);
}).catch(error => { frame = null; throw error; });

export function renderMath(node, text, display) {
  node.textContent = text;
  library().then(win => { node.innerHTML = win.katex.renderToString(text, { displayMode: display, output: 'mathml', trust: false, throwOnError: true }); })
    .catch(error => { node.textContent = `${text}\nMath could not render: ${error.message}`; });
}

// Every diagram drawn, so that a change of look draws each again in it, as Orca's `MermaidBlock.tsx` renders again on
// `isDark`: Mermaid's own dark theme on a dark look, its default on a light one (as cmux's `shell.html` and Orca's
// `mermaid-config.ts` choose).
const drawn = new Set();
const sources = new WeakMap();
poly.on('theme', () => {
  for (const ref of drawn) {
    const node = ref.deref();
    if (node) draw(node); else drawn.delete(ref);
  }
});
function draw(node) {
  const { text, source } = sources.get(node);
  const dark = document.documentElement.dataset.theme === 'dark';
  library().then(win => win.drawDiagram(text, dark)).then(svg => {
    const image = document.createElement('img');
    // At the drawing's own size (Mermaid's `useMaxWidth` gives the drawing no width of its own), scrolling sideways where
    // it is wider than the reply, never shrunk (`chat.css` `.md-diagram`).
    const box = /viewBox="[-\d.]+ [-\d.]+ ([\d.]+) [\d.]+"/.exec(svg);
    if (box) image.width = Math.ceil(Number(box[1]));
    image.alt = 'Mermaid diagram';
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    for (const old of node.querySelectorAll(':scope > img, :scope > .md-diagram-note')) old.remove();
    node.prepend(image);
  }).catch(error => {
    for (const old of node.querySelectorAll(':scope > img, :scope > .md-diagram-note')) old.remove();
    source.open = true;
    const note = document.createElement('p');
    note.className = 'md-diagram-note';
    note.textContent = `Diagram could not render: ${error.message}`;
    node.prepend(note);
  });
}
export function renderDiagram(node, text) {
  const source = document.createElement('details');
  const label = document.createElement('summary'); label.textContent = 'Mermaid source';
  const code = document.createElement('pre'); code.textContent = text;
  source.append(label, code); node.append(source);
  sources.set(node, { text, source });
  drawn.add(new WeakRef(node));
  draw(node);
}
