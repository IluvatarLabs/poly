// Project and chat actions: adding local or remote folders, importing projects, project and chat context menus, undo/redo
// for pins, renames, archives, and removals, archiving notifications, user tags, and local environment setup scripts and
// saved actions. Called by the sidebar, History, header, and command menu; the engine performs mutations and returns
// user-facing refusal messages. Also exports shared sidebar formatting helpers (ages, tag chips, machine labels) so
// `sidebar.js` and `history.js` share them without circular imports.
import { baseName, plural, poly, shell } from './core.js';
import { agentName, tagPie } from './marks.js';
import { chatCopyItems, connectionLabel } from './final-sidebar/shared.js';
export { baseName, plural };
export { agentMark, agentName } from './marks.js';
export { connectionMark, connectionLabel, STATE_WORDS, machineState } from './final-sidebar/shared.js';

const { el, icon, menu, toast } = poly.ui;
const enc = encodeURIComponent;
// Eight project icon colors; yellow, purple, and pink use mid-tone shades readable on both light and dark themes.
export const PROJECT_COLORS = {
  default: 'var(--muted)',
  red: 'var(--danger)',
  orange: 'var(--warning)',
  yellow: '#e0ac00',
  green: 'var(--success)',
  blue: 'var(--gemini)',
  purple: '#8046d9',
  pink: '#e04c91',
};
export function projectMark(project) {
  const appearance = project?.appearance || { icon: 'folder', color: 'default' };
  if (appearance.emoji) {
    return el('span', { class: 'project-emoji', role: 'img', 'aria-label': `${project?.name || 'Project'} ${appearance.emoji}` }, appearance.emoji);
  }
  const node = icon(appearance.icon);
  node.setAttribute('aria-label', `${appearance.color} ${appearance.icon}`);
  if (appearance.color !== 'default') node.style.color = PROJECT_COLORS[appearance.color] || PROJECT_COLORS.default;
  return node;
}
export const sameFolder = (a, b) => String(a || '').replace(/\/+$/, '') === String(b || '').replace(/\/+$/, '');
// Active shortcut label for a command, queried when drawing menus or tooltips rather than at load.
export const keyOf = id => poly.commands.keyLabel(id) || '';

// ---- What every sidebar file draws with ------------------------------------------------------------------------------
// Relative row age: "now", "4m", "2h", "3d", "5w", or "" when no valid timestamp is recorded.
export function age(iso) {
  if (!iso) return '';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return '';
  const minutes = Math.floor((Date.now() - parsed) / 60000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
  if (minutes < 10080) return `${Math.floor(minutes / 1440)}d`;
  return `${Math.floor(minutes / 10080)}w`;
}
// Relative label for a scheduled task's next run: today, tomorrow, weekday within a week, or medium date with short time.
export function nextRunLabel(date, now = new Date()) {
  const day = value => new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((day(date) - day(now)) / 864e5);
  const time = date.toLocaleTimeString(undefined, { timeStyle: 'short' });
  if (days === 0) return `Today at ${time}`;
  if (days === 1) return `Tomorrow at ${time}`;
  if (days > 1 && days < 7) return `${date.toLocaleDateString(undefined, { weekday: 'long' })} at ${time}`;
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}
export const TAG_COLORS = [
  ['grey', 'Grey'], ['blue', 'Blue'], ['amber', 'Amber'], ['green', 'Green'],
  ['red', 'Red'], ['purple', 'Purple'], ['teal', 'Teal'], ['pink', 'Pink'],
];
const TAG_COLOR_CYCLE = ['blue', 'green', 'amber', 'red', 'purple', 'teal', 'pink', 'grey'];
export function nextTagColor(tags = poly.state.settings?.tags || []) {
  return TAG_COLOR_CYCLE.find(value => !tags.some(tag => tag.color === value)) || TAG_COLOR_CYCLE[tags.length % TAG_COLOR_CYCLE.length];
}
function matchingTags(ids) {
  if (!ids?.length) return [];
  const held = new Set(ids);
  return (poly.state.settings?.tags || []).filter(tag => held.has(tag.id));
}
export function tagNames(ids) {
  return matchingTags(ids).map(tag => tag.name);
}
// Chat tag chips (colored swatch + tag name, in settings order), rendered on a row's second line so the title keeps line 1.
// Deleted tags no longer in settings are skipped; optional `max` caps shown chips with a `+N` overflow badge.
export function tagChips(ids, { max = Infinity } = {}) {
  const shown = matchingTags(ids);
  if (!shown.length) return null;
  const head = Number.isFinite(max) ? shown.slice(0, max) : shown;
  const extra = shown.length - head.length;
  const allNames = shown.map(tag => tag.name).join(', ');
  return el('span', { class: 'tag-chips', title: extra > 0 ? `Tags: ${allNames}` : null },
    ...head.map(tag => el('span', { class: 'tag-label', title: tag.name }, tagDot(tag, { title: false }), el('span', { class: 'tag-label-name' }, tag.name))),
    extra > 0 ? el('span', { class: 'tag-label tag-label-more', title: `Tags: ${allNames}` }, `+${extra}`) : null);
}
export function tagDots(ids, max = 3) {
  const shown = matchingTags(ids);
  if (!shown.length) return null;
  const head = shown.slice(0, max);
  const extra = shown.length - head.length;
  return el('span', { class: 'tag-dots', title: `Tags: ${shown.map(tag => tag.name).join(', ')}` },
    ...head.map(tag => tagDot(tag, { title: false })),
    extra > 0 ? el('span', { class: 'tag-dots-more' }, `+${extra}`) : null);
}
export const tagDot = (tag, { title = true } = {}) => el('span', {
  class: 'tag-dot', dataset: { color: tag.color || 'grey' }, title: title ? tag.name : null, 'aria-label': tag.name,
});
export const tagPieMark = ids => tagPie(matchingTags(ids));
// Remote host lookup, display name, and disconnected check; connection state labels live in `final-sidebar/shared.js`.
export const connectionOf = id => (id ? (poly.state.connections || []).find(connection => connection.id === id) || null : null);
export const machineName = id => connectionOf(id)?.name || String(id || '');
export const notConnected = project => Boolean(project?.connection) && connectionOf(project.connection)?.state !== 'connected';
// Format a project folder path, prefixing remote paths as "{machine}:{path}".
export const folderWords = (project, path) => (project?.connection ? `${machineName(project.connection)}:${path}` : path);
// Chats held by History (such as archived chats) that are not in the active sidebar list, keyed by id for menus/actions.
export const historySummaries = new Map();
// Side chats are kept separate from project chat lists (`core.js` `sidesApart`) but share the same chat menu wherever
// shown (tabs, Agents panel, History, sidebar). Their summaries are cached from events and fetched once on demand if needed.
const sideSummaries = new Map();
const sideInProjects = chatId => {
  for (const project of poly.state.projects || []) {
    const side = (project.sides || []).find(item => item.id === chatId);
    if (side) return side;
  }
  return null;
};
export const summaryOf = chatId => shell.chatSummary(chatId) || sideInProjects(chatId) || sideSummaries.get(chatId) || historySummaries.get(chatId)
  || (poly.state.chatId === chatId && poly.state.chat ? poly.state.chat : null);
export const isSideChat = chat => Boolean(chat?.sideParent && !String(chat.sideParent).startsWith('session:'));
async function sideSummary(chatId, parentId) {
  const known = summaryOf(chatId);
  if (known) return known;
  const state = (await poly.get(`/api/chats/${enc(chatId)}?after=${Number.MAX_SAFE_INTEGER}`))?.chat;
  if (!state?.id) return null;
  const summary = { ...state, sideParent: parentId };
  sideSummaries.set(chatId, summary);
  return summary;
}
// Still in the list where the person met it: a row of the sidebar, or a side chat not archived.
const listedNow = chatId => Boolean(shell.chatSummary(chatId)) || sideSummaries.get(chatId)?.archived === false;
// A text copied whose words come from the engine: the clipboard is written in the click that asked, with a promise of
// the words, as WebKit's asynchronous clipboard takes them; a refusal shows the engine's own words.
function copyLater(words, done) {
  const blob = words.then(text => new Blob([text], { type: 'text/plain' }));
  return navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })]).then(done, async error => {
    shell.fail(await words.then(() => error, failure => failure));
  });
}
export const copyText = (text, done = () => toast('Copied')) => navigator.clipboard.writeText(text).then(done, shell.fail);

