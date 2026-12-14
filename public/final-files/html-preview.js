// Sandboxed HTML preview wrapper for the browser backup (`npm start`): receives HTML text from Poly's page over
// `postMessage` and renders it inside an inner sandboxed `srcdoc` iframe so user scripts/styles run under this
// document's preview CSP (`server/routes.ts`, `HTML_PREVIEW_HEADERS`) with an opaque origin and zero access to Poly.
(() => {
  const frame = document.getElementById('frame');
  if (!frame) return;
  window.addEventListener('message', event => {
    if (event.source !== window.parent) return;
    if (!event.data || event.data.type !== 'poly-html-preview' || typeof event.data.html !== 'string') return;
    frame.srcdoc = event.data.html;
  });
  window.parent.postMessage({ type: 'poly-html-preview-ready' }, '*');
})();
