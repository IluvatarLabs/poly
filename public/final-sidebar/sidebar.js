// Lazy-loaded sidebar actions for multi-selection (selection bar, Remove from project, Archive) and ⇧Esc Clear all
// unreads. Loaded by `sidebar.js` on first use.
import { poly, shell } from '../core.js';
import { historySummaries, holdsWork, manyArchiveWords } from '../projects.js';
import { anyUnread, markAllRead } from '../sidebar.js';

const { el, icon } = poly.ui;

// What the selected chats can be given, Delete last (the row's menu and the bar's ⋯ alike).
export const selectedActions = ({ selection, render, archiveMany, removeSelectedFromProjects, deleteSelected }) => [
  { label: `Archive ${selection.size} selected…`, run: () => archiveMany([...selection]).then(() => {
    for (const id of [...selection]) if (!shell.chatSummary(id)) selection.delete(id);
    render();
  }).catch(shell.fail) },
  ...([...selection].some(id => {
    const chat = shell.chatSummary(id) || historySummaries.get(id);
    return chat && shell.projectById(chat.project) && !shell.projectById(chat.project).standalone;
  }) ? [{ label: 'Remove from project', run: () => removeSelectedFromProjects().catch(shell.fail) }] : []),
  '-',
  { label: `Delete ${selection.size} selected…`, danger: true, run: () => deleteSelected().catch(shell.fail) },
];
// One line over the list: how many are selected, their actions behind ⋯ (the sidebar's menu), and Clear selection.
export function selectionBar({ selection, render, selectedActions }) {
  if (!selection.size) return null;
  return el('div', { class: 'sidebar-selection', role: 'toolbar', 'aria-label': 'Selected chats' },
    el('span', { class: 'side-label' }, `${selection.size} selected`),
    el('button', { type: 'button', class: 'icon-btn', title: 'Selected chats actions', 'aria-label': 'Selected chats actions', 'aria-haspopup': 'menu', onclick: event => poly.ui.menu(event.currentTarget, selectedActions()) }, icon('more')),
    el('button', { type: 'button', class: 'icon-btn', title: 'Clear selection', 'aria-label': 'Clear selection', onclick: () => { selection.clear(); render(); } }, icon('close')));
}

export async function removeSelectedFromProjects({ selection, render }) {
  const before = [...selection].map(id => shell.chatSummary(id) || historySummaries.get(id))
    .filter(chat => chat && shell.projectById(chat.project) && !shell.projectById(chat.project).standalone)
    .map(chat => ({ id: chat.id, project: chat.project }));
  if (!before.length) return;
  const move = async (items, restore) => {
    const results = await Promise.allSettled(items.map(async item => {
      const answer = await poly.post(`/api/chats/${encodeURIComponent(item.id)}/move-project`, { project: restore ? item.project : null });
      if (answer.folders) throw new Error('The project’s folders changed. Use Move to project to review the additional folders.');
      if (!answer.chat) throw new Error('The engine did not return the moved chat.');
      return item;
    }));
    await shell.readProjects();
    if (items.some(item => item.id === poly.state.chatId)) await poly.openChat(poly.state.chatId);
    return {
      done: results.filter(result => result.status === 'fulfilled').map(result => result.value),
      errors: results.filter(result => result.status === 'rejected').map(result => result.reason.message),
    };
  };
  const result = await move(before, false);
  for (const item of result.done) selection.delete(item.id);
  let entry = null;
  if (result.done.length) {
    const again = async restore => {
      const answer = await move(result.done, restore);
      if (answer.errors.length) throw new Error(answer.errors.join('; '));
    };
    entry = poly.undo.push({ label: 'Project assignments restored', undo: () => again(true), redo: () => again(false) });
  }
  poly.ui.toast(`Removed ${result.done.length} chats from projects${result.errors.length ? `; ${result.errors.length} failed: ${result.errors.join('; ')}` : ''}`, {
    error: result.errors.length > 0, ...(entry ? { action: 'Undo', run: () => Promise.resolve(entry.undo()).catch(shell.fail) } : {}),
  });
  render();
}
export async function archiveMany(ids) {
  const chats = ids.map(id => shell.chatSummary(id) || historySummaries.get(id)).filter(chat => chat && !chat.archived);
  if (!chats.length) return;
  // Confirm via the engine's holdsWork check, naming any scheduled tasks that would be removed with the chats.
  const running = chats.some(holdsWork);
  if (!await poly.ui.confirm(await manyArchiveWords(chats, running))) return;
  const change = async (targets, archived, stop = false) => {
    const results = await Promise.allSettled(targets.map(async id => {
      const summary = await poly.post(`/api/chats/${encodeURIComponent(id)}/update`, { archived, stop });
      shell.applySummary(summary); return id;
    }));
    const failures = results.filter(result => result.status === 'rejected');
    if (failures.length) poly.ui.toast(failures.map(result => result.reason.message).join('; '), { error: true });
    return results.filter(result => result.status === 'fulfilled').map(result => result.value);
  };
  const done = await change(chats.map(chat => chat.id), true, running);
  // The window leaves an archived open chat first, as Archive of one does (`projects.js` `archiveChat`), so that the
  // notice with its Undo, which opening another chat takes away, is not taken away at once.
  if (poly.state.chatId && done.includes(poly.state.chatId) && poly.state.project) await poly.openProject(poly.state.project.id);
  if (done.length) {
    const restore = async value => {
      const changed = await change(done, value);
      if (changed.length !== done.length) throw new Error('Some chats could not be restored. See the reported errors.');
    };
    const entry = poly.undo.push({ location: { chatId: done[0] }, label: 'Archived chats restored', undo: () => restore(false), redo: () => restore(true) });
    if (done.length === chats.length) poly.ui.toast(`Archived ${done.length} chats`, { action: 'Undo', run: () => Promise.resolve(entry.undo()).catch(shell.fail) });
  }
}
// ⇧Esc (Clear all unreads): confirms once with a "Don’t ask me again" checkbox stored under `clear-unreads-ask`.
// Returns false when no chat is unread so the key propagates normally (`keys.js`).
export function clearAllUnreads() {
  if (!anyUnread()) return false;
  if (poly.store.get('clear-unreads-ask', true) === false) { markAllRead(); return true; }
  const skip = el('input', { type: 'checkbox' });
  shell.dialog({
    title: 'Clear all unreads?', submit: 'Clear all',
    body: [el('label', { class: 'pick-row' }, skip, el('span', null, 'Don’t ask me again'))],
  }).then(yes => {
    if (!yes) return;
    if (skip.checked) poly.store.set('clear-unreads-ask', false);
    markAllRead();
  }, shell.fail);
  return true;
}