// ---- Adding a project ------------------------------------------------------------------------------------------------
// Each machine's three ways in: Open Folder… (this Mac in the app: the system's folder panel; elsewhere Poly's folder
// browser), New Project… (a folder made with `git init`: this Mac in the app, the system's save panel; elsewhere the
// browser with a Name), Clone Repository…; their dialogs are `final-projects/dialogs.js`. A folder dropped, or given to
// the Dock icon, is added by its path (`project.add` with an argument).
export function openFolder(...args) { return import('./final-projects/dialogs.js').then(module => module.openFolder(...args)); }
export function newProject(...args) { return import('./final-projects/dialogs.js').then(module => module.newProject(...args)); }
export function cloneRepository(...args) { return import('./final-projects/dialogs.js').then(module => module.cloneRepository(...args)); }
export function startPrChat(...args) { return import('./final-projects/dialogs.js').then(module => module.startPrChat(...args)); }
// Adds a folder or resolves an existing project for it; `known` is true if the engine returned an already-listed project.
export async function addOne(path, name = null, extra = {}) {
  const project = await poly.post('/api/projects', { path, ...(name ? { name } : {}), ...extra });
  return { project, known: Boolean(shell.projectById(project.id)) };
}
// Open a new chat for newly added projects, or focus an existing project; `at` optionally inserts new projects at an index.
export async function afterAdding(added, { at = null } = {}) {
  await shell.readProjects();
  const fresh = added.filter(item => !item.known).map(item => item.project.id);
  if (fresh.length && at !== null) await placeProjects(fresh, at);
  const first = added[0];
  if (!first) return;
  if (first.known) await poly.openProject(first.project.id, { reveal: true, focus: true });
  else await poly.newChat(first.project.id, { reveal: true, focus: true });
}
// Add folders dropped onto the window or Dock icon, opening the first and reporting any refusals.
export async function addFolders(paths, { at = null } = {}) {
  const added = [];
  const refused = [];
  for (const path of paths) {
    try { added.push(await addOne(path)); } catch (error) { refused.push(error.message); }
  }
  await afterAdding(added, { at });
  if (refused.length) toast(refused.join(' '), { error: true });
}
// The add menu, built here for every place that offers it (the sidebar's + and This Mac's ⋯, a machine's menu, the
// Projects page): one machine's three items, null for this Mac, run by its commands; `away` (why the machine waits)
// disables them.
const connectedMachines = () => (poly.state.connections || []).filter(connection => connection.state === 'connected');
export function machineAddItems(connectionId = null, { away = null } = {}) {
  const command = (local, remote) => () => poly.commands.run(connectionId ? `${remote}:${connectionId}` : local);
  return [
    { label: 'Open Folder…', key: connectionId ? null : keyOf('project.add'), disabled: Boolean(away), title: away, run: command('project.add', 'connection.add-folder') },
    { label: 'New Project…', disabled: Boolean(away), title: away, run: command('project.new-folder', 'connection.new-project') },
    { label: 'Clone Repository…', disabled: Boolean(away), title: away, run: command('project.clone', 'connection.clone') },
  ];
}
// This Mac's mark, as the sidebar's machine row draws it.
export const localMark = () => el('span', { class: 'connection-mark', dataset: { tone: 'local' } }, icon('server'));
// A group per machine, this Mac first and then each connected machine, as Orca's menu offers its three for a host and
// Zed its entries per server; with no machine connected, the three alone. Import Projects… last.
export function addProjectItems() {
  const machines = connectedMachines();
  const groups = machines.length
    ? [{ heading: el('span', null, localMark(), 'This Mac') }, ...machineAddItems(null),
      ...machines.flatMap(connection => ['-', { heading: connectionLabel(connection.id, connection.name) }, ...machineAddItems(connection.id)])]
    : machineAddItems(null);
  return [...groups, '-', { label: 'Import Projects…', run: () => importProjects() }];
}
export const addProjectMenu = anchor => menu(anchor, addProjectItems());
// A machine's three commands for ⌘K (`connection.add-folder:{id}` and its two beside it), for each configured
// connection; one run while it is not connected says so.
const folderCommands = new Map();
function syncFolderCommands() {
  const connections = poly.state.connections || [];
  for (const [id, entry] of folderCommands) {
    const still = connections.find(connection => connection.id === id);
    if (!still || still.name !== entry.name) { entry.remove(); folderCommands.delete(id); }
  }
  for (const connection of connections) {
    if (folderCommands.has(connection.id)) continue;
    const { id, name } = connection;
    const there = run => () => (connectionOf(id)?.state === 'connected' ? run(id) : toast(`${machineName(id)} is not connected.`, { error: true }));
    const removers = [
      poly.commands.register(`connection.add-folder:${id}`, { title: `Open Folder on ${name}…`, run: there(openFolder) }),
      poly.commands.register(`connection.new-project:${id}`, { title: `New Project on ${name}…`, run: there(newProject) }),
      poly.commands.register(`connection.clone:${id}`, { title: `Clone Repository on ${name}…`, run: there(cloneRepository) }),
    ];
    folderCommands.set(id, { name, remove: () => removers.forEach(remove => remove()) });
  }
}

// ---- Project ordering ------------------------------------------------------------------------------------------------
// The list's order is each project's `order`: after a move every project whose place changed is told its new one.
export async function saveOrder(ids) {
  const updates = [];
  ids.forEach((id, index) => {
    const project = shell.projectById(id);
    if (project && project.order !== index) updates.push(poly.post(`/api/projects/${enc(id)}/update`, { order: index }));
  });
  await Promise.all(updates);
  await shell.readProjects();
}
async function placeProjects(ids, at) {
  const rest = shell.ordered(poly.state.projects).map(project => project.id).filter(id => !ids.includes(id));
  rest.splice(Math.max(0, Math.min(at, rest.length)), 0, ...ids);
  await saveOrder(rest);
}

