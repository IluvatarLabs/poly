// Lazy-loaded Sources popover for the sidebar's lower card (`lower.js`): renders attached files, file activity, MCP
// servers, and web searches on first use.
const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;

export function drawPop({ pop, openChat, paint, sourcesOf, servers, popChat, popAnchor, line, reconnect, manage, el, icon, poly }, force = false) {
  if (!pop.matches(':popover-open')) return;
  const chat = openChat();
  // Show each file's basename first and its shortened parent folder beside it (relative to `chat.cwd` when inside,
  // `~`-shortened otherwise, truncated from the left in CSS so trailing directories stay distinct); full path on hover.
  const root = chat?.cwd ? `${String(chat.cwd).replace(/\\/g, '/').replace(/\/+$/, '')}/` : null;
  const splitPath = raw => {
    const normalized = String(raw || '').replace(/\\/g, '/').replace(/\/+$/, '');
    const relative = root && normalized.startsWith(root) ? normalized.slice(root.length) : normalized;
    const compact = relative.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~');
    const slash = compact.lastIndexOf('/');
    if (slash < 0) return { name: compact || String(raw || ''), dir: '' };
    return { name: compact.slice(slash + 1), dir: compact.slice(0, slash) || '/' };
  };
  const fileLabel = raw => {
    const { name, dir } = splitPath(raw);
    return el('span', { class: 'lower-file' },
      el('span', { class: 'lower-file-name' }, name),
      // LRM guards keep leading `~/` and `/` in left-to-right order while `direction: rtl` elides from the left.
      dir ? el('span', { class: 'lower-file-dir' }, `\u200E${dir}\u200E`) : null);
  };
  const sources = sourcesOf(chat);
  const live = servers && popChat === poly.state.chatId ? servers : sources.servers;
  const calls = new Map(sources.servers.map(server => [`${server.agent}:${server.name}`, server.calls]));
  const nodes = [el('h3', { class: 'group-title' }, 'Sources')];
  for (const file of sources.files) {
    const raw = file.name || file.file || '';
    nodes.push(el('div', { class: 'lower-line', title: raw },
      icon('image'), fileLabel(raw), el('span', { class: 'lower-end' }, el('span', { class: 'lower-word' }, 'Attached'))));
  }
  const activities = { read: 'Read', created: 'Created', changed: 'Changed', deleted: 'Deleted' };
  for (const file of sources.activity || []) {
    nodes.push(el('button', {
      type: 'button', class: 'lower-line', title: file.path,
      disabled: file.activity === 'deleted',
      onclick: () => { pop.hidePopover(); poly.workbench.openFile(file.path); },
    },
    icon('file'), fileLabel(file.path),
    el('span', { class: 'lower-end' }, el('span', { class: 'lower-word' }, activities[file.activity] || ''))));
  }
  for (const server of live) {
    const count = server.calls || calls.get(`${server.agent}:${server.name}`) || 0;
    const end = [count ? el('span', { class: 'lower-count' }, plural(count, 'call', 'calls')) : null, server.status ? el('span', { class: 'lower-word' }, server.status) : null,
      server.agent === 'claude' && server.status === 'failed' ? el('button', { type: 'button', class: 'btn lower-small', onclick: () => reconnect(server) }, 'Reconnect') : null];
    nodes.push(line({ mark: 'code', label: server.name, end }));
  }
  if (sources.searches.length) {
    nodes.push(line({ mark: 'globe', label: 'Web search', end: [el('span', { class: 'lower-count' }, plural(sources.searches.length, 'search', 'searches'))] }));
    for (const search of sources.searches) nodes.push(el('p', { class: 'lower-query', title: search }, search));
  }
  nodes.push(line({ mark: 'settings', label: 'Manage MCP servers…', run: manage }));
  paint(pop, nodes, force);
  const box = popAnchor.getBoundingClientRect();
  const width = Math.min(Math.max(box.width, 340), 440, window.innerWidth - 24);
  pop.style.setProperty('width', `${width}px`);
  pop.style.setProperty('left', `${Math.max(12, Math.min(box.left, window.innerWidth - width - 12))}px`);
  pop.style.setProperty('bottom', `${Math.max(12, window.innerHeight - box.top + 4)}px`);
}
