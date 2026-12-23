// Settings' Storage dialog, loaded on first use from `settings.js`, whose helpers it takes by name.
import { poly, shell } from '../core.js';
import { formatSize } from '../final-files/folder-helpers.js';
import { button } from '../settings.js';
const { el } = poly.ui;
const size = bytes => formatSize(bytes) || 'Unavailable';

export async function showStorage() {
  const host = el('div', { class: 'dialog-scroll', 'aria-live': 'polite' });
  const refresh = button('Refresh', read);
  async function read() {
    refresh.disabled = true;
    host.replaceChildren(el('p', { class: 'pick-state' }, el('span', { class: 'spinner' }), 'Measuring storage'));
    try {
      const report = await poly.get('/api/frame/storage');
      const sum = archived => {
        const rows = report.chats.filter(chat => chat.archived === archived);
        return rows.some(row => row.bytes === null) ? null : rows.reduce((total, row) => total + row.bytes, 0);
      };
      const known = [sum(false), sum(true)];
      host.replaceChildren(el('p', { class: 'dialog-body' }, known.includes(null) ? 'Part of the chats could not be measured' : `${size(known[0] + known[1])} used by Poly’s chats`),
        el('dl', { class: 'keys-list' }, el('dt', null, 'Chats'), el('dd', null, size(sum(false))), el('dt', null, 'Archived chats'), el('dd', null, size(sum(true)))),
        el('h3', { class: 'group-title' }, 'Storage by folder'),
        el('dl', { class: 'keys-list' }, ...report.folders.flatMap(folder => [el('dt', { title: folder.path }, folder.label), el('dd', null, folder.error ? 'Unavailable' : size(folder.bytes))])),
        ...report.folders.filter(folder => folder.error).map(folder => el('p', { class: 'pick-state failed', role: 'alert' }, `${folder.label}: ${folder.error}`)));
    } catch (error) { host.replaceChildren(el('p', { class: 'pick-state failed', role: 'alert' }, error.message)); }
    finally { refresh.disabled = false; }
  }
  shell.dialog({ title: 'Storage', body: host, extra: [refresh], submit: 'Done', cancel: null });
  await read();
}