// ---- Importing projects ----------------------------------------------------------------------------------------------
// Loads each source independently (local Codex and recent folders, then each connected remote host). Multi-folder Codex
// projects import as a single project with their primary folder first; each group header checkbox toggles the group.
export function importProjects(...args) { return import('./final-projects/dialogs.js').then(module => module.importProjects(...args)); }
// `extra`: what a caller adds before Remove project… (the sidebar's Move to section ›).
export async function projectMenu(anchor, projectId, extra = []) {
  const project = shell.projectById(projectId);
  if (!project) return;
  if (project.standalone) return menu(anchor, [{ label: 'New chat', run: () => poly.newChat(projectId, { reveal: false, focus: true }).catch(shell.fail) }, ...(!project.connection ? [{ label: 'Choose default folder…', run: () => poly.settings.open('general', 'projectless-folder') }] : [])]);
  // Shared "Open in" submenu from `shell.openInItem` (`shell.js`); omitted cleanly if unavailable.
  const openIn = await shell.openInItem?.({ projectId });
  const missing = project.available === false;
  const remote = Boolean(project.connection);
  const name = remote ? machineName(project.connection) : '';
  const away = notConnected(project);
  // Project context menu: Edit project… handles renaming (with undo), Import session… opens History on the project's CLI
  // sessions not yet in Poly (`show: 'cli'`), and Mark all as read clears unread badges in the project.
  const unread = new Set(poly.store.get('unread', []) || []);
  menu(anchor, [
    { label: 'New chat', disabled: missing || away, title: away ? `${name} is not connected` : null, run: () => poly.newChat(projectId, { reveal: false, focus: true }) },
    ...(project.repo !== false ? [{ label: 'Start chat on PR…', disabled: missing || away, title: away ? `${name} is not connected` : null, run: () => startPrChat(projectId).catch(shell.fail) }] : []),
    '-',
    { label: 'Edit project…', run: () => editProject(projectId) },
    { label: project.pinned ? 'Unpin project' : 'Pin project', run: () => pinProject(projectId).catch(shell.fail) },
    { label: 'Mark all as read', disabled: !(project.chats || []).some(chat => unread.has(chat.id)), run: () => poly.commands.run('project.mark-read', projectId) },
    '-',
    { label: 'Import session…', run: () => poly.history.open({ project: projectId, show: 'cli' }) },
    { label: 'Local environment…', run: () => editActions(projectId) },
    '-',
    { label: 'Archive chats…', disabled: !(project.chats || []).length, run: () => archiveAll(projectId).catch(shell.fail) },
    ...(poly.offers('open') ? [{ label: 'Reveal in Finder', disabled: missing || remote, title: remote ? `On ${name}` : null, run: () => poly.open('finder', { path: '', projectId }).catch(shell.fail) }] : []),
    ...(openIn ? [openIn] : []),
    ...extra,
    '-',
    { label: 'Remove project…', danger: true, run: () => removeProject(projectId).catch(shell.fail) },
  ]);
}
// Pin, rename, archive, and project removal register undo/redo entries with `poly.undo` (⌘Z, ⇧⌘Z). Toast Undo buttons
// invoke the returned entry directly so it is popped from the undo stack.
export const putProject = async (projectId, patch) => {
  await poly.post(`/api/projects/${enc(projectId)}/update`, patch);
  await shell.readProjects();
};
// Edit project… dialog: name, icon/color, and source folders (with one primary folder).
export function editProject(...args) { return import('./final-projects/dialogs.js').then(module => module.editProject(...args)); }
// A pinned project stands in Pinned as a folder (and leads the list where pinned items also show there, `sidebar.js`);
// unpinning places a project at the top of the unpinned group.
export async function pinProject(projectId) {
  const project = shell.projectById(projectId);
  if (!project) return;
  const patch = { pinned: !project.pinned };
  if (project.pinned) {
    const others = poly.state.projects.filter(item => !item.pinned && item.id !== projectId);
    patch.order = Math.min(project.order ?? 0, ...others.map(item => (item.order ?? 0) - 1));
  }
  // Its undo puts it back where it stood, pinned or not.
  const before = { pinned: Boolean(project.pinned), ...(typeof project.order === 'number' ? { order: project.order } : {}) };
  await putProject(projectId, patch);
  poly.undo.push({ location: { projectId }, label: patch.pinned ? 'Project unpinned' : 'Project pinned', undo: () => putProject(projectId, before), redo: () => putProject(projectId, patch) });
}
// Remove asks once ("Stop and remove" if any chat holds active work). Undo restores the project under its original id
// with its chats, folders, and pin state (`{ restore }` on the engine), including on remote hosts where supported.
export async function removeProject(projectId) {
  const project = shell.projectById(projectId);
  if (!project) return;
  const running = (project.chats || []).some(holdsWork);
  const where = project.connection ? `Files on ${machineName(project.connection)}` : 'Files on your computer';
  const yes = await poly.ui.confirm({
    title: connectionLabel(project.connection, `Remove ${project.name}?`),
    body: `This only removes the project from the app. ${where} and existing chats won't be deleted.`,
    confirm: running ? 'Stop and remove' : 'Remove project',
  });
  if (!yes) return;
  await poly.post(`/api/projects/${enc(projectId)}/remove`, running ? { stop: true } : {});
  await shell.readProjects().catch(shell.fail);
  // Its redo removes it again without asking, and without stopping a turn begun since, which the engine refuses in its
  // own words.
  const undo = async () => { if (!shell.projectById(projectId)) await restoreProject(projectId); };
  const redo = async () => {
    if (!shell.projectById(projectId)) return;
    await poly.post(`/api/projects/${enc(projectId)}/remove`, {});
    await shell.readProjects();
  };
  // Toast Undo runs the undo stack entry directly so a subsequent ⌘Z does not replay it.
  const entry = poly.undo.push({ location: { projectId }, restoreFirst: true, label: 'Project restored', undo, redo });
  toast(`Removed ${project.name}`, { action: 'Undo', run: () => Promise.resolve(entry.undo()).catch(shell.fail) });
}
async function restoreProject(projectId) {
  const project = await poly.post('/api/projects', { restore: projectId });
  await shell.readProjects();
  await poly.openProject(project.id, { reveal: true });
}
// Archive all chats in a project after a single confirmation, noting that archived chats remain in History.
export async function archiveAll(projectId) {
  const project = shell.projectById(projectId);
  const chats = [...(project?.chats || [])];
  if (!chats.length) return;
  const running = chats.some(holdsWork);
  const words = await manyArchiveWords(chats, running);
  const yes = await poly.ui.confirm(running ? words : { ...words,
    body: `This will archive the chats in ${project.name}${words.scheduled ? ' and remove their scheduled tasks, preventing future runs' : ''}. You can find them later in History.` });
  if (!yes) return;
  // Archive each chat individually; if a turn started after confirmation without `stop`, that chat prompts on its own.
  const ids = chats.map(chat => chat.id);
  const activeId = poly.state.chatId;
  const nextId = activeId && ids.includes(activeId) ? shell.neighborChat?.(activeId, ids) ?? null : null;
  let failed = 0;
  let done = 0;
  for (const chat of chats) {
    try {
      const summary = await archiveOne(chat.id, running);
      if (summary) { shell.applySummary(summary); done += 1; }
    } catch { failed += 1; }
  }
  await leaveIfGone(activeId, nextId);
  toast(failed ? `Archived ${plural(done, 'chat', 'chats')} in ${project.name}; ${failed} failed` : `Archived ${plural(done, 'chat', 'chats')}`, { error: failed > 0 });
}
// Project Local environment dialog: configures the project's setup/cleanup scripts (run in new worktrees before the
// first turn / on removal) and saved actions (named commands run in a new terminal tab).
export function editActions(...args) { return import('./final-projects/dialogs.js').then(module => module.editActions(...args)); }
// Run a saved project action in a new terminal tab of the active chat (⌘⇧D or header Run button).
export function runAction(action) {
  if (!action?.command) return false;
  if (!poly.workbench?.terminal) { toast('Terminals are not available.', { error: true }); return true; }
  Promise.resolve(poly.workbench.terminal({ command: action.command })).catch(shell.fail);
  return true;
}

// ---- Chat context menu -----------------------------------------------------------------------------------------------
// Rename, Pin, Mark as unread/read, Tag, Switch worktree, Move to project, Fork, Open in terminal, Copy submenu, caller
// `extra` items, Archive/Unarchive, and Delete (kept separated as destructive).
// Worktree switcher loads the project's Git worktrees and switches the chat's folder via POST /api/chats/:id/folder.
const bareRoot = value => String(value || '').replace(/\/+$/, '');
// Secondary detail line for a working tree in worktree menus: branch name (if not already shown as the title) and a
// distinctive trailing path suffix (avoiding identical prefixes across long paths and widening past 2 segments if
// sibling worktrees share the same suffix; UUID directory names are abbreviated to their first 8 characters).
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const treeParts = path => bareRoot(path).split('/').filter(Boolean).map(part => (UUID.test(part) ? part.slice(0, 8) : part));
export function treeDetail(tree, shownName, allTrees = null) {
  const raw = bareRoot(tree?.top);
  const parts = treeParts(raw);
  let depth = 2;
  if (Array.isArray(allTrees) && allTrees.length > 1) {
    const others = allTrees.filter(item => bareRoot(item?.top) !== raw).map(item => treeParts(item?.top));
    const uniqueAt = n => {
      const candidate = parts.slice(-n).join('/');
      return !others.some(other => other.slice(-n).join('/') === candidate);
    };
    if (parts.length > 1 && parts.at(-2).length > 20 && uniqueAt(1)) {
      depth = 1;
    } else {
      while (depth < parts.length && !uniqueAt(depth)) depth += 1;
    }
  }
  const where = parts.length <= depth ? raw : `…/${parts.slice(-depth).join('/')}`;
  return [tree.branch && tree.branch !== shownName ? tree.branch : tree.branch ? null : 'detached', where].filter(Boolean).join(' · ');
}
async function openChatWorktreeMenu(anchor, chatId, project) {
  const chat = summaryOf(chatId);
  if (!chat || !project) return;
  const side = isSideChat(chat);
  let trees = [];
  try {
    const answer = await poly.get(`/api/projects/${enc(project.id)}/trees`);
    if (Array.isArray(answer)) trees = answer;
  } catch { /* fall back to Choose folder */ }
  const current = bareRoot(chat.checkout?.folder || '');
  const switchTo = async folder => {
    const summary = await shell.moveChatFolder(chatId, folder);
    if (!summary) return;
    shell.applySummary(summary);
    shell.emit('trees-changed', { projectId: project.id, chatId });
  };
  const items = [];
  if (trees.length) {
    items.push({ heading: 'Switch worktree' });
    for (const tree of trees) {
      const name = tree.primary ? 'Local (Primary)' : (tree.name || baseName(tree.top));
      const detail = treeDetail(tree, name, trees);
      const active = bareRoot(tree.top) === current;
      items.push({ label: name, detail, title: tree.top, checked: active, run: () => { if (!active) switchTo(tree.top).catch(shell.fail); } });
    }
    items.push('-');
  }
  items.push(
    ...(!side ? [{
      label: '+ New worktree…',
      run: async () => {
        const created = await poly.post(`/api/projects/${enc(project.id)}/chats`, { worktree: true });
        shell.applySummary(created);
        shell.emit('trees-changed', { projectId: project.id, chatId: created.id });
        await poly.openChat(created.id, { reveal: true });
      },
    }] : []),
    {
      label: 'Choose folder…',
      run: async () => {
        const chosen = await chooseChatFolder(chatId, current, project.connection || null);
        if (!chosen || bareRoot(chosen) === current) return;
        await switchTo(chosen);
      },
    },
  );
  const place = anchor && (!(anchor instanceof Element) || anchor.isConnected)
    ? anchor
    : (side && document.querySelector(`[data-tab="side:${CSS.escape(chat.sideParent)}:${CSS.escape(chatId)}"]`))
      || document.querySelector(`.chat-row[data-chat="${CSS.escape(chatId)}"]`)
      || { x: Math.round(innerWidth / 2), y: 96 };
  menu(place, items);
}
// Promote a side chat into a first-class top-level main chat, detaching its side-chat tab and revealing it in the sidebar.
export async function promoteSideChat(chatId, parentId = null) {
  if (!chatId) return;
  const parent = parentId || summaryOf(chatId)?.sideParent || null;
  await poly.post(`/api/chats/${enc(chatId)}/promote`, {});
  sideSummaries.delete(chatId);
  shell.emit('side-promoted', { id: chatId, parentId: parent });
  await shell.readProjects();
  await poly.openChat(chatId, { reveal: true });
  toast('Moved to main chat');
}

