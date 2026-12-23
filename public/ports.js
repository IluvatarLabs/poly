// The right panel's Ports: the listening TCP ports of the processes that work in the chat's project, on this Mac or on
// the project's machine (`GET /api/project-ports`), as Orca's Ports tab lists a workspace's
// (`ports/local-workspace-ports-panel.tsx`, `local-port-row.tsx`): each port with its process, a click opening it in
// the browser (this Mac's alone: Poly forwards no port from another machine). Read as the tab comes into view, again
// every 10 seconds while it shows, and by Refresh.
import { keepSame } from './core.js';

export function portsPanel(api, host) {
  const { el, icon } = api.ui;
  const root = el('div', { class: 'wb-ports' });
  const head = el('div', { class: 'wb-bar wb-ports-head' });
  const list = el('div', { class: 'wb-scroll', role: 'list', 'aria-label': 'Ports' });
  root.append(head, list);
  host.append(root);
  let answer = null;
  let failure = null;
  let reading = false;
  let shown = false;
  let timer = 0;
  const project = () => api.state.project || null;
  const refresh = el('button', { type: 'button', class: 'icon-btn', title: 'Refresh', 'aria-label': 'Refresh', onclick: () => read() }, icon('refresh'));
  // No time of reading: the list is read again every 10 seconds while it shows, as Orca's ports list keeps none
  // (`ports/local-workspace-ports-panel.tsx`); a read that fails says so in its place. Its bar is put up once: put up
  // again at each reading, its Refresh lost a press under way (WebKit drops the click of a button moved mid-press).
  head.append(el('span', { class: 'spacer' }), refresh);
  async function read() {
    const now = project();
    clearTimeout(timer);
    if (!now || reading) return;
    reading = true;
    draw();
    try {
      const data = await api.get(`/api/project-ports?projectId=${encodeURIComponent(now.id)}`);
      if (project()?.id === now.id) { answer = data; failure = null; }
    } catch (error) { if (project()?.id === now.id) failure = error.message; }
    finally {
      reading = false;
      draw();
      if (shown && document.visibilityState === 'visible') timer = setTimeout(read, 10_000);
    }
  }
  function draw() {
    const now = project();
    refresh.disabled = reading || !now;
    refresh.setAttribute('aria-busy', String(reading));
    if (!now) { list.replaceChildren(el('p', { class: 'wb-line' }, 'Add a project to continue.')); return; }
    if (failure) { list.replaceChildren(el('p', { class: 'wb-line' }, failure)); return; }
    if (!answer) { list.replaceChildren(el('p', { class: 'wb-line' }, 'Loading…')); return; }
    const local = !now.connection;
    const rows = answer.ports.map(port => {
      const ip = port.address ? port.address.replace(/^\[?(.*?)\]?$/, (_, a) => (a.includes(':') ? `[${a}]` : a)) : '';
      const address = `http://${ip && !['0.0.0.0', '[::]', '*'].includes(ip) ? ip : 'localhost'}:${port.port}`;
      // The bound address: 127.0.0.1 listens on this machine alone, 0.0.0.0 or :: beyond it.
      const bound = `${ip}:${port.port}`;
      const open = el('button', { type: 'button', class: 'wb-row wb-port', role: 'listitem', disabled: !local,
        title: [`Listening on ${bound}`, local ? `Open ${address}` : `On ${(api.state.connections || []).find(item => item.id === now.connection)?.name || now.connection}: Poly forwards no port`, port.cwd || ''].filter(Boolean).join('\n'),
        onclick: () => api.open('browser', { url: address }).catch(error => api.ui.toast(error.message, { error: true })) },
      el('span', { class: 'wb-port-number' }, bound),
      el('span', { class: 'wb-name' }, port.process || ''),
      el('span', { class: 'wb-caption' }, `PID ${port.pid}`),
      local ? icon('external') : null);
      return open;
    });
    // Each reading draws the list again, keeping the rows that read the same (a row's markup names the page it opens).
    keepSame(list, [...(rows.length ? rows : [el('p', { class: 'wb-line' }, 'No listening ports in this project')]),
      ...answer.warnings.map(warning => el('p', { class: 'wb-line', role: 'status' }, warning))]);
  }
  const seen = new IntersectionObserver(entries => {
    shown = entries.some(entry => entry.isIntersecting);
    if (shown) read(); else clearTimeout(timer);
  });
  seen.observe(root);
  const visible = () => { if (document.visibilityState === 'visible' && shown) read(); else clearTimeout(timer); };
  document.addEventListener('visibilitychange', visible);
  const off = api.on('route', () => { answer = null; failure = null; draw(); if (shown) read(); });
  draw();
  return () => { clearTimeout(timer); seen.disconnect(); document.removeEventListener('visibilitychange', visible); off?.(); };
}
