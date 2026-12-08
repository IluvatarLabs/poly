// Mermaid and KaTeX for the page (`rich.js`), run in this frame, whose own policy lets the inline styles Mermaid lays a
// drawing out with apply here (`server/routes.ts`, `DIAGRAM_HEADERS`). The page calls `drawDiagram` and `katex` here.
import { katex, mermaid } from './diagrams.js';

// Minimum typography floor: keep all diagram text at or above 12 px (`--text-xs`). Mermaid 11.4.1 defaults some labels
// to 10 and 11 px. Where config options exist, set them directly: Gantt tasks and sections (`gantt.fontSize`,
// `sectionFontSize`, 11), git graph commit/tag labels, and packet bytes (theme variables, "10px"). Where only CSS rules
// control the size, use `themeCSS`, which Mermaid appends after its own `<style>` rules before layout and measurement:
// class diagram text and labels, ER diagram edge labels, state diagram text/notes/labels, and axis ticks (d3's 10 px
// `font-size`, which CSS overrides).
const LEAST = '12px';
const FLOOR_CSS = `${['g.classGroup text', '.classLabel .label', '.edgeTerminals', 'g.stateGroup text', '.state-note text', '.stateLabel text', '.tick text'].join(', ')} { font-size: ${LEAST}; }`;
const FLOOR = { gantt: { fontSize: 12, sectionFontSize: 12 }, themeVariables: { commitLabelFontSize: LEAST, tagLabelFontSize: LEAST, packet: { byteFontSize: LEAST } }, themeCSS: FLOOR_CSS };

let queue = Promise.resolve();
let count = 0;
// One diagram at a time, its look set just before it is drawn, since Mermaid's settings are global (Orca's
// `MermaidBlock.tsx`, `enqueueRender`, with its `suppressErrorRendering`, so a failed drawing leaves nothing behind).
window.drawDiagram = (text, dark) => {
  count += 1;
  const id = `diagram-${count}`;
  const run = queue.then(async () => {
    mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', suppressErrorRendering: true, theme: dark ? 'dark' : 'default', flowchart: { htmlLabels: false }, ...FLOOR });
    return (await mermaid.render(id, text)).svg;
  });
  queue = run.catch(() => {});
  return run;
};
window.katex = katex;