// `extra`: caller items placed before Archive (danger items after it); `tail`: items appended after Delete (e.g. pane tab actions).
export function chatMenu(anchor, chatId, extra = [], tail = []) {
  const items = chatMenuItems(anchor, chatId, extra, tail);
  if (items) menu(anchor, items);
}
// A side chat's menu (its tab's, its row in Agents): its summary read first where none is kept; `extra` alone if none.
export async function sideChatItems(chatId, parentId, extra = [], anchor = null) {
  return (await sideSummary(chatId, parentId).catch(() => null)) ? chatMenuItems(anchor, chatId, extra) : extra;
}
export function sideChatMenu(anchor, chatId, parentId, extra = []) {
  sideChatItems(chatId, parentId, extra, anchor).then(items => {
    if (items.length && (!(anchor instanceof Element) || anchor.isConnected)) menu(anchor, items);
  }, shell.fail);
}
// Side chats share the standard chat menu for actions that apply (Rename, Pin, Tag, Mark as unread when visible as a
// row, Switch worktree, Move to main chat, Open in terminal, Copy, Delete side chat). Actions that do not apply to side
// chats (Move to project, Fork, Deep link, Archive) and global shortcut labels are omitted.
export function chatMenuItems(anchor, chatId, extra, tail = []) {
  const chat = summaryOf(chatId);
  if (!chat) return null;
  const side = isSideChat(chat);
  const project = shell.projectById(chat.project);
  const running = chat.status === 'running';
  const why = resumeRefusal(chat);
  const off = Boolean(project?.connection) && connectionOf(project.connection)?.state === 'off';
  const canSwitchWorktree = Boolean(project && project.repo && !project.standalone);
  return [...(shell.columns.items?.(chatId) || []),
    { label: 'Rename chat…', key: side ? null : keyOf('chat.rename'), run: () => renameChat(chatId) },
    { label: chat.pinned ? 'Unpin chat' : 'Pin chat', key: side ? null : keyOf('chat.pin'), run: () => pinChat(chatId).catch(shell.fail) },
    // Toggle unread via `chat.unread` (`sidebar.js`); omitted for archived chats and hidden side chats.
    ...(chat.archived || (side && !chat.pinned && poly.store.get('sidebar-working-sides', true) === false) ? [] : [{ label: (poly.store.get('unread', []) || []).includes(chatId) ? 'Mark as read' : 'Mark as unread', key: side ? null : keyOf('chat.unread'), run: () => poly.commands.run('chat.unread', chatId) }]),
    { label: 'Tag', items: tagItems(chatId) },
    '-',
    ...(canSwitchWorktree ? [{ label: 'Switch worktree…', disabled: running, run: () => openChatWorktreeMenu(anchor, chatId, project).catch(shell.fail) }] : []),
    ...(side && !chat.archived ? [{ label: 'Move to main chat', run: () => promoteSideChat(chatId, chat.sideParent).catch(shell.fail) }] : []),
    ...(!chat.archived ? [{
      label: side ? 'Move to side chat of…' : 'Make side chat of…',
      disabled: !side && Boolean((project?.sides || []).some(item => item.sideParent === chatId)),
      title: !side && (project?.sides || []).some(item => item.sideParent === chatId) ? 'Move or delete this chat’s side chats first' : null,
      run: () => attachSideChat(chatId).catch(shell.fail),
    }] : []),
    ...(side ? [] : [{ label: 'Move to project…', disabled: running, run: () => moveChatProject(chatId).catch(shell.fail) }]),
    // Fork chat… handles both full-history forks and fresh-context forks in one dialog (details shown via tooltip).
    ...(!chat.empty && !side ? [{ label: 'Fork chat…', title: 'A new chat of its own', run: () => forkChat(chatId).catch(shell.fail) }] : []),
    ...(!chat.empty && !side && !chat.archived ? [{ label: 'Rewind chat…', title: 'Go back to before one of your messages', reason: running ? 'Wait for this reply to finish' : '', run: () => rewindChat(chatId).catch(shell.fail) }] : []),
    // Open the chat's native CLI session in a Poly terminal tab (retiring any idle worker first).
    { label: 'Open in terminal', key: side ? null : keyOf('chat.open-terminal'), disabled: Boolean(why), title: why, run: () => openChatInTerminal(chatId).catch(shell.fail) },
    ...(!chat.empty && !chat.archived ? [{ label: 'Force restart…', disabled: off, title: off ? `${machineName(project.connection)} is not connected` : null, run: () => forceRestart(chatId).catch(shell.fail) }] : []),
    { label: 'Copy', items: [
      { label: 'Resume command', disabled: Boolean(why), title: why, run: () => copyResumeCommand(chatId) },
      ...chatCopyItems(chatId).filter(item => !side || item.label !== 'Deep link'),
      ...(!chat.empty ? [
        '-',
        { label: 'Chat as Markdown', run: () => poly.commands.run('copyConversationMarkdown', chatId) },
        { label: 'Full transcript (with steps)', run: () => poly.commands.run('copyConversationTranscript', chatId) },
      ] : []),
    ] },
    ...(!chat.empty ? [{ label: 'Download', items: [
      { label: 'Chat as Markdown…', run: () => poly.commands.run('downloadConversationMarkdown', chatId) },
      { label: 'Full transcript (with steps)…', run: () => poly.commands.run('downloadConversationTranscript', chatId) },
    ] }] : []),
    '-',
    ...extra.filter(item => !item?.danger),
    '-',
    // One archived before this (an earlier build offered it) can be brought back.
    ...(chat.archived ? [{ label: 'Unarchive chat', run: () => unarchiveChat(chatId).catch(shell.fail) }]
      : side ? [] : [{ label: 'Archive chat', key: keyOf('chat.archive'), run: () => archiveChat(chatId).catch(shell.fail) }]),
    ...extra.filter(item => item?.danger),
    // Delete is never disabled while work is running; it confirms with "Stop and delete" via holdsWork.
    { label: side ? 'Delete side chat…' : 'Delete chat…', danger: true, run: () => deleteChat(chatId).catch(shell.fail) },
    ...tail,
  ];
}
export const titleOf = chatId => summaryOf(chatId)?.title || '';
export function chooseChatFolder(...args) { return import('./final-projects/dialogs.js').then(module => module.chooseChatFolder(...args)); }
export function moveChatProject(...args) { return import('./final-projects/dialogs.js').then(module => module.moveChatProject(...args)); }
export function attachSideChat(...args) { return import('./final-projects/dialogs.js').then(module => module.attachSideChat(...args)); }
poly.on('side-attached', data => { if (data?.id) sideSummaries.delete(data.id); });
// The chat's own Rewind (`conversation.js`, `chat.rewind`) lists its messages to go back to, the chat opened first.
async function rewindChat(chatId) {
  if (poly.state.chatId !== chatId) await poly.openChat(chatId, { reveal: false });
  if (poly.state.chatId === chatId) poly.commands.run('chat.rewind');
}
export function forkChat(...args) { return import('./final-projects/dialogs.js').then(module => module.forkChat(...args)); }
export function renameChat(...args) { return import('./final-projects/dialogs.js').then(module => module.renameChat(...args)); }
// User renames take precedence over agent auto-titling; undo restores the previous title when non-empty.
const putChat = async (chatId, patch) => shell.applySummary(await poly.post(`/api/chats/${enc(chatId)}/update`, patch));
export async function setChatTitle(chatId, title) {
  const text = title.trim();
  const before = titleOf(chatId);
  if (!text || text === before) return;
  await putChat(chatId, { title: text });
  if (before) poly.undo.push({ location: { chatId }, label: 'Chat name restored', undo: () => putChat(chatId, { title: before }), redo: () => putChat(chatId, { title: text }) });
}
export async function pinChat(chatId) {
  const chat = summaryOf(chatId);
  if (!chat) return;
  const pinned = !chat.pinned;
  const { pinsAfter, putPinBack } = await import('./sidebar.js');
  // An unpin undone stands where it stood among the pins; a chat pinned goes last (`sidebar.js`, `takePin`).
  const after = pinned ? null : pinsAfter(chatId);
  await putChat(chatId, { pinned });
  const back = async () => { await putChat(chatId, { pinned: true }); putPinBack(chatId, after); };
  poly.undo.push({ location: { chatId }, label: pinned ? 'Chat unpinned' : 'Chat pinned', undo: () => (pinned ? putChat(chatId, { pinned: false }) : back()), redo: () => putChat(chatId, { pinned }) });
}
// Tag submenu: toggles existing tags on this chat (staying open for multi-tagging), offers "New tag…" to create and
// attach in one step, and "Manage tags…".
export async function newTagOn(target) {
  const chatIds = Array.isArray(target) ? target : [target];
  const name = (await poly.ui.prompt({ title: 'New tag', placeholder: 'Tag name' }))?.trim();
  if (!name) return;
  const tags = poly.state.settings?.tags || [];
  const same = tags.find(tag => tag.name.toLowerCase() === name.toLowerCase());
  let id = same?.id;
  if (!id) {
    // The first unused color across the 7 vivid tag colors then grey, cycling when all 8 are in use.
    const color = nextTagColor(tags);
    const saved = await poly.post('/api/settings', { tags: [...tags.map(({ id: tagId, name: tagName, color: tagColor }) => ({ id: tagId, name: tagName, color: tagColor })), { name, color }] });
    // The settings taken as the Tags dialog takes them (`saveTags`), so every Tag menu and the sidebar's chips have it.
    poly.state.settings = saved;
    shell.emit('settings', saved);
    id = (saved?.tags || []).find(tag => !tags.some(old => old.id === tag.id))?.id;
    if (!id) return;
  }
  const order = (poly.state.settings?.tags || []).map(tag => tag.id);
  const results = await Promise.allSettled(chatIds.map(async chatId => {
    const now = summaryOf(chatId)?.tags || [];
    if (now.includes(id)) return null;
    const next = [...now, id];
    const ordered = order.length ? order.filter(tagId => next.includes(tagId)) : next;
    const summary = await poly.post(`/api/chats/${enc(chatId)}/update`, { tags: ordered });
    shell.applySummary(summary);
    return summary;
  }));
  const failed = results.filter(item => item.status === 'rejected').map(item => item.reason?.message || String(item.reason));
  if (failed.length) toast(failed.join('; '), { error: true });
}
export function tagItems(chatId) {
  const tags = poly.state.settings?.tags || [];
  const selected = new Set(summaryOf(chatId)?.tags || []);
  let queue = Promise.resolve();
  const items = tags.map(tag => ({
    label: tag.name, mark: tagDot(tag), checked: selected.has(tag.id), keepOpen: true,
    run: nextChecked => {
      const want = typeof nextChecked === 'boolean' ? nextChecked : !selected.has(tag.id);
      if (want) selected.add(tag.id); else selected.delete(tag.id);
      const ordered = (poly.state.settings?.tags || tags).map(item => item.id).filter(id => selected.has(id));
      queue = queue.then(() => poly.post(`/api/chats/${enc(chatId)}/update`, { tags: ordered }).then(shell.applySummary, shell.fail));
    },
  }));
  return [...items, ...(items.length ? ['-'] : []), { label: 'New tag…', run: () => newTagOn(chatId).catch(shell.fail) }, { label: 'Manage tags…', run: () => editTags() }];
}
export function tagMenu(anchor, chatId) {
  if (!chatId || !summaryOf(chatId)) return false;
  menu(anchor, tagItems(chatId));
  return true;
}
// `agent`'s entry (`AgentInfo`) on the machine `chat` runs on; null where that machine lists none.
export const agentOn = (chat, agent) => poly.agentsOf(chat?.project || poly.state.project?.id).find(item => item.id === agent) || null;
// Whether `agent`'s session resumes in a terminal: Claude Code, Codex and Antigravity by the engine's own command, any
// other agent by the one its entry names (`AgentInfo.resume`) on the chat's machine.
export const resumesInTerminal = (chat, agent) => agent === 'claude' || agent === 'codex' || agent === 'antigravity' || Boolean(agentOn(chat, agent)?.resume);
// Returns a user-facing reason if the chat cannot currently be resumed in a terminal, or null if ready.
export function resumeRefusal(chat) {
  if (!chat) return 'Nothing to resume yet';
  // A summary counts its background work; the chat's own state, where no summary is listed, holds the items.
  const work = Array.isArray(chat.background) ? chat.background.length : chat.background || 0;
  // A summary names the last turn's agent; the chat's own state names it in its last turn.
  const agent = chat.agent || (typeof chat.last === 'object' ? chat.last?.agent : null) || null;
  if (chat.status === 'running' || work > 0) return 'Stop the turn to resume it in a terminal';
  if (!agent || chat.empty) return 'Nothing to resume yet';
  if (!resumesInTerminal(chat, agent)) return `${agentOn(chat, agent)?.name || agentName(agent)} has no command to resume a session in a terminal`;
  return null;
}
// Ask the engine for the CLI resume command (wrapping remote chats in `ssh -t`) and retire any idle worker first.
export function copyResumeCommand(chatId) {
  const words = poly.post(`/api/chats/${enc(chatId)}/resume-command`, {}).then(answer => String(answer.command || ''));
  return copyLater(words, () => toast('Resume command copied. Turns you make in the terminal won\'t show in this chat.'));
}
// Open the chat's native CLI session directly in a Poly terminal tab (retiring any idle worker first).
export async function openChatInTerminal(chatId) {
  if (!chatId) return false;
  if (!poly.workbench?.terminal) { toast('Terminals are not available.', { error: true }); return false; }
  const chat = summaryOf(chatId) || (poly.state.chat?.id === chatId ? poly.state.chat : null);
  const why = chat ? resumeRefusal(chat) : null;
  if (why) { toast(why); return false; }
  const answer = await poly.post(`/api/chats/${enc(chatId)}/resume-command`, {});
  const command = String(answer?.terminalCommand || answer?.command || '').trim();
  if (!command) throw new Error('Nothing to resume yet');
  // A side chat's terminal opens beside the chat on screen, its parent's: it is never the window's chat itself.
  if (poly.state.chatId !== chatId && !isSideChat(chat)) await poly.openChat(chatId, { reveal: false });
  await poly.workbench.terminal({ command });
  return true;
}
// Whether archiving or deleting a chat would stop active work (`ChatSummary.holdsWork`: running turn, background
// command, sub-agent, side chat turn, Claude cron/loop, running terminal command, or Remote Control). Absent means false.
export const holdsWork = chat => chat?.holdsWork === true;
// Return the subset of `chats` that directly own a scheduled task (`task.chatId === chat.id`), excluding chats merely
// created by a new-chat-each-run schedule. Only queries `/api/schedules` if at least one summary carries `schedule`.
export async function withOwnTask(chats) {
  const named = chats.filter(chat => chat?.schedule);
  if (!named.length) return new Set();
  const tasks = await poly.get('/api/schedules').then(value => value?.tasks, () => null);
  return new Set(named.filter(chat => !Array.isArray(tasks) || tasks.some(task => task.chatId === chat.id)).map(chat => chat.id));
}
// Serialize chat-specific confirmations (Archive, Delete) one at a time, auto-cancelling if the target chat leaves the
// list while the dialog is open (e.g. deleted/archived elsewhere) so a stale prompt can never apply to another chat.
// `known`: what it asks is still being found out: it can be confirmed once `{ words }` come, not where `cannot` is set.
let asking = null;
export async function askAbout(chatId, { title, body, confirm, danger = false, known = null, onCheck = null }) {
  if (asking) return false;
  const listed = () => listedNow(chatId);
  const was = listed();
  let offs = [];
  let checkInput = null;
  const said = el('p', { class: 'dialog-body' }, body);
  asking = shell.dialog({ title, body: said, submit: confirm, danger, focusCancel: danger,
    onOpen: (node, finish) => {
      const go = node.querySelector('[type="submit"]');
      go.disabled = Boolean(known);
      known?.catch(error => ({ words: error.message, cannot: true })).then(({ words, cannot, checkbox }) => {
        said.textContent = words;
        if (checkbox && !cannot && !checkInput) {
          checkInput = el('input', { type: 'checkbox', checked: Boolean(checkbox.checked) });
          said.after(el('label', { class: 'dialog-check' }, checkInput, checkbox.label));
        }
        go.hidden = Boolean(cannot);
        go.disabled = false;
        if (!node.querySelector('form').contains(document.activeElement)) (cannot ? go.previousElementSibling : go).focus();
      });
      const check = () => { if (was && !listed()) finish(null); };
      offs = [poly.on('index', check), poly.on('summary', check)];
    } });
  try {
    const confirmed = Boolean(await asking);
    if (confirmed && onCheck && checkInput) onCheck(checkInput.checked);
    return confirmed;
  } finally { asking = null; for (const off of offs) off(); }
}
const quoted = chatId => `“${titleOf(chatId) || 'New chat'}”`;
// Archive confirmation copy naming the chat: warns when active work will stop, when an owned scheduled task will be
// removed (restorable via Undo), or both.
const stopAndArchive = chatId => ({ title: 'Stop and archive this chat?', confirm: 'Stop and archive',
  body: `Archiving ${quoted(chatId)} will stop any ongoing work. You can find the chat later in History.` });
