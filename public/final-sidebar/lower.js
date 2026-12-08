// Lazy-loaded Sources popover for the sidebar's lower card (`lower.js`): renders attached files, file activity, MCP
// servers, and web searches on first use.
const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;

export function drawPop({ pop, openChat, paint, sourcesOf, servers, popChat, popAnchor, line, reconnect, manage, el, icon, poly }, force = false) {
  if (!pop.matches(':popover-open')) return;
  const chat = openChat();
  // A file the CLI names by its full path is shown as the others, from the chat's folder; its full path on hover.
  const root = chat?.cwd ? `${chat.cwd.replace(/\/+$/, '')}/` : null;
  const inFolder = path => (root && String(path).startsWith(root) ? String(path).slice(root.length) : path);
  const sources = sourcesOf(chat);
  const live = servers && popChat === poly.state.chatId ? servers : sources.servers;
  const calls = new Map(sources.servers.map(server => [`${server.agent}:${server.name}`, server.calls]));
  const nodes = [el('h3', { class: 'group-title' }, 'Sources')];
  for (const file of sources.files) nodes.push(line({ mark: 'image', label: file.name || file.file, end: [el('span', { class: 'lower-word' }, 'Attached')] }));
  const activities = { read: 'Read', created: 'Created', changed: 'Changed', deleted: 'Deleted' };
  for (const file of sources.activity || []) nodes.push(el('button', { type: 'button', class: 'lower-line', title: file.path,
    disabled: file.activity === 'deleted', onclick: () => { pop.hidePopover(); poly.workbench.openFile(file.path); } },
  icon('file'), el('span', { class: 'lower-label' }, inFolder(file.path)), el('span', { class: 'lower-word' }, activities[file.activity])));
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
  const width = Math.min(Math.max(box.width, 280), window.innerWidth - 24);
  pop.style.setProperty('width', `${width}px`);
  pop.style.setProperty('left', `${Math.max(12, Math.min(box.left, window.innerWidth - width - 12))}px`);
  pop.style.setProperty('bottom', `${Math.max(12, window.innerHeight - box.top + 4)}px`);
}