function archiveQuestion(chat, ownTask) {
  const busy = holdsWork(chat);
  if (busy && ownTask) return { ...stopAndArchive(chat.id), body: `Archiving ${quoted(chat.id)} will stop ongoing work and remove the scheduled task, preventing future runs. You can find the chat later in History.` };
  if (busy) return stopAndArchive(chat.id);
  if (ownTask) return { title: 'Archive chat and remove scheduled task?', confirm: 'Archive and remove',
    body: `${quoted(chat.id)} has ${chat.schedule?.paused ? 'a' : 'an active'} scheduled task. Archiving the chat will also remove it and stop future runs.` };
  return null;
}
// For several chats at once: the question's words where any of them holds work, and the body where any has its own task.
export async function manyArchiveWords(chats, running = chats.some(holdsWork)) {
  const scheduled = (await withOwnTask(chats)).size > 0;
  return {
    title: `${running ? 'Stop and archive' : 'Archive'} ${plural(chats.length, 'chat', 'chats')}?`,
    body: running
      ? (scheduled ? 'Archiving will stop ongoing work and remove scheduled tasks, preventing future runs. You can find the chats later in History.' : 'Archiving will stop any ongoing work. You can find the chats later in History.')
      : `${scheduled ? 'Their scheduled tasks will be removed, preventing future runs. ' : ''}You can find these chats later in History.`,
    confirm: running ? 'Stop and archive' : 'Archive',
    scheduled,
  };
}
// Force restart: one act for a stuck chat, whatever is stuck. Its agent ends, by force where it does not end, and its next
// message starts it again on the same session (`engine.ts` `restartSession`). Where Poly's engine on the chat's machine gives
// no answer in `ANSWERS_IN`, that engine ends and starts again instead, by what does not need it: the app on this Mac
// (`Engine.swift` `restart`), this Mac's engine over an `ssh` of its own on a host (`remote.ts` `restart`). That stops every
// agent there, so the question says it, then alone. A host is asked over a new `ssh` first (`reach`): where its engine
// answers, only the link had failed, and it is made again; where no `ssh` gets there, nothing can be restarted.
const ANSWERS_IN = 3_000;
const ENDS_IN = 15_000;
const answers = path => poly.raw(path, { signal: AbortSignal.timeout(ANSWERS_IN) }).then(() => true, () => false);
const reach = host => poly.post(`/api/connections/${enc(host)}/reach`, {});
const cannotReach = (host, why) => ({ words: `Poly can't reach ${machineName(host)}${why ? `: ${why}` : '.'}`, cannot: true });
// What to restart: the `agent`, or Poly on the `host` or on this `mac`, or nothing, a host `away`; `silent`, the engine asked to end the agent never said it had.
async function stuckAt(host, silent) {
  const [here, there] = await Promise.all([answers('/api/running'), host && !silent ? answers(`/api/agents?connection=${enc(host)}`) : !silent]);
  if (!here || there || !host) return { at: here && there ? 'agent' : 'mac' };
  const found = await reach(host);
  return found.poly === 'answers' ? { at: 'agent' } : found.poly === 'silent' ? { at: 'host' } : { at: 'away', why: found.why };
}
const answersAgain = host => `Poly answers on ${machineName(host)} again. Nothing there was stopped.`;
const stopsAll = where => `Poly isn't answering on ${where}. Restarting it stops every agent and terminal on ${where}.`;
async function restartHost(host) {
  const resume = shell.holdReads(1_000);
  let done;
  try { done = await poly.post(`/api/connections/${enc(host)}/restart`, {}); } finally { resume(); }
  toast(done.restarted ? `Poly restarted on ${machineName(host)}` : answersAgain(host));
}
// On a host's own menu while Poly cannot reach its engine: its chats may not be listed yet.
export async function forceRestartHost(host) {
  const known = reach(host).then(found => (found.poly === 'silent' ? { words: stopsAll(machineName(host)) } : found.poly === 'away' ? cannotReach(host, found.why)
    : { words: answersAgain(host), cannot: true }));
  if (await askAbout(null, { title: 'Force restart?', confirm: 'Force restart', body: 'Checking whether Poly answers…', known })) await restartHost(host);
}
async function forceRestart(chatId, silent = false) {
  const chat = summaryOf(chatId);
  if (!chat || chat.empty || chat.archived) return;
  const host = shell.projectById(chat.project)?.connection || null;
  const app = window.webkit?.messageHandlers?.mac;
  const held = [shell.holdReads(1_000)];
  try {
    let stuck;
    const known = stuckAt(host, silent).then(({ at, why }) => {
      stuck = at;
      if (stuck === 'away') return cannotReach(host, why);
      if (stuck === 'agent') return { words: `This stops ${agentName(chat.agent)} and anything it is running in ${quoted(chatId)}. The conversation stays.` };
      if (stuck === 'mac' && !app) return { words: "Poly isn't answering, and a browser can't restart it. Quit Poly on its Mac and start it again.", cannot: true };
      return { words: stopsAll(stuck === 'host' ? machineName(host) : 'this Mac') };
    });
    // An engine that answers does so within this, and the question opens with its words.
    await Promise.race([known, new Promise(resolve => { setTimeout(resolve, 250); })]);
    if (!(await askAbout(chatId, { title: 'Force restart?', confirm: 'Force restart', body: 'Checking whether Poly answers…', known }))) return;
    if (stuck === 'host') return await restartHost(host);
    if (stuck === 'mac') {
      held.push(shell.holdReads());
      await app.postMessage({ action: 'restartEngine' });
      shell.reconnect();
      toast('Poly restarted on this Mac');
      return;
    }
    if (await restartAgent(chat, host)) { toast(`${agentName(chat.agent)} restarted`); return; }
  } finally { for (const resume of held) resume(); }
  await forceRestart(chatId, true);
}
// Whether the chat's engine said its agent has ended.
async function restartAgent(chat, host) {
  const at = `/api/chats/${enc(chat.id)}`;
  try { await poly.post(`${at}/restart`, {}, { signal: AbortSignal.timeout(ENDS_IN) }); }
  catch (error) {
    if (!error.status) return false;
    // A host still on an engine from before Restart: its Stop and Force quit do the same to a turn that runs.
    if (error.status !== 404) throw error;
    const older = new Error(`Poly on ${machineName(host)} is older. It updates when idle.`);
    const turn = (await poly.get(`${at}?window=1`)).chat.turn?.id;
    if (!turn) throw older;
    try {
      await poly.post(`${at}/stop`, {});
      await poly.post(`${at}/force-quit`, { turn });
    } catch (failure) { throw failure.code === 'idle' ? older : failure; }
  }
  return true;
}
// Archives one chat, passing `stop` if the user already confirmed stopping active work. If the engine rejects with
// `running` because work started in the meantime, prompts "Stop and archive this chat?" and retries with `stop`.
async function archiveOne(chatId, stop) {
  const send = withStop => poly.post(`/api/chats/${enc(chatId)}/update`, { archived: true, ...(withStop ? { stop: true } : {}) });
  try { return await send(stop); }
  catch (error) {
    if (error.code !== 'running' || stop) throw error;
    if (!(await askAbout(chatId, stopAndArchive(chatId)))) return null;
    return send(true);
  }
}
// Archive prompts only when the chat holds active work or owns a scheduled task (uncommitted worktree changes are
// snapshotted by the engine before removal). Navigates to the next chat and shows an "Archived chat" toast with View
// (History) and Undo.
export async function archiveChat(chatId) {
  const chat = summaryOf(chatId);
  if (!chat || asking) return;
  const running = holdsWork(chat);
  const question = archiveQuestion(chat, (await withOwnTask([chat])).has(chatId));
  if (question && !(await askAbout(chatId, question))) return;
  if (!summaryOf(chatId) || summaryOf(chatId).archived) return;
  const wasOpen = poly.state.chatId === chatId;
  // Capture visual neighbor BEFORE archiving mutates state (including if an SSE summary arrives ahead of HTTP).
  const nextId = wasOpen ? shell.neighborChat?.(chatId) ?? null : null;
  const summary = await archiveOne(chatId, running);
  if (!summary) return;
  const target = poly.state.chatId === chatId
    ? (nextId && shell.chatSummary(nextId) ? nextId : shell.neighborChat?.(chatId) ?? null)
    : null;
  shell.applySummary(summary);
  await leaveIfGone(chatId, target);
  // Undo/redo for archiving: redo re-archives and prompts again if new work has started since.
  const undo = async () => {
    if (listedNow(chatId)) return;
    await unarchiveChat(chatId);
    if (wasOpen) await poly.openChat(chatId, { reveal: false });
  };
  const redo = async () => {
    if (!listedNow(chatId)) return;
    const redoNext = poly.state.chatId === chatId ? shell.neighborChat?.(chatId) ?? null : null;
    const again = await archiveOne(chatId, false);
    if (!again) return;
    shell.applySummary(again);
    await leaveIfGone(chatId, redoNext);
  };
  // Toast Undo runs the undo stack entry directly so a subsequent ⌘Z does not replay it.
  const entry = poly.undo.push({ location: { chatId }, label: 'Chat restored', undo, redo });
  toast('Archived chat', { actions: [
    { label: 'View', run: () => poly.history.open({ show: 'archived', chat: chatId }) },
    { label: 'Undo', run: () => Promise.resolve(entry.undo()).catch(shell.fail) },
  ] });
}
// Bulk archive selected chats (from sidebar multi-select): confirms once via holdsWork/scheduled tasks, captures the
// active chat's visual neighbor skipping the entire batch before mutating, and registers Undo/Redo.
export async function archiveMany(ids) {
  const chats = ids.map(id => shell.chatSummary(id) || historySummaries.get(id)).filter(chat => chat && !chat.archived);
  if (!chats.length) return;
  const running = chats.some(holdsWork);
  if (!await poly.ui.confirm(await manyArchiveWords(chats, running))) return;
  const targets = chats.map(chat => chat.id);
  const change = async (list, archived, stop = false) => {
    const results = await Promise.allSettled(list.map(async id => {
      const summary = await poly.post(`/api/chats/${enc(id)}/update`, { archived, stop });
      shell.applySummary(summary); return id;
    }));
    const failures = results.filter(result => result.status === 'rejected');
    if (failures.length) toast(failures.map(result => result.reason.message).join('; '), { error: true });
    return results.filter(result => result.status === 'fulfilled').map(result => result.value);
  };
  const activeId = poly.state.chatId;
  const nextId = activeId && targets.includes(activeId) ? shell.neighborChat?.(activeId, targets) ?? null : null;
  const done = await change(targets, true, running);
  // Leave an archived open chat before showing the Undo toast (route changes dismiss existing toasts).
  if (activeId && done.includes(activeId)) await leaveIfGone(activeId, nextId);
  if (done.length) {
    const restore = async value => {
      const redoActive = value ? poly.state.chatId : null;
      const redoNext = redoActive && done.includes(redoActive) ? shell.neighborChat?.(redoActive, done) ?? null : null;
      const changed = await change(done, value);
      if (redoActive && changed.includes(redoActive)) await leaveIfGone(redoActive, redoNext);
      if (changed.length !== done.length) throw new Error('Some chats could not be restored. See the reported errors.');
    };
    const entry = poly.undo.push({ location: { chatId: done[0] }, label: 'Archived chats restored', undo: () => restore(false), redo: () => restore(true) });
    if (done.length === chats.length) toast(`Archived ${plural(done.length, 'chat', 'chats')}`, { action: 'Undo', run: () => Promise.resolve(entry.undo()).catch(shell.fail) });
  }
}
// Unarchive chat: restores it to its project in the sidebar without switching to it.
export async function unarchiveChat(chatId) {
  shell.applySummary(await poly.post(`/api/chats/${enc(chatId)}/update`, { archived: false }));
}
// Confirmation note explaining whether underlying CLI sessions are kept or deleted (controlled by the "Delete agent
// history when a chat is deleted" setting).
export const deleteWords = count => (poly.state.settings?.deleteAgentHistory === true
  ? `${count === 1 ? 'Its' : 'Their'} CLI sessions will be deleted too, through their own CLI, and can't be recovered or resumed from the command line.`
  : `${count === 1 ? 'Its' : 'Their'} CLI sessions stay, and can be found in History.`);
// One chat deleted (`POST …/delete`): the chat goes either way; the sessions the setting asked deleted that their CLI did
// not delete come back as `failed`, each in the CLI's own words, which the caller says.
export async function deleteOne(chatId, stop = false) {
  const answer = await poly.post(`/api/chats/${enc(chatId)}/delete`, stop ? { stop: true } : {});
  historySummaries.delete(chatId);
  sideSummaries.delete(chatId);
  // Notify History immediately so sessions previously held by this chat are no longer shown as attached to it.
  shell.emit('chat-deleted', { id: chatId });
  return (Array.isArray(answer?.failed) ? answer.failed : []).map(item => `${agentName(item.agent)} could not delete session ${String(item.id || '').slice(0, 8)}: ${item.error}`);
}
// The engine brings back the chat deleted last, and only that one (`/restore`, with the side chats deleted with it); an
// earlier delete's Undo says so rather than ask.
let lastDeleted = null;
// Delete confirms once with Cancel focused (worktree changes are snapshotted by the engine). Navigates to the next chat
// and offers Undo (for the most recently deleted chat). Prompts "Stop and delete" if the chat holds active work (or on
// a `running` race); owned scheduled tasks are removed with the chat and restored by Undo.
const stopAndDelete = chatId => ({ title: 'Stop and delete this chat?', body: `Deleting ${quoted(chatId)} will stop any ongoing work.`, confirm: 'Stop and delete', danger: true });
export async function deleteChat(chatId) {
  if (asking) return;
  const chat = summaryOf(chatId);
  const busy = holdsWork(chat);
  const own = chat ? (await withOwnTask([chat])).has(chatId) : false;
  const sides = shell.projectById(chat?.project)?.sides?.filter(side => side.sideParent === chatId).length ?? 0;
  const after = `${sides ? ` Its ${sides === 1 ? 'side chat' : `${sides} side chats`} will be deleted too.` : ''}${own ? ' Its scheduled task will be removed, preventing future runs.' : ''} ${deleteWords(1)}`;
  const yes = await askAbout(chatId, busy ? { ...stopAndDelete(chatId), body: `${stopAndDelete(chatId).body}${after}` }
    : { title: isSideChat(chat) ? 'Delete side chat?' : 'Delete chat?', body: `${quoted(chatId)} will be deleted.${after}`, confirm: 'Delete', danger: true });
  if (!yes) return;
  // Capture visual neighbor BEFORE deletion removes the row (including if SSE `index` overtakes the HTTP response).
  const nextId = !isSideChat(chat) && poly.state.chatId === chatId ? shell.neighborChat?.(chatId) ?? null : null;
  let failed;
  try { failed = await deleteOne(chatId, busy); }
  catch (error) {
    if (error.code !== 'running' || busy) throw error;
    if (!(await askAbout(chatId, stopAndDelete(chatId)))) return;
    failed = await deleteOne(chatId, true);
  }
  // A side chat has no Undo: the engine brings back only a chat of the list deleted last, with its side chats
  // (`restoreDeletedChat`), so the one before stays the one Undo can bring back.
  if (isSideChat(chat)) {
    toast(failed.length ? `Side chat deleted. ${failed.join(' ')}` : 'Side chat deleted', { error: failed.length > 0 });
    return;
  }
  lastDeleted = chatId;
  await shell.readProjects();
  await leaveIfGone(chatId, nextId);
  const undo = async () => {
    if (lastDeleted !== chatId) throw new Error('Only the chat deleted last can be brought back.');
    await poly.post(`/api/chats/${enc(chatId)}/restore`, {});
    lastDeleted = null;
    await shell.readProjects();
  };
  const redo = async () => {
    const redoNext = poly.state.chatId === chatId ? shell.neighborChat?.(chatId) ?? null : null;
    await deleteOne(chatId);
    lastDeleted = chatId;
    await shell.readProjects();
    await leaveIfGone(chatId, redoNext);
  };
  const entry = poly.undo.push({ location: { chatId }, restoreFirst: true, label: 'Chat restored', undo, redo });
  toast(failed.length ? `Chat deleted. ${failed.join(' ')}` : 'Chat deleted', { error: failed.length > 0, action: 'Undo', run: () => Promise.resolve(entry.undo()).catch(shell.fail) });
}
// Several chats deleted (the sidebar's selection, History's Delete all archived): each by `deleteOne`, the failures said
// together; no Undo, since the engine brings back only the chat deleted last.
export async function deleteMany(ids, stop = false) {
  const activeId = poly.state.chatId;
  const nextId = activeId && ids.includes(activeId) ? shell.neighborChat?.(activeId, ids) ?? null : null;
  const results = await Promise.allSettled(ids.map(id => deleteOne(id, stop).then(failed => ({ id, failed }))));
  const done = results.filter(result => result.status === 'fulfilled').map(result => result.value);
  const refused = results.filter(result => result.status === 'rejected').map(result => result.reason.message);
  const failed = done.flatMap(item => item.failed);
  if (done.length) lastDeleted = null;
  await shell.readProjects();
  const doneIds = done.map(item => item.id);
  if (activeId && doneIds.includes(activeId)) await leaveIfGone(activeId, nextId);
  toast([`Deleted ${plural(done.length, 'chat', 'chats')}`, refused.length ? `${refused.length} could not be deleted: ${refused.join('; ')}` : '', ...failed].filter(Boolean).join('. '),
    { error: refused.length + failed.length > 0 });
  return doneIds;
}
// When the chat on screen has left the list, move to its visual neighbor in the sidebar (or a clean New chat if none
// remain in the project/section) without scrolling or unfolding the sidebar.
export async function leaveIfGone(chatId = poly.state.chatId, nextId = null) {
  if (!chatId || poly.state.chatId !== chatId || shell.chatSummary(chatId)) return;
  const target = nextId && nextId !== chatId && shell.chatSummary(nextId) ? nextId : null;
  // The phone goes back to Home instead, its list of chats; the neighbour waits under it (`mobile-shell.js`).
  shell.emit('chat-gone');
  if (target) { await poly.openChat(target, { reveal: false }); return; }
  const project = poly.state.project;
  if (project && shell.projectById(project.id)) await poly.newChat(project.id, { reveal: false });
}

// ---- User tags -------------------------------------------------------------------------------------------------------
// One list for every project, the engine's (`settings.json`), each tag a name and one of eight colours; edited in the
// dialog "Manage tags", in the form of Orca's editor of its statuses. Each change is saved as it is made.
export function editTags(...args) { return import('./final-projects/dialogs.js').then(module => module.editTags(...args)); }
export function mount() {
  const { commands } = poly;
  poly.on('summary', summary => { if (summary?.id && isSideChat(summary)) sideSummaries.set(summary.id, summary); });
  commands.register('projects.open', { title: 'Projects', run: openProjects });
  commands.register('chat.standalone', { title: 'New General Chat', key: '⌥⌘O', run: () => newStandaloneChat().catch(shell.fail) });
  commands.register('chat.fork', { title: 'Fork Chat…', run: () => poly.state.chatId ? forkChat(poly.state.chatId).catch(shell.fail) : false });
  commands.register('chat.open-terminal', { title: 'Open CLI in Terminal', run: () => (poly.state.chatId ? openChatInTerminal(poly.state.chatId).catch(shell.fail) : false) });
  // `project.add` with a path argument adds it directly without opening the folder picker (e.g. Dock drop), waiting for ready.
  commands.register('project.add', { title: 'Open Folder…', key: '⌘O', run: path => (typeof path === 'string' && path ? shell.ready.then(() => addFolders([path])) : openFolder()) });
  commands.register('project.new-folder', { title: 'New Project…', run: () => newProject() });
  commands.register('project.clone', { title: 'Clone Repository…', run: () => cloneRepository() });
  commands.register('chat.from-pr', { title: 'Start Chat on Pull Request…', run: () => (poly.state.project && !poly.state.project.standalone ? startPrChat(poly.state.project.id).catch(shell.fail) : false) });
  commands.register('project.import', { title: 'Import Projects…', run: () => importProjects() });
  commands.register('project.action', {
    title: 'Run Project Action', key: '⇧⌘D',
    run: () => runAction((poly.state.project?.actions || [])[0]),
  });
  commands.register('chat.rename', { title: 'Rename Chat…', key: '⌥⌘R', run: () => (poly.state.chatId ? renameChat(poly.state.chatId) : false) });
  commands.register('chat.restart-session', { title: 'Force Restart…', run: (chatId = poly.state.chatId) => (chatId ? forceRestart(chatId).catch(shell.fail) : false) });
  commands.register('chat.pin', { title: 'Pin Chat', key: '⌥⌘P', run: () => (poly.state.chatId ? pinChat(poly.state.chatId) : false) });
  commands.register('chat.archive', { title: 'Archive Chat', key: '⇧⌘A', run: () => (poly.state.chatId ? archiveChat(poly.state.chatId) : false) });
  commands.register('chat.tag', {
    title: 'Tag Current Chat…',
    run: () => {
      const chatId = poly.state.chatId;
      if (!chatId || !summaryOf(chatId)) return false;
      if (!(poly.state.settings?.tags || []).length) return editTags({ startAdding: true });
      const visible = node => (node && node.getClientRects().length > 0 ? node : null);
      const anchor = visible(document.querySelector(`.chat-row[data-chat="${CSS.escape(chatId)}"]`))
        || visible(document.querySelector('.lower-line[data-line="tags"]'))
        || { x: Math.round(innerWidth / 2), y: 96 };
      return tagMenu(anchor, chatId);
    },
  });
  commands.register('tags.edit', { title: 'Manage Tags…', run: () => editTags() });
  poly.on('connection', syncFolderCommands);
  poly.on('index', syncFolderCommands);
}
export async function newStandaloneChat() {
  const chat = await poly.post('/api/standalone-chat', {});
  await shell.readProjects(); await poly.openChat(chat.id, { reveal: true, focus: true });
}
export function openProjects(...args) { return import('./final-projects/dialogs.js').then(module => module.openProjects(...args)); }
