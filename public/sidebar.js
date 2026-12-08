// Left sidebar: New chat, Search, and History controls; the Pinned section; anchored list header (view switcher:
// Projects, Worktrees, List, Machines; Sort & View menu, Activity, Quick-filter, Filter, Import, Add project; one-click
// tag chips; inline filter input); project/tree/list/machine groups; chat rows (agent logo, unread dot, title, status
// or age, optional worktree line); keyboard shortcuts; History swap-in; and the lower "This chat" card.
// Incremental updates redraw only the changed chat row (or a single folded project row). Rows and projects support
// drag-and-drop and keyboard reordering. Cross-module calls happen at event time, never during module load.
import { poly, shell } from './core.js';
import { bind } from './keys.js';
import {
  addFolders, addRemoteFolder, agentMark, age, archiveChat, nextRunLabel, baseName, chatMenu, connectionOf, deleteChat, deleteWords, historySummaries, importProjects, keyOf, machineName,
  copyText, deleteMany, editTags, holdsWork, moveChatProject, notConnected, pinChat, projectMenu, saveOrder, tagChips, tagDot, withOwnTask,
} from './projects.js';
import { phoneIcon } from './composer.js';
import { mount as mountHistory } from './history.js';
import { mount as mountLower } from './lower.js';
import { actLabel, copyChatLocation, connectionMark, machineState, refreshConnectionColors } from './final-sidebar/shared.js';

const { el, icon } = poly.ui;
const LIMIT = 10;
// Group key for the flat "List" view.
const LIST = '\u0000list';
// Sentinel tag key representing "No tag" in the filter menu.
const NO_TAG = '\u0000none';
const keep = (key, set) => poly.store.set(key, [...set]);
// Sidebar UI state persisted locally (unfolded projects, unreads, sort, grouping, worktree line, manual chat order).
// Active search/menu filters are session-only and not persisted.
const unfolded = new Set(poly.store.get('unfolded', []) || []);
// Distinguish an uninitialized store (absent key) from a user who explicitly folded all projects (empty array).
const foldsKept = poly.store.get('unfolded', null) !== null;
const unread = new Set(poly.store.get('unread', []) || []);
const manual = poly.store.get('chat-order', {}) || {};
const expanded = new Set();
const ROW_WORKTREE_MODES = [['worktrees', 'Worktrees only'], ['always', 'Always'], ['off', 'Off']];
function readRowWorktree() {
  const saved = poly.store.get('row-worktree', null);
  if (saved === 'worktrees' || saved === 'always' || saved === 'off') return saved;
  const legacy = poly.store.get('show-worktree', null);
  if (legacy === true) return 'always';
  if (legacy === false) return 'off';
  // Default to "Worktrees only": show the second-line worktree label only for chats running in a linked worktree.
  return 'worktrees';
}
let sort = poly.store.get('chat-sort', 'updated');
let group = poly.store.get('chat-group', 'project');
let rowWorktree = readRowWorktree();
// Pinned section preferences: placement ('top' dedicated section vs 'folders' inside projects only) and order
// ('manual' drag-reorderable vs 'recent').
const readPinnedLayout = () => (poly.store.get('pinned-layout', 'top') === 'folders' ? 'folders' : 'top');
// Migrate legacy 'project' pinned-order value to Manual order (grouping is now an independent boolean).
const readPinnedOrder = () => (poly.store.get('pinned-order', 'manual') === 'recent' ? 'recent' : 'manual');
let pinnedLayout = readPinnedLayout();
let pinnedOrder = readPinnedOrder();
// Pinned defaults to a flat list unless "Group by project" is toggled (`pinned-grouped`). One-time migration for
// stores that previously used `pinned-order: 'project'` so changing sort order later preserves grouping.
if (poly.store.get('pinned-grouped', null) === null && poly.store.get('pinned-order', null) === 'project') {
  poly.store.set('pinned-grouped', true);
  poly.store.set('pinned-order', 'manual');
}
const readPinnedGrouped = () => poly.store.get('pinned-grouped', false) === true;
let pinnedGrouped = readPinnedGrouped();
// Optional Details second line for Pinned rows (off by default, stored per section under `sidebar-details` so main
// project/session lists remain compact): worktree branch, tags, pull request, working sub-agents, and next run.
let pinnedDetails = (poly.store.get('sidebar-details', null) || {}).pinned === 'on';
// Optional relative timestamp on Pinned rows (on by default); when off, idle ages hide while active/waiting states stay.
const readPinnedTime = () => poly.store.get('pinned-time', true) !== false;
let pinnedTime = readPinnedTime();
let pinnedFolded = poly.store.get('pinned-folded', false) === true;
// Keep pinned chats in the Pinned section alone unless "Show pinned in regular list" is enabled.
let showPinnedInProjects = poly.store.get('show-pinned-in-projects', false) === true;
// Optional nested rows for working/unread side chats under their parent chat (off by default).
let showWorkingSides = poly.store.get('sidebar-working-sides', false) === true;
// Worktrees view lists every Git working tree by default unless "Worktrees with no chats" is off; primary always stays.
let showEmptyTrees = poly.store.get('worktrees-empty', true) !== false;
const includePinnedInProject = () => pinnedLayout === 'folders' || showPinnedInProjects;
const filters = { tags: new Set(), agents: new Set(), states: new Set() };
// Inline text filter matching against chat title, project name, branch, worktree, and tags (not persisted).
// Archived chats live exclusively in History rather than as a sidebar filter.
let query = '';
let includeProjects = true;
const chatsFor = project => project.chats || [];
const filterCount = () => filters.tags.size + filters.agents.size + filters.states.size + (includeProjects ? 0 : 1);
// The states Activity or the status bar's click set are said by their own chip (`drawTags`), not counted on Filter again.
const filterBadgeCount = () => filters.tags.size + filters.agents.size + (isActivityOn() || isAttentionOn() ? 0 : filters.states.size) + (includeProjects ? 0 : 1);
const optionFilters = () => filterCount() > 0;
const filtering = () => Boolean(query) || optionFilters();
// Chats whose log files failed to load on this Mac or a connected remote host. Engines scan logs on startup, so this
// list is fetched at page load and when a host connects; failed fetches preserve previously known rows.
let unreadable = [];
let unreadableTicket = 0;
async function readUnreadable() {
  const ticket = ++unreadableTicket;
  const machines = [null, ...(poly.state.connections || []).filter(item => item.state === 'connected').map(item => item.id)];
  const results = await Promise.allSettled(machines.map(id => poly.get(`/api/unreadable-chats${id ? `?connection=${encodeURIComponent(id)}` : ''}`)));
  if (ticket !== unreadableTicket) return;
  const next = results.flatMap((result, at) => (result.status === 'fulfilled' && Array.isArray(result.value)
    ? result.value.filter(item => typeof item?.file === 'string').map(item => ({ file: item.file, error: String(item.error || ''), connection: machines[at] }))
    : unreadable.filter(item => item.connection === machines[at])));
  if (JSON.stringify(next) === JSON.stringify(unreadable)) return;
  unreadable = next;
  render();
}
// Its row, as the Codex app shows such a chat: "Couldn't load this chat", the log's name under it, why in its tooltip;
// a click shows the log in Finder (on another machine, where Finder cannot, copies its path), as its menu does.
function unreadableRow(item) {
  const away = Boolean(item.connection);
  // The engine's own Reveal of a file by its whole path (`POST /api/open`, `finder`), this Mac's only.
  const reveal = () => Promise.resolve(poly.open('finder', { path: item.file })).catch(shell.fail);
  const copy = () => copyText(item.file);
  const actions = [
    { label: 'Reveal in Finder', disabled: away, title: away ? "Finder can't show a file on another machine." : null, run: reveal },
    { label: 'Copy path', run: copy },
  ];
  const name = item.file.split('/').pop() || item.file;
  return el('div', {
    class: 'side-row chat-row has-line unreadable-row', role: 'treeitem', tabIndex: -1, title: [item.file, item.error].filter(Boolean).join('\n'), dataset: { nav: '' },
    onclick: () => (away ? copy() : reveal()),
    oncontextmenu: event => { event.preventDefault(); poly.ui.menu(event, actions); },
  }, el('span', { class: 'chat-mark' }, icon('warning')), el('span', { class: 'chat-title' }, "Couldn't load this chat"), el('span', { class: 'row-gap' }),
  el('span', { class: 'row-tools' }, away ? toolButton('copy', 'Copy path', copy) : toolButton('folder', 'Reveal in Finder', reveal)),
  el('span', { class: 'chat-line' }, el('span', { class: 'chat-line-part' }, away ? connectionMark(item.connection) : null, el('span', { class: 'chat-line-words' }, name))));
}
const projectOrder = () => poly.store.get('project-order', 'manual');
let historyShown = false;
// Lower "This chat" card beneath the project list (`lower.js`).
let lower = null;
let list;
let heading;
let listHead;
let speaker;
let sortButton;
let viewSwitch;
let tagBar;
let addButton;
let historyRow;
let history = null;
const selection = new Set();
let selectionAnchor = null;
function selectChat(chatId, range = false, row = null) {
  // Lazily load bulk selection actions on first multi-select before rendering the selection bar.
  if (!more) { loadMore().then(() => selectChat(chatId, range, row)).catch(shell.fail); return; }
  if (range && selectionAnchor) {
    const rows = [...list.querySelectorAll('.chat-row')];
    const toRow = row && rows.includes(row) ? row : rows.find(item => item.dataset.chat === chatId);
    const sameParent = toRow ? rows.find(item => item.dataset.chat === selectionAnchor && item.parentElement === toRow.parentElement) : null;
    const fromRow = sameParent || rows.find(item => item.dataset.chat === selectionAnchor);
    const from = rows.indexOf(fromRow);
    const to = rows.indexOf(toRow);
    if (from >= 0 && to >= 0) {
      for (const item of rows.slice(Math.min(from, to), Math.max(from, to) + 1)) selection.add(item.dataset.chat);
      render();
      return;
    }
  }
  if (!selection.delete(chatId)) selection.add(chatId);
  selectionAnchor = chatId;
  render();
}
// Bulk delete confirmation: prompts "Stop and delete" if any selected chat holds active work and notes any owned tasks.
async function deleteSelected() {
  const ids = [...selection];
  const chats = ids.map(id => shell.chatSummary(id) || historySummaries.get(id)).filter(Boolean);
  const busy = chats.some(holdsWork);
  const tasks = (await withOwnTask(chats)).size ? ' Their scheduled tasks will be removed, preventing future runs.' : '';
  if (!ids.length || !await poly.ui.confirm({ title: `${busy ? 'Stop and delete' : 'Delete'} ${ids.length} chats?`,
    body: `${busy ? 'Deleting will stop any ongoing work. ' : ''}The selected chats will be deleted.${tasks} ${deleteWords(ids.length)} This can't be undone.`,
    confirm: busy ? 'Stop and delete' : 'Delete', danger: true })) return;
  const done = await deleteMany(ids, busy);
  for (const id of done) selection.delete(id);
  if (done.includes(poly.state.chatId) && poly.state.project) await poly.openProject(poly.state.project.id);
  render();
}
// Lazy-loaded bulk actions module (`final-sidebar/sidebar.js`): selection bar, bulk Remove/Archive, Clear all unreads.
let later, more = null;
const loadMore = () => (later ||= import('./final-sidebar/sidebar.js').then(module => (more = module)).catch(error => { later = null; throw error; }));
const removeSelectedFromProjects = () => loadMore().then(module => module.removeSelectedFromProjects({ selection, render }));
const selectedActions = () => more.selectedActions({ selection, render, archiveMany, removeSelectedFromProjects, deleteSelected });
const selectionBar = () => more?.selectionBar({ selection, render, selectedActions }) ?? null;
function sidebarChatMenu(anchor, chatId) { chatMenu(anchor, chatId, [
  ...(selection.has(chatId) && selection.size > 1 ? selectedActions() : []),
]); }
const archiveMany = ids => loadMore().then(module => module.archiveMany(ids));
// Cache of rendered DOM groups and their chat IDs so single-chat summary updates can patch one row in place.
const drawn = new Map();
// Read the chat's schedule projection (`src/schedules.ts` `projection`) carried on summaries.
export const scheduleOf = chat => chat.schedule;

const say = text => { speaker.textContent = ''; speaker.textContent = text; };
// Shared running/waiting helpers (also imported by `palette.js`).
export const runs = chat => chat.status === 'running' || (chat.subagents || 0) > 0;
const WAIT_WORDS = { approval: 'Awaiting approval', question: 'Needs input', setup: 'Setup failed', limit: 'Usage limit' };
export const waitWords = chat => (chat.waitingFor ? WAIT_WORDS[chat.waitingFor] || 'Needs input' : '');
const isOpen = project => unfolded.has(project.id);
const onScreen = id => poly.onScreen(id) && document.visibilityState === 'visible';
// Hide empty chats with no messages unless currently open or holding open terminals.
const listed = chat => !chat.empty || chat.id === poly.state.chatId || (chat.terminals || 0) > 0;
// Filter logic: OR within each category (tags, agents, states), AND across categories.
const STATE_TEST = { needs: chat => Boolean(chat.waitingFor), running: runs, unread: chat => unread.has(chat.id), pinned: chat => Boolean(chat.pinned) };
// Match every whitespace-separated word against chat title, project name, branch/tree name, or tag names.
function typedIn(chat) {
  if (!query) return true;
  const project = shell.projectById(chat.project);
  const tags = (poly.state.settings?.tags || []).filter(tag => (chat.tags || []).includes(tag.id)).map(tag => tag.name);
  const text = [chat.title || 'New chat', project?.name, chat.checkout?.branch, chat.checkout?.tree?.name, ...tags].filter(Boolean).join(' ').toLowerCase();
  return query.toLowerCase().split(/\s+/).filter(Boolean).every(word => text.includes(word));
}
function matches(chat) {
  if (!includeProjects && shell.projectById(chat.project)?.standalone !== true) return false;
  const tags = chat.tags || [];
  if (filters.tags.size && !(tags.some(id => filters.tags.has(id)) || (filters.tags.has(NO_TAG) && !tags.length))) return false;
  if (filters.agents.size && !filters.agents.has(chat.agent)) return false;
  if (filters.states.size && ![...filters.states].some(state => STATE_TEST[state](chat))) return false;
  return typedIn(chat);
}
// Activity sort priority: waiting for user, running, background work, unread, then last updated.
const activityRank = chat => (chat.waitingFor ? 0 : runs(chat) ? 1 : chat.background > 0 ? 2 : unread.has(chat.id) ? 3 : 4);
const newest = field => (a, b) => String(b[field]).localeCompare(String(a[field]));
// True if any listed sidebar chat is currently unread.
export const anyUnread = () => poly.state.projects.some(project => (project.chats || []).some(chat => listed(chat) && unread.has(chat.id)));
// Clear all unread badges across all projects.
export function markAllRead() {
  unread.clear();
  keep('unread', unread);
  markedOpen = null;
  render();
}
function markProjectRead(projectId) {
  for (const chat of shell.projectById(projectId)?.chats || []) {
    unread.delete(chat.id);
    if (markedOpen === chat.id) markedOpen = null;
  }
  keep('unread', unread);
  render();
}
// ⇧Esc (Clear all unreads), lazily loaded from `final-sidebar/sidebar.js`. Returns false when nothing is unread so
// the shortcut propagates normally (`keys.js`).
function clearAllUnreads() {
  if (!anyUnread()) return false;
  loadMore().then(module => module.clearAllUnreads()).catch(shell.fail);
  return true;
}
// ⌥⌘U / View › Activity: toggles filtering the sidebar to chats that need user input, are running, or are unread.
const ACTIVITY = ['needs', 'running', 'unread'];
const isActivityOn = () => filters.states.size === ACTIVITY.length && ACTIVITY.every(state => filters.states.has(state));
// Count listed chats matching Activity and compute badge severity tone (warning if any chat is waiting on the user).
function activityCount() {
  let count = 0;
  let tone = '';
  for (const project of poly.state.projects) {
    for (const chat of project.chats || []) {
      if (!listed(chat)) continue;
      if (chat.waitingFor) { count += 1; tone = 'warn'; } else if (runs(chat) || unread.has(chat.id)) { count += 1; tone ||= 'work'; }
    }
  }
  return { count, tone };
}
function showActivity() {
  const on = isActivityOn();
  filters.states.clear();
  if (!on) for (const state of ACTIVITY) filters.states.add(state);
  if (!poly.state.sidebarShown) poly.commands.run('view.sidebar');
  if (historyShown) history.leave();
  render();
  if (!on) list.querySelector('.chat-row')?.focus({ preventScroll: true });
  return true;
}
// Status bar summary counts ("1 needs you · 2 working"): mutually exclusive across listed chats (waiting takes priority
// over running so no chat is double-counted; excludes merely unread chats).
export function attentionCounts() {
  let needs = 0;
  let working = 0;
  for (const project of poly.state.projects || []) {
    for (const chat of project.chats || []) {
      if (!listed(chat)) continue;
      if (chat.waitingFor) needs += 1; else if (runs(chat)) working += 1;
    }
  }
  return { needs, working };
}
// Its click: the chats it counts and no others, the State filter's Needs you and Running (one test each, the counts'
// own, `STATE_TEST`), with a chip saying so that takes it off (`drawTags`); never taken off by the click, which asks to
// see them. Activity (⌥⌘U), which adds the unread, is the sidebar's own.
const ATTENTION = ['needs', 'running'];
const isAttentionOn = () => filters.states.size === ATTENTION.length && ATTENTION.every(state => filters.states.has(state));
export function showActive() {
  if (!list) return false;
  if (isAttentionOn() && poly.state.sidebarShown && !historyShown) return true;
  if (!isAttentionOn()) {
    filters.states.clear();
    for (const state of ATTENTION) filters.states.add(state);
  }
  if (!poly.state.sidebarShown) poly.commands.run('view.sidebar');
  if (historyShown) history.leave();
  render();
  return true;
}
// Comparator for the active sort mode. Manual order is stored per group key (`manual`); newly created chats appear first.
function bySort(key) {
  if (sort === 'manual') {
    const order = manual[key ?? LIST] || [];
    return (a, b) => (order.indexOf(a.id) - order.indexOf(b.id)) || newest('createdAt')(a, b);
  }
  if (sort === 'name') return (a, b) => (a.title || 'New chat').localeCompare(b.title || 'New chat', undefined, { sensitivity: 'base' });
  if (sort === 'activity') return (a, b) => (activityRank(a) - activityRank(b)) || newest('updatedAt')(a, b);
  return newest(sort === 'created' ? 'createdAt' : 'updatedAt');
}
// Order pinned chats first in their persistent pin order (`manual[PINNED]`, appending newly pinned chats at the bottom
// until reordered by drag), followed by unpinned chats in the active sort order.
function ordered(chats, key) {
  const order = manual[PINNED] || [];
  const rank = chat => { const at = order.indexOf(chat.id); return at < 0 ? Infinity : at; };
  const fallback = bySort(OLD_PINNED);
  return [...chats.filter(chat => chat.pinned).sort((a, b) => (rank(a) === rank(b) ? fallback(a, b) : rank(a) - rank(b))),
    ...chats.filter(chat => !chat.pinned).sort(bySort(key))];
}
function keepPins(order) {
  if (Array.isArray(manual[PINNED]) && same(order, manual[PINNED])) return;
  manual[PINNED] = order;
  poly.store.set('chat-order', manual);
}
// On first upgrade (`manual[PINNED]` absent): seed from currently pinned chats in their current sort order so nothing
// jumps. Once seeded: drop chats known to be unpinned, keep unlisted chats (archived or disconnected machine) in place,
// and append any newly seen pinned chats at the bottom, never above existing pins.
function readPins(exclude = null) {
  const chats = new Map(poly.state.projects.flatMap(project => [...(project.chats || []), ...sidesFor(project)]).map(chat => [chat.id, chat]));
  const initialized = Array.isArray(manual[PINNED]);
  const order = initialized ? manual[PINNED].filter(id => !chats.has(id) || chats.get(id).pinned) : [];
  const compare = bySort(OLD_PINNED);
  for (const chat of [...chats.values()].filter(item => item.pinned && item.id !== exclude && !order.includes(item.id)).sort(compare)) {
    order.push(chat.id);
  }
  keepPins(order);
}
// A chat pinned now always goes last (bottom of Pinned); unpinned, it leaves the order.
function takePin(summary, previous) {
  if (!Array.isArray(manual[PINNED])) readPins(summary.pinned && previous && !previous.pinned ? summary.id : null);
  const order = manual[PINNED] || [];
  if (!summary.pinned) keepPins(order.filter(id => id !== summary.id));
  else if (!order.includes(summary.id)) keepPins([...order, summary.id]);
}
// The pins after a chat's, and a chat put back before the first of them still there: Undo of an unpin (`projects.js`).
export function pinsAfter(id) {
  if (!Array.isArray(manual[PINNED])) readPins();
  const order = manual[PINNED] || [];
  const at = order.indexOf(id);
  return at < 0 ? [] : order.slice(at + 1);
}
export function putPinBack(id, after) {
  if (!Array.isArray(manual[PINNED])) readPins(id);
  const rest = Array.isArray(after) ? after : [];
  const order = (manual[PINNED] || []).filter(item => item !== id);
  const at = order.findIndex(item => rest.includes(item));
  order.splice(at < 0 ? order.length : at, 0, id);
  keepPins(order);
  render();
}
// Pinned chats follow `pinned-layout` ('top' dedicated section vs 'folders' inside projects only) and `pinned-order`
// ('manual' vs 'recent'). In 'top' layout, `show-pinned-in-projects` optionally duplicates pinned chats inside their
// project folder with a quiet pin mark. Even when that option is off, a project folder whose every listed chat is pinned
// still lists its pinned chats so a non-empty project never appears empty; folders with unpinned chats show only those.
const onlyPinned = project => { const chats = chatsFor(project).filter(listed); return chats.length > 0 && chats.every(chat => chat.pinned); };
const pinnedHere = project => includePinnedInProject() || onlyPinned(project);
const sortedChats = project => ordered(chatsFor(project).filter(chat => listed(chat) && matchesHere(chat) && (pinnedHere(project) || !chat.pinned)), project.id);
const allChats = () => ordered(shell.ordered(poly.state.projects).flatMap(project => chatsFor(project).filter(chat => listed(chat) && matchesHere(chat) && (includePinnedInProject() || !chat.pinned))), LIST);
function pinnedChats() {
  if (pinnedLayout !== 'top') return [];
  const projects = shell.ordered(poly.state.projects);
  const matching = projects.flatMap(project => [...chatsFor(project), ...sidesFor(project).filter(side => !side.archived)].filter(chat => listed(chat) && matches(chat) && chat.pinned));
  const mine = pinnedOrder === 'recent' ? [...matching].sort(newest('updatedAt')) : ordered(matching, PINNED);
  if (!pinnedGrouped) return mine;
  // When grouped by project, order project groups to match the main sidebar project order, keeping pinned order inside each.
  const rank = new Map(projects.map((project, index) => [project.id, index]));
  const at = new Map(mine.map((chat, index) => [chat.id, index]));
  return [...mine].sort((a, b) => ((rank.get(a.project) ?? Infinity) - (rank.get(b.project) ?? Infinity)) || at.get(a.id) - at.get(b.id));
}
// The Pinned section's key among the drawn groups, and its order's; the key its Manual order had before it was kept under
// every sort, read once by `readPins`.
const PINNED = '\u0000pins';
const OLD_PINNED = '\u0000pinned';
// Worktrees view: under each Git repository project, render a heading per Git working tree (Primary checkout first,
// then configured project folders, then remaining worktrees), each named by `checkout.tree` (branch, creating chat, or
// folder basename) with a `+` button to start a chat there. Empty trees are hidden while a filter is active.
const bare = path => String(path || '').replace(/\/+$/, '');
// Resolve a chat's working tree metadata from `checkout.tree`, falling back to folder/branch/title if absent.
function treeOf(chat, project) {
  // The engine omits `tree.root` when it matches the project's primary folder.
  const known = chat.checkout?.tree;
  if (known) return { ...known, root: bare(known.root || project.path) };
  const folder = bare(chat.checkout?.folder || project.path);
  if (chat.worktree || chat.checkout?.kind === 'worktree') return { root: folder, name: chat.checkout?.branch || chat.title || baseName(folder), primary: false };
  return { root: folder, name: chat.checkout?.branch || baseName(folder), primary: folder === bare(project.path) };
}
// Each project's working trees (the engine's `workingTrees`, `GET /api/projects/:id/trees`: `git worktree list`, as Orca
// lists every tree of a repository), read when By worktree first draws the project and again after the list changes
// (`index`); the trees read before stay drawn until the new answer, and an answer overtaken by a later read is dropped.
const trees = new Map();
function treesOf(project) {
  const known = trees.get(project.id);
  if (!known?.fresh) {
    const entry = { list: known?.list || [], fresh: true };
    trees.set(project.id, entry);
    poly.get(`/api/projects/${encodeURIComponent(project.id)}/trees`).then(answer => {
      if (trees.get(project.id) !== entry) return;
      entry.list = Array.isArray(answer) ? answer : [];
      if (group === 'worktree') redrawGroup(project.id);
    }, () => {});
  }
  return known?.list || [];
}
function byFolder(project) {
  const map = new Map();
  const add = (root, tree) => { if (!map.has(root)) map.set(root, { key: root, tree, chats: [] }); return map.get(root); };
  // While a filter is active, hide working trees that have no matching chats.
  const whole = !filtering();
  if (whole) for (const tree of treesOf(project)) add(bare(tree.top), { root: bare(tree.top), name: tree.name || baseName(tree.top), primary: Boolean(tree.primary) });
  for (const chat of sortedChats(project)) {
    const tree = treeOf(chat, project);
    const entry = add(tree.root, tree);
    if (chat.checkout?.tree?.name) entry.tree = { ...entry.tree, ...tree };
    entry.chats.push(chat);
  }
  // The primary with no chat in it, before the list has come or where the folder is in no repository: the project's folder.
  if (whole && ![...map.values()].some(entry => entry.tree.primary)) add(bare(project.path), { root: bare(project.path), name: baseName(project.path), primary: true });
  if (!showEmptyTrees) for (const [root, entry] of map) if (!entry.chats.length && !entry.tree.primary) map.delete(root);
  const own = project.folders?.length ? project.folders : [{ path: project.path, primary: true }];
  const ranked = [...own.filter(folder => folder.primary), ...own.filter(folder => !folder.primary)].map(folder => bare(folder.path));
  const rank = entry => (entry.tree.primary ? -1 : ranked.includes(entry.key) ? ranked.indexOf(entry.key) : ranked.length);
  // The sort is stable: the trees that are not the project's own folders keep the place of their first chat.
  const list = [...map.values()].sort((a, b) => rank(a) - rank(b));
  // Two trees of one name (two folders on `main`) are told apart by their folder.
  const names = list.map(entry => entry.tree.name);
  return list.map(entry => ({ key: entry.key, tree: entry.tree, chats: entry.chats,
    words: names.filter(name => name === entry.tree.name).length > 1 ? `${baseName(entry.key)} · ${entry.tree.name}` : entry.tree.name }));
}
// In Worktrees view, only Git repository projects group by working trees; General and non-Git folders render as plain
// project groups so the home directory is never shown as a Git worktree with a branch icon.
const byTrees = project => group === 'worktree' && !project.standalone && project.repo !== false;
// A project's chats in the order the sidebar shows them.
const projectChats = project => (byTrees(project) ? byFolder(project).flatMap(folder => folder.chats) : sortedChats(project));
// Show the first 10 chats per group followed by "Show more" / "Show less" (or all matches while searching). If the active
// chat lies past the 10th item, expand its group automatically; in Worktrees view, the 10-item cap applies per tree heading.
const limitOf = key => (expanded.has(key) || query ? Infinity : LIMIT);
const headKey = (project, folder) => `${project.id}\u0000${folder.key}`;
function shownFolders(project) {
  return byFolder(project).map(folder => {
    const key = headKey(project, folder);
    const open = folder.chats.findIndex(chat => chat.id === poly.state.chatId) >= LIMIT;
    return { ...folder, more: folder.chats.length > LIMIT && !query ? key : null, chats: open ? folder.chats : folder.chats.slice(0, limitOf(key)) };
  });
}
function visibleChats(project) {
  if (byTrees(project)) return shownFolders(project).flatMap(folder => folder.chats);
  return sortedChats(project).slice(0, limitOf(project.id));
}

// ---- Rows -------------------------------------------------------------------------------------------------------------
function toolButton(iconName, label, run, extra = {}) {
  return el('button', { type: 'button', class: 'icon-btn', title: extra.title || label, 'aria-label': extra.aria || label, disabled: Boolean(extra.disabled), onclick: event => { event.stopPropagation(); run(event); } }, icon(iconName));
}
// Leading chat mark: agent logo (or terminal icon for terminal-only chats) with an unread corner dot when unread.
// Shared by sidebar, History, and command palette (`inline` for inline flow; `read` allows a snapshot unread set).
export function chatMark(chat, inline = false, read = unread) {
  const mark = chat.agent ? agentMark(chat.agent) : (chat.terminals || 0) > 0 ? icon('terminal') : null;
  const isUnread = read.has(chat.id);
  return el('span', { class: `chat-mark${inline ? ' inline' : ''}${isUnread ? ' unread' : ''}`, title: isUnread ? 'Unread' : null },
    mark, isUnread ? el('span', { class: 'unread-dot' }) : null);
}
// A running chat's time, "12s", "3m", "1h 5m", as T3 Code's `formatWorkingDurationLabel`.
function elapsed(since) {
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(since)) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
// The times of the running chats on screen move on each second while any shows, and no timer runs otherwise (T3 Code's
// `useNowSecond`: one tick for every working row).
let ticking = null;
function tick() {
  const nodes = document.querySelectorAll('.state-time[data-since]');
  if (!nodes.length) { clearInterval(ticking); ticking = null; return; }
  for (const node of nodes) node.textContent = elapsed(node.dataset.since);
}
const startTicking = () => { if (!ticking && document.querySelector('.state-time[data-since]')) ticking = setInterval(tick, 1000); };
// Trailing status/age slot on a chat row: waiting state, running spinner + elapsed time, failed turn, background count,
// or relative age (never covered by hover buttons). Uses compact labels ("Approval", "Input", "Limited") so titles keep
// horizontal room, with full descriptions in the tooltip.
const SHORT_WAIT = { approval: 'Approval', question: 'Input', setup: 'Setup failed', limit: 'Limited' };
export function stateNode(chat) {
  // Its words are its tooltip too, for while the pointer is on the row and only its icon shows.
  const state = (tone, mark, words, extra = null, title = null) => el('span', { class: 'chat-state', dataset: { tone }, title: title || words }, mark, el('span', null, words), extra);
  if (chat.waitingFor) return state(chat.waitingFor === 'setup' ? 'danger' : 'warn', icon(chat.waitingFor === 'approval' ? 'approval' : chat.waitingFor === 'question' ? 'question' : 'warning'),
    SHORT_WAIT[chat.waitingFor] || 'Input', null, waitWords(chat));
  // Running state: spinner + elapsed time, with "Working" in tooltip and screen-reader text so titles fit at 275 px.
  if (runs(chat)) {
    const since = typeof chat.since === 'string' && Number.isFinite(Date.parse(chat.since)) ? chat.since : null;
    return el('span', { class: 'chat-state', dataset: { tone: 'work' }, title: 'Working' }, el('span', { class: 'spinner' }),
      el('span', { class: since ? 'sr-only' : null }, 'Working'), since ? el('span', { class: 'state-time', dataset: { since } }, elapsed(since)) : null);
  }
  if (chat.last === 'failed') return state('danger', icon('failed'), 'Failed');
  if (chat.background > 0) return state('muted', icon('terminal'), String(chat.background), null, `${chat.background} in background`);
  return el('span', { class: 'age' }, age(chat.updatedAt));
}
// Format checkout location: "Worktree" or "Local" plus tree/branch name (or commit + base branch when detached).
const isLinkedWorktree = chat => Boolean(chat?.checkout?.kind === 'worktree' || chat?.checkout?.removed || chat?.worktree || chat?.checkout?.tree?.primary === false);
function checkoutWords(chat, mode = 'always') {
  const checkout = chat.checkout;
  if (!checkout || mode === 'off' || mode === false) return '';
  if (mode === 'worktrees' && !isLinkedWorktree(chat)) return '';
  if (checkout.removed) return 'Worktree cleaned up';
  const kind = checkout.kind === 'worktree' || checkout.tree?.primary === false ? 'Worktree' : 'Local';
  const name = checkout.tree?.name || checkout.branch;
  if (name) return `${kind} · ${name}`;
  if (checkout.commit) return `${kind} · ${checkout.commit}${checkout.from ? ` from ${checkout.from}` : ''}`;
  return kind;
}
// Pull request badge (`ChatSummary.pr`): PR number tinted by CI/conflict status while open, with status text in tooltip.
const OPEN_PR = { conflicts: 'Open PR, merge conflicts', failing: 'Open PR, checks failing', pending: 'Open PR, checks pending', passing: 'Open PR, checks passing' };
const SHUT_PR = { draft: 'Draft PR', merged: 'Merged PR', closed: 'Closed PR' };
function prMark(pr) {
  if (!pr || typeof pr.number !== 'number') return null;
  const checks = pr.state === 'open' ? (pr.conflicts ? 'conflicts' : pr.checks || '') : '';
  const words = (pr.state === 'open' ? OPEN_PR[checks] : SHUT_PR[pr.state]) || 'Open PR';
  return el('span', { class: 'chat-pr', title: words, dataset: { state: pr.state, checks } }, `#${pr.number}`, el('span', { class: 'sr-only' }, ` ${words}`));
}
// Optional second metadata line under a chat row: tags, project/machine name (in flat List view so line 1 keeps room
// for the title), working tree label, and next scheduled run. Pinned rows use `detailsLine` instead.
function rowLine(chat, withTree, owner = null) {
  const parts = [];
  const tags = tagChips(chat.tags);
  if (tags) parts.push(tags);
  if (owner) parts.push(el('span', { class: 'chat-line-part' }, el('span', { class: 'chat-line-words' }, owner.name)));
  // Render remote host mark (server icon + status corner dot) and host name.
  if (owner?.connection) parts.push(el('span', { class: 'chat-line-part', title: machineTitle(owner.connection) }, connectionMark(owner.connection), el('span', { class: 'chat-line-words' }, machineName(owner.connection))));
  const tree = checkoutWords(chat, withTree);
  if (tree) parts.push(el('span', { class: 'chat-line-part' }, icon('branch'), el('span', { class: 'chat-line-words' }, tree)));
  parts.push(nextRunPart(chat));
  return parts.some(Boolean) ? el('span', { class: 'chat-line' }, parts) : null;
}
function nextRunPart(chat) {
  const schedule = scheduleOf(chat);
  if (!schedule || schedule.paused || !schedule.nextRunAt || !Number.isFinite(new Date(schedule.nextRunAt).getTime())) return null;
  const date = new Date(schedule.nextRunAt);
  return el('span', { class: 'chat-line-part', title: date.toISOString() }, icon('clock'), el('span', { class: 'chat-line-words' }, `Next run ${nextRunLabel(date)}`));
}
// Running sub-agent count ("2 agents") for the Pinned Details line.
function agentsPart(chat) {
  const count = chat.subagents || 0;
  return count > 0 ? el('span', { class: 'chat-line-part', title: `${count} ${count === 1 ? 'sub-agent' : 'sub-agents'} working` }, icon('agent'), el('span', { class: 'chat-line-words' }, `${count} ${count === 1 ? 'agent' : 'agents'}`)) : null;
}
// Optional Details second line under a Pinned row: worktree branch, tags, pull request, running sub-agents, and next run.
function detailsLine(chat) {
  const words = checkoutWords(chat, rowWorktree === 'always' ? 'always' : 'worktrees');
  const name = chat.checkout?.removed ? words : chat.checkout?.tree?.name || chat.checkout?.branch || words;
  const parts = [
    words ? el('span', { class: 'chat-line-part', title: words }, icon('branch'), el('span', { class: 'chat-line-words' }, name)) : null,
    tagChips(chat.tags),
    prMark(chat.pr),
    agentsPart(chat),
    nextRunPart(chat),
  ];
  return parts.some(Boolean) ? el('span', { class: 'chat-line' }, parts) : null;
}
// Prefix forked chat titles with "Fork ·" and set a "Fork of {source}" tooltip (stripping any trailing " (fork)").
const forkOf = chat => (chat.forkedFrom && typeof chat.forkedFrom === 'object' ? chat.forkedFrom : null);
export function chatTitle(chat) {
  const fork = forkOf(chat);
  const title = chat.title || 'New chat';
  if (!fork) return el('span', { class: 'chat-title' }, title);
  const source = fork.title ? (fork.forked ? `Fork · ${fork.title}` : fork.title) : null;
  return el('span', { class: 'chat-title', title: source ? `Fork of ${source}` : 'Fork of another chat' },
    el('span', { class: 'fork-mark' }, 'Fork · '), title.replace(/ \(fork\)$/, ''));
}
// Sidebar chat row: agent logo, title, pin/remote indicators, PR badge, status/age, and hover tools (Archive/Unpin + ⋯
// beside the trailing slot, never overlapping age). Click opens the chat, ⌘/⇧-click multi-selects, right-click opens
// context menu, and dragging reorders or moves between projects/worktrees.
// While Claude Code Remote Control is active, shows a phone icon after the title (bridge controls live in the composer).
function remoteMark(chat) {
  if (!chat.remote?.on) return null;
  const words = `Remote Control on${chat.remote.state ? ` · ${chat.remote.state}` : ''}`;
  return el('span', { class: 'chat-remote', title: words }, phoneIcon(), el('span', { class: 'sr-only' }, words));
}
// Right-aligned project label on flat Pinned rows (with remote machine mark when remote) so titles stay left-aligned.
function placeMark(project) {
  const remote = project.connection || null;
  return el('span', { class: 'chat-place', title: remote ? `${project.name} · ${machineName(remote)}:${project.path}` : project.path },
    remote ? connectionMark(remote) : null, el('span', { class: 'chat-place-name' }, project.name));
}
export function chatRow(chat, { project = false, line: withLine = rowWorktree, inPinned = false, details = false } = {}) {
  // A side chat's row (above, "Side chats as rows"): under its chat one step in, or in Pinned; never selected with
  // others, since what several selected chats share (Archive, Move) is not a side chat's.
  const side = isSide(chat);
  const selected = !side && chat.id === poly.state.chatId;
  const title = chat.title || 'New chat';
  const owner = project ? shell.projectById(chat.project) : null;
  // Pinned rows default to a single line (logo, title, project when flat, status/age); Details enables a second line.
  const second = inPinned ? (details ? detailsLine(chat) : null) : rowLine(chat, withLine, owner);
  const parentTitle = side ? chat.sideParentTitle || rowChat(chat.sideParent)?.title || 'New chat' : '';
  const row = el('div', {
    class: `side-row chat-row${side && !inPinned ? ' side-chat-row' : ''}${selected ? ' selected' : ''}${selection.has(chat.id) ? ' multi-selected' : ''}${unread.has(chat.id) ? ' unread' : ''}${second ? ' has-line' : ''}`,
    role: 'treeitem', tabIndex: -1, 'aria-selected': String(selection.size ? selection.has(chat.id) : selected),
    title: side ? `${title}\nSide chat of ${parentTitle}` : forkOf(chat) ? null : title, draggable: 'true',
    dataset: { chat: chat.id, nav: '', ...(side ? { parent: chat.sideParent } : {}) },
    onclick: event => {
      if (side) { if (selection.size) { selection.clear(); render(); } openSide(chat); return; }
      if (event.shiftKey || event.metaKey || event.ctrlKey) { event.preventDefault(); selectChat(chat.id, event.shiftKey, event.currentTarget); return; }
      if (selection.size) { selection.clear(); render(); }
      selectionAnchor = chat.id; poly.openChat(chat.id);
    },
    oncontextmenu: event => { event.preventDefault(); if (side) sideMenu({ x: event.clientX, y: event.clientY }, chat); else sidebarChatMenu(event, chat.id); },
  }, chatMark(chat),
  // Keep line 1 non-wrapping so an optional second line never displaces status/age; the title truncates first.
  el('span', { class: 'chat-main' }, chatTitle(chat), chat.pinned && !inPinned ? el('span', { class: 'chat-pin', title: 'Pinned' }, icon('pin')) : null, remoteMark(chat),
    el('span', { class: 'row-gap' }), inPinned ? null : prMark(chat.pr), inPinned && owner ? placeMark(owner) : null,
    // Trailing status/age slot followed by hover tools at the right edge so clicks on the title never hit hover icons.
    // In Pinned with Show time off, omit idle ages while keeping active/waiting states.
    el('span', { class: 'row-end' }, ((end) => (inPinned && !pinnedTime && end.classList.contains('age') ? null : end))(stateNode(chat))),
    el('span', { class: 'row-tools' },
      inPinned && chat.pinned ? toolButton('pin', 'Unpin', () => pinChat(chat.id).catch(shell.fail), { title: 'Unpin', aria: `Unpin ${title}` }) : null,
      // In Pinned, Unpin replaces Archive as the hover shortcut (Archive stays in ⋯ / right-click) to keep two hover icons.
      chat.archived || (inPinned && chat.pinned) || side ? null : toolButton('archive', 'Archive chat', () => archiveChat(chat.id).catch(shell.fail), { title: `Archive chat${keyOf('chat.archive') ? ` ${keyOf('chat.archive')}` : ''}` }),
      toolButton('more', 'More', event => (side ? sideMenu(event.currentTarget, chat) : sidebarChatMenu(event.currentTarget, chat.id)), { aria: `${title} options` }))), second);
  if (side && !inPinned) row.draggable = false;
  return row;
}
// Folded group summary badge: highest-priority state across contained chats (waiting, running spinner, or unread dot).
// Includes pinned chats when shown inside folders, and visible working side chats when enabled.
function foldedState(project) { return foldedOf([...(project.chats || []), ...(project.chats || []).flatMap(chat => standingSides(chat))], pinnedHere(project)); }
function foldedOf(all, pinnedToo = includePinnedInProject()) {
  const chats = all.filter(chat => listed(chat) && (pinnedToo || !chat.pinned));
  const waiting = chats.find(chat => chat.waitingFor);
  if (waiting) return stateNode(waiting);
  if (chats.some(runs)) return el('span', { class: 'spinner', title: 'Running' });
  if (chats.some(chat => unread.has(chat.id))) return el('span', { class: 'unread-dot', title: 'Unread' });
  return null;
}
// Project row header: shows remote host badge (opening the host menu) when not grouped by machine, plus a secondary
// status/action line (Connect / Retry) while disconnected. Hover tools provide Mark all as read (when unread chats
// exist), New chat (when connected), and More; shared with project headings inside grouped Pinned.
function projectTools(project) {
  const counted = project.chats || [];
  return el('span', { class: 'row-tools' },
    // Quick hover action to mark all unread chats in this project as read (also available in the project menu).
    counted.some(chat => unread.has(chat.id)) ? toolButton('check', 'Mark all as read', () => markProjectRead(project.id)) : null,
    // Omit + while disconnected so the host name keeps room under the pointer (the status line below offers Connect/Retry).
    notConnected(project) ? null : toolButton('plus', `New chat in ${project.name}`, () => poly.newChat(project.id), { disabled: project.available === false }),
    toolButton('more', 'More', event => projectMenu(event.currentTarget, project.id), { aria: `${project.name} options` }));
}
function projectRow(project) {
  const chats = sortedChats(project);
  const open = isOpen(project) || Boolean(query && chats.length);
  const missing = project.available === false;
  const remote = Boolean(project.connection);
  const machine = remote ? machineName(project.connection) : '';
  const connection = connectionOf(project.connection);
  const away = notConnected(project);
  const location = remote ? `${machine}:${project.path}` : missing ? 'This project folder was deleted or moved' : project.path;
  const counted = project.chats || [];
  const title = `${location}\n${counted.length} chats · ${counted.filter(runs).length} active · ${counted.filter(chat => unread.has(chat.id)).length} unread · ${counted.filter(chat => chat.waitingFor).length} waiting`;
  // Highlight the active project's folder icon (`current`, updated by onRoute).
  const current = project.id === poly.state.project?.id;
  const named = remote && group !== 'connection';
  const second = named && away && connection ? machineLine(connection, { withWhy: false }) : null;
  // Show General's default folder (`~` or configured `projectlessFolder` basename) with full path on hover.
  const generalHint = project.standalone && !remote
    ? (poly.state.settings?.projectlessFolder ? baseName(poly.state.settings.projectlessFolder) : '~')
    : null;
  const first = [el('span', { class: 'project-icon' }, missing && !remote ? icon('warning') : project.standalone ? icon('chat') : projectMark(project), icon('chevron-right')),
  el('span', { class: 'side-label project-label' }, project.name),
  generalHint ? el('span', { class: 'project-home-hint', title: project.path }, generalHint) : null,
  named ? el('button', {
    type: 'button', class: 'project-machine', title: machineTitle(project.connection), 'aria-haspopup': 'menu',
    onclick: event => { event.stopPropagation(); machineMenu(event.currentTarget, project.connection); },
  }, connectionMark(project.connection), el('span', { class: 'project-machine-name' }, machine)) : null,
  el('span', { class: 'row-end' }, open ? null : foldedState(project)),
  projectTools(project)];
  // With the machine's line under it, line 1 is one box that never wraps, as a chat row's is (`.chat-main`).
  return el('div', {
    class: `side-row project-row${chats.length ? '' : ' empty'}${missing && !remote ? ' missing' : ''}${current ? ' current' : ''}${second ? ' has-line' : ''}`, role: 'treeitem', tabIndex: -1,
    'aria-expanded': chats.length ? String(open) : null, title, draggable: 'true',
    dataset: { project: project.id, nav: '' },
  }, second ? [el('span', { class: 'row-main' }, first), second] : first);
}
const showMoreRow = key => el('button', { type: 'button', class: 'side-row show-more', tabIndex: -1, dataset: { more: key, nav: '' } }, expanded.has(key) ? 'Show less' : 'Show more');
import { projectMark } from './projects.js';
// Build a chat row adapted for its container: flat List includes project name; Worktrees omits tree line (heading names
// it); Pinned renders single-line without a duplicate pin mark (optional Details line); project folders keep quiet pin.
const listRow = (chat, { inPinned = false, hideProject = false } = {}) => (inPinned
  ? chatRow(chat, { project: !hideProject, inPinned: true, details: pinnedDetails })
  : chatRow(chat, { project: group === 'list', line: group === 'worktree' ? false : rowWorktree, inPinned: false }));
// ---- Side chats as rows ----------------------------------------------------------------------------------------------
// Side chats are stored alongside a project's chats in `sides` (`core.js` `sidesApart`). When "Working side chats" is
// enabled, active, waiting, or unread side chats nest indented under their parent chat row and clear once viewed.
// Pinned side chats appear in Pinned regardless of that toggle. Clicking opens the side chat's tab inside its parent.
const sidesFor = project => project?.sides || [];
const sideOf = id => {
  for (const project of poly.state.projects) { const side = sidesFor(project).find(item => item.id === id); if (side) return side; }
  return null;
};
// A row's chat, a side chat's too: what drag and drop reads of a row.
const rowChat = id => shell.chatSummary(id) || sideOf(id);
const isSide = chat => Boolean(chat?.sideParent);
const sideTab = side => `side:${side.sideParent}:${side.id}`;
const sideShown = side => document.visibilityState === 'visible' && Boolean(poly.tabs?.isShown?.(sideTab(side)));
// A pinned side chat renders in Pinned (`pinnedChats`), so show it nested under its parent only when pinned chats also
// appear inside project folders — never nested inside Pinned itself (avoiding duplicates in Pinned's manual order).
const standingSides = (chat, inPinned = false) => {
  if (!showWorkingSides) return [];
  const project = shell.projectById(chat.project);
  return sidesFor(project).filter(side => side.sideParent === chat.id && !side.archived && (runs(side) || side.waitingFor || unread.has(side.id))
    && (!side.pinned || (!inPinned && pinnedHere(project))));
};
// Under a filter, a chat stands where one of its side chats that stands matches, so that Activity or a tag finds it.
const matchesHere = chat => matches(chat) || (showWorkingSides && filtering() && standingSides(chat).some(matches));
function openSide(side) {
  Promise.resolve(poly.openChat(side.sideParent))
    .then(() => poly.background?.open?.({ kind: 'side', id: side.id, agent: side.agent, title: side.title })).catch(shell.fail);
}
const sideMenu = (anchor, side) => import('./projects.js').then(module => module.sideChatMenu(anchor, side.id, side.sideParent)).catch(shell.fail);
const sideRows = (chat, inPinned = false) => standingSides(chat, inPinned).filter(side => !filtering() || matches(side)).map(side => chatRow(side, { line: false }));
// A chat's row and, under it, its working side chats where the option is on.
const rowsOf = (chat, options = {}) => [listRow(chat, options), ...sideRows(chat, Boolean(options.inPinned))];
// Worktree header row (Orca-style): branch icon, tree name, "Primary" badge for the main checkout, active highlight,
// and `+` / `⋯` hover actions. Clicking opens the tree's newest chat or starts a new chat there if empty.
const headOf = folder => `${folder.key}\u0000${folder.words}`;
async function newChatIn(project, folder) {
  try {
    const summary = await poly.post('/api/chats/new-in', { project: project.id, folder: folder.key });
    shell.applySummary(summary);
    await poly.openChat(summary.id);
  } catch (error) { shell.fail(error); }
}
const openTreeKey = () => {
  const chat = shell.chatSummary(poly.state.chatId);
  const project = chat && shell.projectById(chat.project);
  return project ? `${project.id}\u0000${treeOf(chat, project).root}` : null;
};
function treeRow(project, folder) {
  const key = `${project.id}\u0000${folder.key}`;
  const off = project.available === false || notConnected(project);
  return el('div', {
    class: `side-row tree-row${key === openTreeKey() ? ' current' : ''}`, role: 'treeitem', tabIndex: -1, title: folder.key,
    dataset: { tree: key, of: project.id, root: folder.key, nav: '' },
  }, el('span', { class: 'tree-icon' }, icon('branch')),
  el('span', { class: 'side-label worktree-words' }, folder.words),
  folder.tree.primary ? el('span', { class: 'worktree-primary' }, 'Primary') : null,
  el('span', { class: 'row-gap' }),
  el('span', { class: 'row-tools' }, toolButton('plus', `New chat in ${folder.words}`, () => newChatIn(project, folder), { disabled: off }),
    toolButton('more', 'More', event => treeMenu(event.currentTarget, project, folder), { aria: `${folder.words} options` })));
}
const treeAt = row => {
  const project = shell.projectById(row.dataset.of);
  const folder = project && byFolder(project).find(item => item.key === row.dataset.root);
  return folder ? { project, folder } : null;
};
// Worktree context menu: New chat, Copy path, Reveal in Finder (local only), and Delete worktree… for empty managed
// worktrees (`/api/review/worktrees`), honoring the Settings › Worktrees confirmation preference.
function treeMenu(anchor, project, folder) {
  const away = project.connection ? `On ${machineName(project.connection)}` : null;
  poly.ui.menu(anchor, [
    { label: `New chat in ${folder.words}`, disabled: project.available === false || notConnected(project), run: () => newChatIn(project, folder) },
    '-',
    { label: 'Copy path', run: () => copyText(folder.key) },
    { label: 'Reveal in Finder', disabled: Boolean(away), title: away, run: () => Promise.resolve(poly.open('finder', { path: folder.key })).catch(shell.fail) },
    ...(!folder.tree.primary && !folder.chats.length ? ['-', { label: 'Delete worktree…', danger: true, run: () => deleteTree(project, folder).catch(shell.fail) }] : []),
  ]);
}
async function deleteTree(project, folder) {
  const suffix = project.connection ? `?connection=${encodeURIComponent(project.connection)}` : '';
  const rows = await poly.get(`/api/review/worktrees${suffix}`);
  const row = (Array.isArray(rows) ? rows : []).find(item => bare(item.path) === bare(folder.key));
  if (!row) { poly.ui.toast('Poly deletes only the worktrees listed in Settings › Worktrees.', { error: true }); return; }
  if (poly.store.get('ask-delete-worktrees', true) !== false && !await poly.ui.confirm({ title: 'Delete this worktree?', danger: true, confirm: 'Delete worktree',
    body: 'This deletes the worktree’s files and archives chats using it. A recovery snapshot is saved first.' })) return;
  await poly.post(`/api/review/worktrees/delete${suffix}`, { id: row.id });
  const entry = trees.get(project.id);
  if (entry) entry.fresh = false;
  redrawGroup(project.id);
}
// A tree row's click: its newest chat opens; a tree with none starts one there.
function selectTree(row) {
  const { project, folder } = treeAt(row) || {};
  if (!folder) return;
  const latest = [...folder.chats].sort(newest('updatedAt'))[0];
  if (latest) poly.openChat(latest.id);
  else if (project.available !== false && !notConnected(project)) newChatIn(project, folder);
}
function projectGroup(project) {
  const box = el('div', { class: `project${notConnected(project) ? ' away' : ''}`, role: 'group', dataset: { id: project.id } }, projectRow(project));
  const ids = [];
  const heads = [];
  const chats = sortedChats(project);
  // In Worktrees view, draw working trees even when empty (unless a filter is active).
  if ((isOpen(project) || query) && (chats.length || (byTrees(project) && !filtering()))) {
    if (byTrees(project)) {
      for (const folder of shownFolders(project)) {
        box.append(el('div', { class: 'worktree-group', role: 'group', 'aria-label': folder.words },
          treeRow(project, folder), folder.chats.flatMap(chat => rowsOf(chat)), folder.more ? showMoreRow(folder.more) : null));
        ids.push(...folder.chats.map(chat => chat.id));
        heads.push(headOf(folder));
      }
    } else {
      for (const chat of visibleChats(project)) { box.append(...rowsOf(chat)); ids.push(chat.id); }
      if (chats.length > LIMIT && !query) box.append(showMoreRow(project.id));
    }
  }
  drawn.set(project.id, { group: box, ids, heads });
  return box;
}
// Flat "List" view: all listed chats across projects, showing project name on line 2, capped at 10 with Show more.
function oneList() {
  const chats = allChats();
  const shown = chats.slice(0, limitOf(LIST));
  const node = el('div', { class: 'project one-list', role: 'group' }, shown.flatMap(chat => rowsOf(chat)),
    chats.length > LIMIT && !query ? showMoreRow(LIST) : null);
  drawn.set(LIST, { group: node, ids: shown.map(chat => chat.id), heads: [] });
  return chats.length ? node : null;
}
// Pinned section rendered directly under the anchored filters/view controls, obeying active filters, collapsible via
// `pinned-folded`, and supporting Manual or Most recent order (flat or grouped by project).
function togglePinnedFold() {
  pinnedFolded = !pinnedFolded;
  poly.store.set('pinned-folded', pinnedFolded);
  render();
}
// Per-project heading inside grouped Pinned: project icon/name, remote host badge/menu, hover tools, and right-click menu.
function pinnedProject(projectId, items) {
  const project = shell.projectById(projectId);
  const remote = project?.connection || null;
  return el('div', { class: 'pinned-project-group', role: 'group', 'aria-label': project?.name || 'Project', dataset: { pinnedProject: projectId } },
    el('div', { class: 'pinned-project-label', title: project ? (remote ? `${machineName(remote)}:${project.path}` : project.path) : null, dataset: project ? { projectLabel: projectId } : {} },
      project ? (project.standalone ? icon('chat') : projectMark(project)) : icon('folder'),
      el('span', { class: 'pinned-project-name' }, project?.name || 'Project'),
      remote ? el('button', {
        type: 'button', class: 'project-machine', title: machineTitle(remote), 'aria-haspopup': 'menu',
        onclick: event => { event.stopPropagation(); machineMenu(event.currentTarget, remote); },
      }, connectionMark(remote), el('span', { class: 'project-machine-name' }, machineName(remote))) : null,
      // After the machine in the page, so the keys reach it and then the tools, as on its row; drawn at its left
      // (`sidebar.css`), so that under the pointer its name never moves.
      project ? projectTools(project) : null),
    items.flatMap(chat => rowsOf(chat, { inPinned: true, hideProject: true })));
}
function pinnedGroup() {
  const chats = pinnedChats();
  if (!chats.length) return null;
  const body = [];
  if (!pinnedFolded) {
    if (pinnedGrouped) {
      const byProject = new Map();
      for (const chat of chats) {
        if (!byProject.has(chat.project)) byProject.set(chat.project, []);
        byProject.get(chat.project).push(chat);
      }
      for (const [projectId, items] of byProject) body.push(pinnedProject(projectId, items));
    } else {
      body.push(...chats.flatMap(chat => rowsOf(chat, { inPinned: true })));
    }
  }
  // Pinned section heading (visually distinct from project rows): click folds/unfolds, ⋯ and right-click open Pinned
  // options, and when folded shows the highest-priority state badge alongside the pinned chat count.
  const headBtn = el('div', {
    class: 'side-row pinned-heading',
    role: 'button', tabIndex: -1,
    'aria-expanded': String(!pinnedFolded),
    title: pinnedFolded ? `Expand Pinned chats (${chats.length})` : 'Collapse Pinned chats',
    dataset: { nav: '', pinnedHead: '' },
  }, el('span', { class: 'pinned-heading-label' }, 'Pinned'), el('span', { class: 'pinned-fold' }, icon('chevron-down')),
  el('span', { class: 'row-gap' }),
  el('span', { class: 'row-end' }, pinnedFolded ? [foldedOf(chats, true), el('span', { class: 'section-count' }, String(chats.length))] : null),
  el('span', { class: 'row-tools' }, toolButton('more', 'Pinned options', event => poly.ui.menu(event.currentTarget, pinnedItems()))));
  const node = el('div', { class: `pinned-group${pinnedFolded ? ' folded' : ''}`, role: 'group', 'aria-label': 'Pinned' }, headBtn, ...body);
  drawn.set(PINNED, { group: node, ids: pinnedFolded ? [] : chats.map(chat => chat.id), heads: [] });
  return node;
}
const noMatch = () => el('p', { class: 'side-empty' }, query ? 'No chats match' : 'No chats match the filters');
// ---- Machines view ---------------------------------------------------------------------------------------------------
// Collapsible host header rows (modeled on Orca's `HostSectionHeader.tsx` and VS Code's Remote Explorer): server glyph
// with status corner badge (`connectionMark`), host name, inline state and primary action (Connect / Retry) when not
// connected, failure details on a second line, hover actions (+ Add folder, Settings, ⋯ menu), and persisted fold state.
// Lists all configured hosts even with zero projects so a newly added host can receive its first folder directly.
const LOCAL = '\u0000local';
const foldedMachines = new Set(poly.store.get('machines-folded', []) || []);
const machineTitle = id => {
  const status = connectionOf(id);
  if (!status) return machineName(id);
  const { word, why } = machineState(status);
  return [`${status.name} · ${word}`, why].filter(Boolean).join('\n');
};
// The machine's menu, its acts from `machines.js`, loaded at the first.
function machineMenu(anchor, id) {
  const status = connectionOf(id);
  if (!status) return;
  import('./machines.js').then(module => poly.ui.menu(anchor, module.machineItems(status))).catch(shell.fail);
}
function runAct(id) {
  const status = connectionOf(id);
  if (status) import('./machines.js').then(module => module.machineAct(status)?.run()).catch(shell.fail);
}
// Secondary connection status line when a host is not Connected: status word, optional failure reason (omitted inline
// under project rows where width is tight, kept as tooltip), and inline Connect/Retry button.
function machineLine(status, { withAct = true, withWhy = true } = {}) {
  const { word, why, tone } = machineState(status);
  const act = withAct ? actLabel(status) : null;
  return el('span', { class: 'machine-line', dataset: { tone } },
    el('span', { class: 'machine-state', title: why || null }, word),
    why && withWhy ? el('span', { class: 'machine-why', title: why }, why) : el('span', { class: 'row-gap' }),
    act && act !== 'Disconnect' ? el('button', { type: 'button', class: 'machine-act', onclick: event => { event.stopPropagation(); runAct(status.id); } }, act) : null);
}
function machineRow(id, projects) {
  const key = id || LOCAL;
  const status = id ? connectionOf(id) : null;
  const folded = foldedMachines.has(key);
  const name = id ? machineName(id) : 'This Mac';
  // Connected says nothing in words, its green mark says it, as Orca's host header keeps healthy silent
  // (`HostSectionHeader.tsx` `HostHeaderHealthIcon`: "only surface states needing attention").
  const state = status && status.state !== 'connected' ? machineState(status) : null;
  const act = actLabel(status);
  const local = !id;
  const add = local ? () => poly.commands.run('project.add') : () => poly.commands.run(`connection.add-folder:${id}`);
  const menu = event => (local ? poly.ui.menu(event, [{ label: 'Add project…', run: add }, { label: 'Import projects…', run: () => importProjects() }]) : machineMenu(event, id));
  const mark = local ? el('span', { class: 'connection-mark', dataset: { tone: 'local' } }, icon('server')) : connectionMark(id);
  return el('div', {
    class: `side-row machine-row${state?.why ? ' has-line' : ''}`, role: 'treeitem', tabIndex: -1, 'aria-expanded': String(!folded),
    title: local ? 'This Mac' : machineTitle(id), dataset: { machine: key, nav: '' },
    oncontextmenu: event => { event.preventDefault(); menu(event); },
  }, el('span', { class: 'row-main' }, el('span', { class: 'machine-fold' }, icon('chevron-down')), mark,
    el('span', { class: 'side-label machine-name' }, name),
    // Show status on its own line with failure details when failed, otherwise inline beside the host name.
    state && !state.why ? el('span', { class: 'machine-state', dataset: { tone: state.tone } }, state.word) : null,
    el('span', { class: 'row-gap' }),
    act && act !== 'Disconnect' ? el('button', { type: 'button', class: 'machine-act', onclick: event => { event.stopPropagation(); runAct(id); } }, act) : null,
    el('span', { class: 'row-end' }, folded ? foldedOf(projects.flatMap(project => project.chats || [])) : null),
    el('span', { class: 'row-tools' },
      // + where a folder can be added now (this Mac, a Connected machine); the menu keeps Add folder… with why it waits.
      local || status?.state === 'connected' ? toolButton('plus', local ? 'Add project' : `Add folder on ${name}`, add) : null,
      // Settings gear opens Settings › Connections focused on this host, alongside the ⋯ menu.
      local ? null : toolButton('settings', `Edit ${name} connection`, () => poly.settings.open('connections', `connection:${id}`)),
      toolButton('more', 'More', event => menu(event.currentTarget), { aria: `${name} options` }))),
  state?.why ? machineLine(status, { withAct: false }) : null);
}
function connectionGroups(projects) {
  const groups = new Map([['', []], ...(filtering() ? [] : (poly.state.connections || []).map(connection => [connection.id, []]))]);
  for (const project of projects) {
    const id = project.connection || '';
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(project);
  }
  const order = ['', ...(poly.state.connections || []).map(connection => connection.id)];
  return [...groups].filter(([id, list]) => id || list.length || !filtering()).sort(([a], [b]) => order.indexOf(a) - order.indexOf(b)).map(([id, list]) => {
    const title = id ? machineName(id) : 'This Mac';
    const folded = foldedMachines.has(id || LOCAL);
    return el('section', { class: 'connection-group', role: 'group', 'aria-label': title, dataset: { machine: id || LOCAL } },
      machineRow(id || null, list), ...(folded ? [] : list.map(projectGroup)));
  });
}
function toggleMachine(key) {
  if (!foldedMachines.delete(key)) foldedMachines.add(key);
  keep('machines-folded', foldedMachines);
  render();
}

// ---- Drawing ---------------------------------------------------------------------------------------------------------
function focusOrigin(node) {
  const row = node?.closest?.('.side-row');
  if (!row) return null;
  return {
    chat: row.dataset.chat || null,
    project: row.dataset.project || null,
    inPinned: Boolean(row.closest('.pinned-group')),
    projectId: row.closest('.project[data-id]')?.dataset.id || null,
  };
}
function render() {
  drawn.clear();
  const focused = focusOrigin(document.activeElement);
  const pinned = pinnedGroup();
  // While a filter is active, hide projects that have no matching chats.
  const projects = shell.ordered(poly.state.projects).filter(project => !filtering() || sortedChats(project).length);
  const rest = group === 'list' ? [oneList()].filter(Boolean)
    : group === 'connection' ? connectionGroups(projects) : projects.map(projectGroup);
  // Keep `listHead` anchored above `list`, with `Pinned` at the top of `list` under filters and view controls.
  list.replaceChildren();
  const bulk = selectionBar();
  if (bulk) list.append(bulk);
  if (pinned) list.append(pinned);
  // Show unreadable chat logs above projects (their project cannot be inferred until the log loads).
  if (unreadable.length && !query) list.append(el('div', { class: 'project unreadable-chats', role: 'group', 'aria-label': "Chats that couldn't be loaded" }, unreadable.map(unreadableRow)));
  list.append(...(filtering() && !pinned && !rest.length ? [noMatch()] : rest));
  roving(focused);
  renderHead();
  drawFilter();
  startTicking();
}
// WAI-ARIA roving tabindex: one tree row accepts Tab, arrow keys move between rows.
function roving(focused = null) {
  const rows = [...list.querySelectorAll('[data-nav]')];
  rows.forEach(row => { row.tabIndex = -1; });
  const pick = (focused?.chat && (rows.find(row => row.dataset.chat === focused.chat
      && Boolean(row.closest('.pinned-group')) === Boolean(focused.inPinned)
      && (!focused.projectId || row.closest('.project[data-id]')?.dataset.id === focused.projectId))
    || rows.find(row => row.dataset.chat === focused.chat)))
    || (focused?.project && rows.find(row => row.dataset.project === focused.project))
    || rows.find(row => row.classList.contains('selected')) || rows[0];
  if (pick) pick.tabIndex = 0;
  if (focused && pick && list.contains(document.activeElement) === false && document.activeElement === document.body) pick.focus({ preventScroll: true });
}
// Only unmodified arrow keys belong to the tree; modified arrows (e.g. ⌥⌘←/→) fall through to app shortcuts.
const modifiedArrow = event => Boolean(event.key?.startsWith('Arrow')) &&(event.metaKey || event.altKey || event.ctrlKey || event.shiftKey);
// Handle ↑/↓ navigation between tree rows and Enter activation; returns true when handled.
export function treeKeys(event) {
  const row = event.target;
  const rows = [...event.currentTarget.querySelectorAll('[data-nav]')];
  if (!rows.includes(row) || modifiedArrow(event)) return false;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    const next = rows[rows.indexOf(row) + (event.key === 'ArrowDown' ? 1 : -1)];
    if (next) { row.tabIndex = -1; next.tabIndex = 0; next.focus(); }
  } else if (event.key === 'Enter') row.click();
  else return false;
  event.preventDefault();
  return true;
}
// Preserve keyboard focus (including focus inside a row's ⋯ button) when replacing a row in place.
function replaceRow(old, fresh) {
  const hadFocus = old.contains(document.activeElement);
  fresh.tabIndex = old.tabIndex;
  old.replaceWith(fresh);
  if (hadFocus) fresh.focus({ preventScroll: true });
}
function redrawGroup(key) {
  // Pinned section changes can add or remove the section header, so redraw the full list.
  if (key === PINNED) { render(); return; }
  const entry = drawn.get(key);
  const project = key === LIST ? null : shell.projectById(key);
  if (!entry || (key !== LIST && !project)) { render(); return; }
  const focused = entry.group.contains(document.activeElement) ? focusOrigin(document.activeElement) : null;
  const fresh = key === LIST ? oneList() : projectGroup(project);
  if (!fresh) { render(); return; }
  entry.group.replaceWith(fresh);
  roving(focused);
}
// Snapshot rendered row IDs and worktree headings for a group to detect order/heading changes.
const shownIds = key => (key === PINNED ? (pinnedFolded ? [] : pinnedChats().map(chat => chat.id))
  : key === LIST ? (expanded.has(LIST) ? allChats() : allChats().slice(0, LIMIT)).map(chat => chat.id)
  : (() => { const project = shell.projectById(key); return project && (isOpen(project) || query) ? visibleChats(project).map(chat => chat.id) : []; })());
const shownHeads = key => {
  const project = group === 'worktree' && key !== LIST ? shell.projectById(key) : null;
  return project && (isOpen(project) || query) ? shownFolders(project).map(headOf) : [];
};
const same = (a, b) => a.length === b.length && a.every((item, at) => item === b[at]);
const stale = key => { const entry = drawn.get(key); return Boolean(entry) && (!same(shownIds(key), entry.ids) || !same(shownHeads(key), entry.heads)); };
// Incremental update on chat summary change: patch just the row (or folded project row), redrawing the group only if
// visibility or order changed, or the whole list while filters are active.
function onSummary(summary, previous) {
  // A side chat's summary (above, "Side chats as rows"): its pin kept in Pinned's order; unread where its turn ended while
  // its tab was out of sight; its rows drawn again where it has any.
  if (summary.sideParent) {
    if (String(summary.sideParent).startsWith('session:')) return;
    takePin(summary, previous);
    if (previous && runs(previous) && !runs(summary) && !sideShown(summary)) { unread.add(summary.id); keep('unread', unread); }
    if (summary.archived && unread.delete(summary.id)) keep('unread', unread);
    if (showWorkingSides || summary.pinned || previous?.pinned) render();
    return;
  }
  takePin(summary, previous);
  if (previous && previous.status === 'running' && summary.status !== 'running' && !onScreen(summary.id)) { unread.add(summary.id); keep('unread', unread); }
  if (summary.archived && unread.delete(summary.id)) keep('unread', unread);
  // Refresh this project's worktree cache and active tree row if the chat's working folder changed.
  const prevFolder = bare(previous?.checkout?.folder);
  const nextFolder = bare(summary?.checkout?.folder);
  if (prevFolder && nextFolder && prevFolder !== nextFolder) {
    const tEntry = trees.get(summary.project);
    if (tEntry) tEntry.fresh = false;
  }
  if (filtering()) { render(); return; }
  // Pinning/unpinning moves a chat between the Pinned section and its project group.
  if (Boolean(summary.pinned) !== Boolean(previous?.pinned)) { render(); return; }
  const project = shell.projectById(summary.project);
  const keys = summary.pinned && pinnedLayout === 'top'
    ? [PINNED, ...(showPinnedInProjects || (group !== 'list' && project && onlyPinned(project)) ? [group === 'list' ? LIST : summary.project] : [])]
    : [group === 'list' ? LIST : summary.project];
  if (!project || !drawn.has(keys[0])) { render(); return; }
  if (summary.archived || (keys.includes(PINNED) && stale(PINNED))) { render(); drawActivity(); return; }
  for (const key of keys) {
    const entry = drawn.get(key);
    if (!entry) continue;
    if (key !== LIST && key !== PINNED) {
      const pRow = entry.group.querySelector(`[data-project="${CSS.escape(project.id)}"]`);
      if (pRow) { replaceRow(pRow, projectRow(project)); if (!isOpen(project)) continue; }
    }
    if (stale(key) || (prevFolder && nextFolder && prevFolder !== nextFolder && group === 'worktree')) { redrawGroup(key); continue; }
    const row = entry.group.querySelector(`[data-chat="${CSS.escape(summary.id)}"]`);
    if (row) replaceRow(row, listRow(summary, { inPinned: key === PINNED, hideProject: key === PINNED && pinnedGrouped }));
  }
  if (group === 'worktree') {
    const activeTree = openTreeKey();
    for (const row of list.querySelectorAll('.tree-row')) row.classList.toggle('current', row.dataset.tree === activeTree);
  }
  drawActivity();
  startTicking();
}
// Explicit Mark as unread / Mark as read (⇧⌘U): tracks `markedOpen` so marking the active chat unread stays unread
// across window focus returns until the user navigates to it again.
let markedOpen = null;
function setUnread(chatId, on) {
  if (on === unread.has(chatId)) return;
  if (on) unread.add(chatId); else unread.delete(chatId);
  keep('unread', unread);
  if (on && (chatId === poly.state.chatId || (sideOf(chatId) && sideShown(sideOf(chatId))))) markedOpen = chatId;
  else if (markedOpen === chatId) markedOpen = null;
  render();
}
// The chat named, or the one on screen; false where there is none the sidebar lists.
function toggleUnread(id) {
  const chatId = typeof id === 'string' && id ? id : poly.state.chatId;
  if (!chatId || !rowChat(chatId)) return false;
  setUnread(chatId, !unread.has(chatId));
  return true;
}
let routedOnce = false;
let lastRouted = null;
function onRoute({ projectId, chatId }) {
  markedOpen = null;
  if (chatId && unread.delete(chatId)) keep('unread', unread);
  const left = lastRouted && lastRouted !== chatId ? shell.chatSummary(lastRouted) : null;
  lastRouted = chatId;
  // Expand the project list when opening a chat past its 10-item cap so the row is visible and "Show less" works.
  const routed = projectId && shell.projectById(projectId);
  if (routed && chatId && projectChats(routed).findIndex(chat => chat.id === chatId) >= LIMIT) expanded.add(projectId);
  // Opening a chat unfolds a folded project, except during initial window restore so persisted folds stay collapsed
  // across reloads (on a fresh store with no saved folds yet, unfold the initial project).
  const restoring = !routedOnce && foldsKept;
  routedOnce = true;
  // Scroll the active chat row into view without jumping if a duplicate row (e.g. in Pinned) is already visible.
  const showOpen = () => {
    const selectedRows = [...list.querySelectorAll('.chat-row.selected')];
    if (!selectedRows.length) return;
    const active = selectedRows.find(row => row.contains(document.activeElement));
    if (active) { active.scrollIntoView({ block: 'nearest' }); return; }
    const box = list.getBoundingClientRect();
    const visible = selectedRows.some(row => {
      const rect = row.getBoundingClientRect();
      return rect.top >= box.top && rect.bottom <= box.bottom;
    });
    if (!visible) selectedRows[0].scrollIntoView({ block: 'nearest' });
  };
  if (projectId && !restoring && !unfolded.has(projectId)) { unfolded.add(projectId); keep('unfolded', unfolded); render(); showOpen(); return; }
  for (const row of list.querySelectorAll('.chat-row.selected')) { row.classList.remove('selected'); row.setAttribute('aria-selected', 'false'); }
  for (const row of list.querySelectorAll('.project-row')) row.classList.toggle('current', row.dataset.project === projectId);
  // By worktree, the open chat's tree is the one selected (Orca's active worktree card).
  const tree = openTreeKey();
  for (const row of list.querySelectorAll('.tree-row')) row.classList.toggle('current', row.dataset.tree === tree);
  // Drop an empty chat that was just navigated away from, and insert the newly opened chat if not yet rendered.
  const keys = [...(drawn.has(PINNED) ? [PINNED] : []), ...(group === 'list' ? [LIST] : [...new Set([projectId, left?.project].filter(Boolean))])];
  const moved = keys.filter(key => stale(key) || (key !== LIST && key === left?.project && left.empty));
  if (moved.includes(PINNED)) { render(); renderHead(); drawActivity(); showOpen(); return; }
  for (const key of moved) redrawGroup(key);
  if (chatId) {
    const summary = shell.chatSummary(chatId) || { id: chatId, project: projectId };
    for (const row of list.querySelectorAll(`[data-chat="${CSS.escape(chatId)}"]`)) {
      if (row.classList.contains('selected')) continue;
      const inPinned = Boolean(row.closest('.pinned-group'));
      const inPinnedProject = Boolean(row.closest('.pinned-project-group'));
      const inList = Boolean(row.closest('.one-list'));
      const inWorktree = Boolean(row.closest('.worktree-group'));
      replaceRow(row, inPinned ? listRow(summary, { inPinned: true, hideProject: inPinnedProject }) : chatRow(summary, {
        project: inList,
        line: inWorktree ? false : rowWorktree,
        inPinned: false,
      }));
    }
  }
  showOpen();
  roving();
  renderHead();
  drawActivity();
}
function setOpen(projectId, open) {
  if (open) unfolded.add(projectId); else unfolded.delete(projectId);
  keep('unfolded', unfolded);
  redrawGroup(projectId);
  list.querySelector(`[data-project="${CSS.escape(projectId)}"]`)?.focus({ preventScroll: true });
}
let renderHead = () => {};

// ---- Drag-and-drop and keyboard reordering ---------------------------------------------------------------------------
// The whole row is the drag handle: projects reorder among peers (within their pin/machine group); chats reorder within
// their group in any sort (switching to Manual order on drop with an Undo toast). Dropping a chat onto another project
// moves it to that project; dropping onto another worktree switches its worktree; dragging a chat out of the sidebar
// exposes `application/x-poly-chat` for pane drops. Keyboard reordering uses Space to pick up/drop, ↑/↓ to move, Esc to cancel.
const SIDEBAR_TYPE = 'application/x-poly-sidebar';
const CHAT_TYPE = 'application/x-poly-chat';
// A side chat's row moves only among the pins, as a pinned row: under its chat it keeps its place there.
const movable = row => Boolean(row?.dataset.project || (row?.dataset.chat && (!row.dataset.parent || !row.classList.contains('side-chat-row')) && row.parentElement?.matches('.project, .worktree-group, .pinned-group, .pinned-project-group, .one-list')));
function peers(row) {
  if (row.dataset.project) {
    const pinned = Boolean(shell.projectById(row.dataset.project)?.pinned);
    return [...list.querySelectorAll('.project-row')].filter(item => Boolean(shell.projectById(item.dataset.project)?.pinned) === pinned
      && item.closest('.connection-group') === row.closest('.connection-group'));
  }
  const pinned = Boolean(rowChat(row.dataset.chat)?.pinned);
  return [...row.parentElement.querySelectorAll(':scope > .chat-row:not(.side-chat-row)')].filter(item => Boolean(rowChat(item.dataset.chat)?.pinned) === pinned);
}
const nameOf = row => (row.dataset.project ? shell.projectById(row.dataset.project)?.name : rowChat(row.dataset.chat)?.title) || 'Item';
const unitOf = row => (row.dataset.project ? row.closest('.project') : row);
function placeBefore(row, target, after) {
  const unit = unitOf(row);
  const anchor = unitOf(target);
  anchor.parentElement.insertBefore(unit, after ? anchor.nextSibling : anchor);
}
// Resolve a group's key in the user's manual order (`manual`), and enumerate all its member chats.
function orderKeyOf(container) {
  // Pinned's own, its chats in one list or, by Group by project, each in its project's group within it.
  if (container.matches('.pinned-group, .pinned-project-group')) return PINNED;
  if (container.matches('.one-list')) return LIST;
  return container.closest('.project')?.dataset.id || null;
}
function membersOf(key) {
  const projects = shell.ordered(poly.state.projects);
  if (key === LIST) return projects.flatMap(project => (project.chats || []).filter(chat => !chat.pinned));
  const project = shell.projectById(key);
  return project ? [...(project.chats || [])] : [];
}
const SORT_NAMES = { updated: 'Last updated', created: 'Created', name: 'Name', activity: 'Agent activity' };
// The switch to Manual order at a drop: each group's order as it shows now becomes its own, so nothing else moves.
function toManualOrder() {
  if (sort === 'manual') return;
  const before = sort;
  const keys = [LIST, ...poly.state.projects.map(project => project.id)];
  for (const key of keys) manual[key] = ordered(membersOf(key), key).map(chat => chat.id);
  sort = 'manual';
  poly.store.set('chat-sort', sort);
  poly.ui.toast('Sorted by Manual order: chats stay where you drop them', { action: `Back to ${SORT_NAMES[before] || 'the sort before'}`, run: () => {
    sort = before; poly.store.set('chat-sort', sort); render();
  } });
}
async function commit(row) {
  if (row.dataset.project) {
    if (projectOrder() !== 'manual') {
      poly.store.set('project-order', 'manual');
      poly.ui.toast('Projects are in your order now', { action: 'Back to Recent activity', run: () => { poly.store.set('project-order', 'recent'); render(); } });
    }
    await saveOrder([...list.querySelectorAll('.project-row')].map(item => item.dataset.project));
    return;
  }
  // The chats moved among (the group's shown), in their new order, take the places they held in the group's order; every
  // other chat keeps its place.
  const container = row.parentElement;
  const key = orderKeyOf(container);
  if (!key) return;
  // Exclude nested side-chat rows (they travel with their parent) so pinned side chats are never double-counted.
  const moved = [...container.querySelectorAll(':scope > .chat-row:not(.side-chat-row)')].map(item => item.dataset.chat);
  // A pinned chat moves among the pins, whose order is their own: the list's sort stays.
  const pinned = Boolean(rowChat(row.dataset.chat)?.pinned);
  if (pinned && !Array.isArray(manual[PINNED])) readPins();
  const pins = container.closest('.pinned-group');
  if (pinned && pins && pinnedOrder !== 'manual') {
    const before = pinnedOrder;
    // Capture every pinned row across all project subgroups so grouped drag-reorder persists cleanly.
    keepPins([...pins.querySelectorAll('.chat-row:not(.side-chat-row)')].map(item => item.dataset.chat));
    pinnedOrder = 'manual';
    poly.store.set('pinned-order', 'manual');
    shell.emit('prefs', { key: 'pinned-order' });
    poly.ui.toast('Pinned chats set to Manual order', {
      action: 'Back to Most recent',
      run: () => { pinnedOrder = before; poly.store.set('pinned-order', before); shell.emit('prefs', { key: 'pinned-order' }); render(); },
    });
    render();
    return;
  }
  if (!pinned) toManualOrder();
  const order = pinned ? [...(manual[PINNED] || [])] : ordered(membersOf(key), key).map(chat => chat.id);
  const shown = moved.filter(id => order.includes(id));
  shown.map(id => order.indexOf(id)).sort((a, b) => a - b).forEach((at, index) => { order[at] = shown[index]; });
  if (pinned) keepPins(order);
  else { manual[key] = order; poly.store.set('chat-order', manual); }
  render();
}
let picked = null;
function pickUp(row) {
  const items = peers(row);
  picked = row;
  row.classList.add('picked');
  say(`Picked up ${nameOf(row)} at position ${items.indexOf(row) + 1} of ${items.length}`);
}
function moveBy(delta) {
  const items = peers(picked);
  const at = items.indexOf(picked);
  const to = at + delta;
  if (to < 0 || to >= items.length) return;
  placeBefore(picked, items[to], delta > 0);
  picked.focus({ preventScroll: true });
  say(`Moving ${nameOf(picked)} to position ${to + 1} of ${items.length}`);
}
function drop(save) {
  const row = picked;
  picked = null;
  row.classList.remove('picked');
  if (save) { say(`${nameOf(row)} released`); commit(row).catch(shell.fail); }
  else { say('Reordering cancelled'); render(); }
}
// The drag in hand: the row, what it is, and where it would land now.
let drag = null;
// Where a drop over `event` lands: { line: { item, after } } to reorder, { into: projectRow } to move a chat to another
// project, { section } to put it in a section; null where nothing takes it.
function dropTarget(event) {
  const over = event.target.closest?.('.side-row, .worktree-group, .project, .pinned-group, .one-list');
  if (!over || !drag) return null;
  const row = drag.row;
  // Dragging a chat onto another worktree group within the same project switches its worktree directly.
  if (row.dataset.chat && group === 'worktree') {
    const treeGroup = over.closest('.worktree-group');
    const targetTreeRow = treeGroup?.querySelector(':scope > .tree-row');
    if (treeGroup && targetTreeRow && !treeGroup.contains(row)) {
      const chat = shell.chatSummary(row.dataset.chat);
      const targetProjectId = targetTreeRow.dataset.of;
      const targetRoot = targetTreeRow.dataset.root;
      if (chat && targetProjectId && targetRoot && chat.project === targetProjectId && chat.status !== 'running') {
        return { intoTree: targetTreeRow, chatId: chat.id, projectId: targetProjectId, folder: targetRoot };
      }
    }
  }
  // A chat over another project, its row or its chats, goes into it (Orca's card dropped on another group).
  if (row.dataset.chat) {
    const box = over.closest('.project[data-id]');
    if (box && !box.contains(row)) {
      const chat = shell.chatSummary(row.dataset.chat);
      const target = shell.projectById(box.dataset.id);
      const from = shell.projectById(chat?.project);
      const projectRow = box.querySelector(':scope > .project-row');
      if (projectRow && target && chat && target.id !== chat.project && !target.standalone && (target.connection || null) === (from?.connection || null)) return { into: projectRow };
      return null;
    }
  }
  const items = peers(row).filter(item => item !== row);
  const own = row.dataset.project ? items.some(item => unitOf(item).contains(event.target)) || row.closest('.project')?.contains(event.target)
    : row.parentElement.contains(event.target);
  if (own && items.length) {
    for (const item of items) {
      const box = unitOf(item).getBoundingClientRect();
      if (event.clientY < box.top + box.height / 2) return { line: { item, after: false } };
    }
    return { line: { item: items.at(-1), after: true } };
  }
  return null;
}
function showDrop(target) {
  for (const node of list.querySelectorAll('.drop-into')) node.classList.remove('drop-into');
  if (!target?.line) { drag.line?.remove(); drag.line = null; }
  if (target?.into) target.into.classList.add('drop-into');
  if (target?.intoTree) target.intoTree.classList.add('drop-into');
  if (target?.line) {
    drag.line ||= list.appendChild(el('div', { class: 'drop-line' }));
    const box = unitOf(target.line.item).getBoundingClientRect();
    const top = (target.line.after ? box.bottom : box.top) - list.getBoundingClientRect().top + list.scrollTop - 1;
    drag.line.style.setProperty('top', `${top}px`);
  }
}
function endDrag() {
  if (!drag) return;
  drag.line?.remove();
  drag.row.classList.remove('dragging');
  for (const node of list.querySelectorAll('.drop-into')) node.classList.remove('drop-into');
  drag = null;
}
async function dropOn(target) {
  const row = drag.row;
  if (target.line) { placeBefore(row, target.line.item, target.line.after); await commit(row); return; }
  if (target.intoTree) {
    const summary = await shell.moveChatFolder(target.chatId, target.folder);
    if (!summary) return;
    shell.applySummary(summary);
    shell.emit('trees-changed', { projectId: target.projectId, chatId: target.chatId });
    const label = target.intoTree.querySelector('.worktree-words')?.textContent || 'worktree';
    poly.ui.toast(`Switched to ${label}`);
    return;
  }
  const id = row.dataset.project || row.dataset.chat;
  if (target.into) await moveChatProject(id, target.into.dataset.project);
}

// ---- Folder drop onto sidebar ----------------------------------------------------------------------------------------
const hasFiles = event => Boolean(event.dataTransfer?.types?.includes('Files'));
let folderLine = null;
function folderIndex(clientY) {
  const groups = [...list.querySelectorAll('.project')];
  const at = groups.findIndex(item => clientY < item.getBoundingClientRect().top + item.getBoundingClientRect().height / 2);
  return at < 0 ? groups.length : at;
}

// ---- Chat navigation shortcuts ---------------------------------------------------------------------------------------
const shownChats = () => [...new Set([...list.querySelectorAll('.chat-row')].map(row => row.dataset.chat).filter(Boolean))];
function stepChat(delta) {
  const ids = shownChats();
  if (!ids.length) return false;
  const at = ids.indexOf(poly.state.chatId);
  poly.openChat(ids[at < 0 ? (delta > 0 ? 0 : ids.length - 1) : (at + delta + ids.length) % ids.length]);
  return true;
}
// Recently viewed chats (`poly.nav.recent()`, most recent first) for ⌥⌘1–⌥⌘6 and Previous/Next Recent Chat, excluding
// the active chat and any unlisted chats.
const recentChats = () => [...new Set((poly.nav.recent() || []).map(item => (typeof item === 'string' ? item : item?.chatId)))]
  .filter(id => id && id !== poly.state.chatId && shell.chatSummary(id));
function openRecent(number) {
  const id = recentChats()[number - 1];
  if (!id) return false;
  poly.openChat(id);
  return true;
}
// Previous goes to the chat viewed before, and again to the one before that; Next back again: the list as it stood at
// the first step is walked while the chat on screen is the one it last opened, as an editor's recently used tabs are.
let walk = null;
function stepRecent(delta) {
  const now = poly.state.chatId;
  if (!walk || walk.ids[walk.at] !== now) walk = { ids: [now, ...recentChats()], at: 0 };
  const id = walk.ids[walk.at + delta];
  if (!id) return false;
  walk.at += delta;
  poly.openChat(id);
  return true;
}
// ⌥⌘A: jump to the next chat needing attention, falling back to the next unread chat, in sidebar order.
function needsYou() {
  const seen = new Set();
  const all = [...pinnedChats(), ...(group === 'list' ? allChats() : shell.ordered(poly.state.projects).flatMap(projectChats))].filter(chat => {
    if (seen.has(chat.id)) return false;
    seen.add(chat.id);
    return true;
  });
  const at = all.findIndex(chat => chat.id === poly.state.chatId);
  const after = [...all.slice(at + 1), ...all.slice(0, at + 1)];
  const next = after.find(chat => chat.waitingFor && chat.id !== poly.state.chatId) || after.find(chat => unread.has(chat.id) && chat.id !== poly.state.chatId);
  if (!next) return false;
  poly.openChat(next.id);
  return true;
}
// New chat opens a composer in the active (or first available) project, falling back to a standalone General (~) chat
// when no project is available so the control is never dead.
function newChat() {
  const project = poly.state.project || shell.ordered(poly.state.projects).find(item => item.available !== false && !notConnected(item));
  if (!project) return poly.commands.run('chat.standalone');
  if (project.available === false || notConnected(project)) return poly.commands.run('chat.standalone');
  return poly.newChat(project.id).catch(shell.fail);
}

// ---- Sidebar view switcher, sorting, and filtering -------------------------------------------------------------------
// Anchored list header: one-click view switcher (Projects, Worktrees, List, Machines when remote hosts exist), Sort &
// View options menu (sort order, project order, Pinned options, worktree line, working side chats), Activity toggle,
// Filter menu (text search, agent, state, tags, standalone toggle), one-click tag chips, and inline filter input.
const SORTS = [['updated', 'Last updated'], ['created', 'Created'], ['name', 'Name'], ['activity', 'Agent activity'], ['manual', 'Manual order']];
const PROJECT_ORDERS = [['manual', 'Manual'], ['recent', 'Recent activity']];
// Grouping views: Projects, Worktrees, List, and Machines (shown when at least one remote connection exists).
const GROUPS = [['project', 'Projects', 'Chats under their project'], ['worktree', 'Worktrees', 'Chats under their worktree'], ['list', 'List', 'Every chat in one list'], ['connection', 'Machines', 'Projects under their machine']];
const STATES = [['needs', 'Needs you'], ['running', 'Running'], ['unread', 'Unread'], ['pinned', 'Pinned']];
function setGroup(next) {
  if (next === group) return;
  group = next;
  poly.store.set('chat-group', next);
  render();
}
function drawViewSwitch() {
  if (!viewSwitch) return;
  const groups = GROUPS.filter(([key]) => key !== 'connection' || group === 'connection' || (poly.state.connections || []).length);
  viewSwitch.replaceChildren(...groups.map(([key, words, title]) => el('button', {
    type: 'button', class: 'view-choice', role: 'radio', 'aria-checked': String(group === key), title, onclick: () => setGroup(key),
  }, words)));
}
// The sort's value in words at the list's head; its menu: Sort by, Project order (where projects are listed), the
// worktree line (where no tree row says it), sections and Customize sidebar.
function drawSort() {
  if (!sortButton) return;
  sortButton.replaceChildren(icon('sort'), el('span', { class: 'view-sort-words' }, SORTS.find(([key]) => key === sort)?.[1] || 'Last updated'), icon('chevron-down'));
}
const PINNED_LAYOUTS = [['top', 'Separate section at top'], ['folders', 'Inside projects only']];
const PINNED_ORDERS = [['manual', 'Manual order'], ['recent', 'Most recent']];
const choosePref = (key, set) => value => { set(value); poly.store.set(key, value); shell.emit('prefs', { key }); render(); };
// Pinned's options: where it stands, its order, grouped by project or not, Details, Show time, and whether its chats stay
// in their projects' lists too.
function pinnedItems() {
  const choose = choosePref;
  return [
    { heading: 'Placement' },
    ...PINNED_LAYOUTS.map(([key, label]) => ({ label, checked: pinnedLayout === key, run: () => choose('pinned-layout', next => { pinnedLayout = next; })(key) })),
    ...(pinnedLayout === 'top' ? [
      '-',
      { heading: 'Pinned order' },
      ...PINNED_ORDERS.map(([key, label]) => ({ label, checked: pinnedOrder === key, run: () => choose('pinned-order', next => { pinnedOrder = next; })(key) })),
      '-',
      { label: 'Group by project', checked: pinnedGrouped, title: 'Each project named once over its pinned chats', run: () => choose('pinned-grouped', next => { pinnedGrouped = next; })(!pinnedGrouped) },
      {
        label: 'Details', checked: pinnedDetails, title: 'A second line under each pinned chat: its worktree, tags, pull request and working sub-agents',
        run: () => choose('sidebar-details', next => { pinnedDetails = next.pinned === 'on'; })({ ...(poly.store.get('sidebar-details', null) || {}), pinned: pinnedDetails ? 'off' : 'on' }),
      },
      { label: 'Show time', checked: pinnedTime, title: "Each pinned chat's age at its row's end", run: () => choose('pinned-time', next => { pinnedTime = next; })(!pinnedTime) },
      {
        label: 'Show pinned in regular list',
        checked: showPinnedInProjects,
        run: () => {
          showPinnedInProjects = !showPinnedInProjects;
          poly.store.set('show-pinned-in-projects', showPinnedInProjects);
          shell.emit('prefs', { key: 'show-pinned-in-projects' });
          render();
        },
      },
    ] : []),
  ];
}
function sortMenu(anchor) {
  const choose = choosePref;
  const section = (heading, value, entries, set) => [{ heading }, ...entries.map(([key, label]) => ({ label, checked: value === key, run: () => set(key) })), '-'];
  const worktreeDetail = ROW_WORKTREE_MODES.find(([key]) => key === rowWorktree)?.[1] || 'Off';
  // Its order, and its grouping where on ("Manual · by project").
  const pinnedDetail = pinnedLayout === 'folders'
    ? 'In folders'
    : [pinnedOrder === 'recent' ? 'Most recent' : 'Manual', pinnedGrouped ? 'by project' : ''].filter(Boolean).join(' · ');
  // Kept here too: with Pinned inside the projects, or nothing pinned, there is no Pinned header to hold them.
  const flag = (label, on, key, set) => ({ label, checked: on, run: () => { set(!on); poly.store.set(key, !on); shell.emit('prefs', { key }); render(); } });
  const displayItems = [
    { label: 'Pinned', detail: pinnedDetail, items: pinnedItems() },
    flag('Working side chats', showWorkingSides, 'sidebar-working-sides', value => { showWorkingSides = value; }),
    ...(group === 'worktree' ? [flag('Worktrees with no chats', showEmptyTrees, 'worktrees-empty', value => { showEmptyTrees = value; })] : []),
    ...(group === 'worktree' ? [] : [{
      label: 'Worktree line',
      detail: worktreeDetail,
      items: ROW_WORKTREE_MODES.map(([mode, label]) => ({
        label,
        checked: rowWorktree === mode,
        run: () => {
          rowWorktree = mode;
          poly.store.set('row-worktree', mode);
          shell.emit('prefs', { key: 'row-worktree' });
          render();
        },
      })),
    }]),
  ];
  poly.ui.menu(anchor, [
    ...section('Sort by', sort, SORTS, choose('chat-sort', next => { sort = next; })),
    ...(group === 'list' ? [] : section('Project order', projectOrder(), PROJECT_ORDERS, choose('project-order', () => {}))),
    ...displayItems,
  ]);
}
// Count how many listed chats carry each tag so tag chips & menus communicate what tags do at a glance.
function tagCounts() {
  const counts = new Map();
  for (const project of poly.state.projects) {
    for (const chat of project.chats || []) {
      if (!listed(chat)) continue;
      for (const id of chat.tags || []) counts.set(id, (counts.get(id) || 0) + 1);
    }
  }
  return counts;
}
// Filter (Orca's `SidebarFilter`): the field for words, the agent, the state, tags (always discoverable), chats with
// no tag, standalone chats only, and Clear filters while any is on.
function filtersMenu(anchor) {
  const toggle = (set, value) => () => { if (set.has(value)) set.delete(value); else set.add(value); render(); };
  const agents = (poly.state.agents || []).filter(agent => agent.installed);
  const tags = poly.state.settings?.tags || [];
  const counts = tagCounts();
  const words = (entries, set) => (set.size ? entries.filter(([key]) => set.has(key)).map(([, label]) => label).join(', ') : 'Any');
  const tagWords = () => {
    const picked = tags.filter(tag => filters.tags.has(tag.id)).map(tag => tag.name);
    if (filters.tags.has(NO_TAG)) picked.push('No tag');
    return picked.length ? picked.join(', ') : 'Any';
  };
  poly.ui.menu(anchor, [
    { label: 'Filter by name…', run: () => openFilter() },
    '-',
    { label: 'Agent', detail: words(agents.map(agent => [agent.id, agent.name]), filters.agents), items: agents.map(agent => ({ label: agent.name, mark: agentMark(agent.id), checked: filters.agents.has(agent.id), run: toggle(filters.agents, agent.id) })) },
    { label: 'State', detail: words(STATES, filters.states), items: STATES.map(([value, label]) => ({ label, checked: filters.states.has(value), run: toggle(filters.states, value) })) },
    ...(tags.length ? [{
      label: 'Tag',
      detail: tagWords(),
      items: [
        ...tags.map(tag => ({
          label: tag.name,
          mark: tagDot(tag),
          detail: counts.get(tag.id) ? String(counts.get(tag.id)) : '',
          checked: filters.tags.has(tag.id),
          run: toggle(filters.tags, tag.id),
        })),
        '-',
        { label: 'No tag', checked: filters.tags.has(NO_TAG), run: toggle(filters.tags, NO_TAG) },
      ],
    }] : [{ label: 'Chats with no tag', checked: filters.tags.has(NO_TAG), run: toggle(filters.tags, NO_TAG) }]),
    { label: 'Chats from projects', checked: includeProjects, run: () => { includeProjects = !includeProjects; render(); } },
    '-',
    // Single Manage tags… entry (explain purpose via tooltip when no tags exist yet).
    { label: 'Manage tags…', title: tags.length ? null : 'Create labels', run: () => editTags() },
    ...(optionFilters() ? ['-', { label: 'Clear filters', run: clearFilters }] : []),
  ]);
}
function clearFilters() {
  includeProjects = true;
  filters.tags.clear();
  filters.agents.clear();
  filters.states.clear();
  render();
}
// Tags filter bar: "Tags" label, colored chips with live chat counts, right-click to edit, Clear pill when active,
// and an inline `+` button to manage tags.
function drawTags() {
  if (!tagBar) return;
  const tags = poly.state.settings?.tags || [];
  const hasActive = filters.tags.size > 0;
  const activity = isActivityOn();
  const attention = isAttentionOn();
  tagBar.hidden = !tags.length && !hasActive && !activity && !attention;
  if (tagBar.hidden) return;
  const activityChip = activity ? el('button', {
    type: 'button', class: 'tag-chip tag-chip-clear', 'aria-pressed': 'true', title: 'Show every chat',
    onclick: () => showActivity(),
  }, icon('activity'), el('span', null, 'Active only'), icon('close')) : attention ? el('button', {
    type: 'button', class: 'tag-chip tag-chip-clear', 'aria-pressed': 'true', title: 'Show every chat',
    onclick: () => { filters.states.clear(); render(); },
  }, icon('activity'), el('span', null, 'Needs you or working'), icon('close')) : null;
  const counts = tagCounts();
  const chips = tags.map(tag => {
    const active = filters.tags.has(tag.id);
    const count = counts.get(tag.id) || 0;
    return el('button', {
      type: 'button', class: 'tag-chip', 'aria-pressed': String(active),
      title: `${active ? `Filtering by ${tag.name}` : `Click to filter by ${tag.name}`} · Right-click to edit`,
      onclick: () => { if (!filters.tags.delete(tag.id)) filters.tags.add(tag.id); render(); },
      oncontextmenu: event => { event.preventDefault(); editTags(); },
    }, tagDot(tag), el('span', { class: 'tag-chip-name' }, tag.name), count ? el('span', { class: 'tag-chip-count' }, String(count)) : null);
  });
  const clearChip = hasActive ? el('button', {
    type: 'button', class: 'tag-chip tag-chip-clear', title: 'Clear tag filter',
    onclick: () => { filters.tags.clear(); render(); },
  }, icon('close'), el('span', null, 'Clear')) : null;
  // Compact `+` icon button aligned at the end of the tag chips row.
  const addChip = el('button', {
    type: 'button', class: 'icon-btn tag-chip-add', title: 'Edit tags', 'aria-label': 'Edit tags',
    onclick: () => editTags(),
  }, icon('plus'));
  tagBar.replaceChildren(...[
    activityChip,
    tags.length ? el('span', { class: 'tag-bar-label', title: 'Click a tag to filter chats · Right-click to edit' }, 'Tags') : null,
    ...chips,
    clearChip,
    tags.length ? addChip : null,
  ].filter(Boolean));
}
// The field's row under the head, shown by Filter by name… (or a letter typed on a row, as a Finder list takes one), and
// while it holds words; Esc empties the field, then hides the row.
let filterRow = null;
let filterField = null;
let filterButton = null;
let activityButton = null;
let searchFilterButton = null;
let filterOpen = false;
function drawActivity() {
  if (!activityButton) return;
  const on = isActivityOn();
  const { count, tone } = activityCount();
  activityButton.classList.toggle('filled', on);
  activityButton.setAttribute('aria-pressed', String(on));
  activityButton.dataset.attention = tone;
  // The count of the chats it would show, at the button's corner as Filter's count stands at its own; the words in its
  // tooltip and for a screen reader.
  activityButton.replaceChildren(icon('activity'), ...(count ? [el('span', { class: 'activity-count', dataset: { tone } }, String(count))] : []));
  const key = keyOf('view.activity');
  const words = on ? 'Show every chat' : count ? `Show only the ${count} ${count === 1 ? 'chat that needs you, works or is unread' : 'chats that need you, work or are unread'}` : 'Show only chats that need you, work or are unread';
  activityButton.title = `${words}${key ? ` ${key}` : ''}`;
  activityButton.setAttribute('aria-label', words);
  // While it is on, the tag bar's line says so in a chip that takes it off, as a tag's filter shows its own Clear.
  drawTags();
}
function drawFilter() {
  if (!filterRow) return;
  const searchOn = filterOpen || Boolean(query);
  filterRow.hidden = !searchOn;
  if (searchFilterButton) {
    searchFilterButton.classList.toggle('filled', searchOn);
    searchFilterButton.setAttribute('aria-pressed', String(searchOn));
  }
  const on = filterBadgeCount();
  filterButton.classList.toggle('filled', on > 0);
  filterButton.replaceChildren(icon('filter'), ...(on ? [el('span', { class: 'filter-count' }, String(on))] : []));
  const words = on ? `Filter chats (${on} on)` : 'Filter chats';
  filterButton.title = words;
  filterButton.setAttribute('aria-label', words);
  drawActivity();
  drawViewSwitch();
  drawSort();
  drawTags();
}
function openFilter(text = null) {
  filterOpen = true;
  drawFilter();
  if (text !== null) { filterField.value = text; setQuery(text); }
  filterField.focus();
}
function closeFilter() {
  filterOpen = false;
  filterField.value = '';
  setQuery('');
  drawFilter();
  (searchFilterButton || filterButton).focus({ preventScroll: true });
}
function setQuery(text) {
  const next = text.trim();
  if (next === query) return;
  query = next;
  render();
}

// ---- Add project menu ------------------------------------------------------------------------------------------------
// Unified + menu: Add local project, connected remote folders, and Import projects (keeps the list toolbar uncluttered).
const connectedMachines = () => (poly.state.connections || []).filter(connection => connection.state === 'connected');
function addProjectMenu(anchor) {
  const machines = connectedMachines();
  return poly.ui.menu(anchor, [
    { label: 'Add local project…', key: keyOf('project.add'), run: () => poly.commands.run('project.add') },
    ...machines.map(connection => ({ mark: connectionMark(connection.id), label: `Add folder on ${connection.name}…`, run: () => addRemoteFolder(connection.id) })),
    '-',
    { label: 'Import projects…', run: () => importProjects() },
  ]);
}
function addProjectFrom(anchor) {
  if (!connectedMachines().length) return poly.commands.run('project.add');
  return addProjectMenu(anchor);
}

// ---- Lower section divider -------------------------------------------------------------------------------------------
// Horizontal sash separating the chat list from the lower "This chat" card: grows up to 40% of sidebar height by
// default or to the dragged max-height while keeping at least 120 px for the list above.
const LOWER_MIN = 60;
function lowerDivider(part, body) {
  const handle = el('div', { class: 'divider divider-y lower-divider', role: 'separator', tabIndex: 0, 'aria-orientation': 'horizontal', 'aria-label': 'Resize the lower part' });
  handle.style.setProperty('top', '-4px');
  const saved = () => poly.store.get('lower', null) || {};
  const keepHeight = height => poly.store.set('lower', { ...saved(), height });
  const apply = height => { if (height === null) part.style.removeProperty('max-height'); else part.style.setProperty('max-height', `${height}px`); };
  const fit = value => {
    // The list's 120 px and its heading are the body's least height (`sidebar.css`).
    const high = Math.max(LOWER_MIN, part.offsetHeight + body.offsetHeight - parseFloat(getComputedStyle(body).minHeight));
    const height = Math.round(Math.min(high, Math.max(LOWER_MIN, value)));
    apply(height);
    return height;
  };
  apply(typeof saved().height === 'number' ? saved().height : null);
  let dragging = null;
  handle.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    event.preventDefault();
    dragging = { pointer: event.pointerId, from: event.clientY, size: part.offsetHeight, height: null, before: saved().height ?? null, cover: el('div', { class: 'resize-cover y' }) };
    document.body.append(dragging.cover);
    handle.classList.add('dragging');
    handle.setPointerCapture(event.pointerId);
  });
  handle.addEventListener('pointermove', event => {
    if (!dragging || event.pointerId !== dragging.pointer) return;
    dragging.height = fit(dragging.size - (event.clientY - dragging.from));
  });
  const stop = save => {
    if (!dragging) return;
    const { cover, height, before } = dragging;
    cover.remove();
    dragging = null;
    handle.classList.remove('dragging');
    if (!save) apply(before);
    else if (height !== null) keepHeight(height);
  };
  handle.addEventListener('pointerup', () => stop(true));
  handle.addEventListener('pointercancel', () => stop(false));
  // Esc cancels the drag and restores the prior height without bubbling.
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !dragging) return;
    event.preventDefault();
    if (handle.hasPointerCapture(dragging.pointer)) handle.releasePointerCapture(dragging.pointer);
    stop(false);
  }, true);
  handle.addEventListener('dblclick', () => { apply(null); keepHeight(null); });
  handle.addEventListener('keydown', event => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const step = (event.shiftKey ? 48 : 16) * (event.key === 'ArrowUp' ? 1 : -1);
    keepHeight(fit(part.offsetHeight + step));
  });
  return handle;
}

// ---- Shortcut labels in tooltips and rows ----------------------------------------------------------------------------
// Each is the key in force, read when it is drawn, after the page has loaded and on `keys`.
const keyed = new Map();
function keyedTitle(node) {
  const { label, id } = keyed.get(node);
  const key = keyOf(id);
  return key ? `${label} ${key}` : label;
}
let keysReady = false;
function drawKeys() {
  keysReady = true;
  for (const [node, { id, kbd }] of keyed) {
    node.title = keyedTitle(node);
    if (kbd) kbd.textContent = keyOf(id);
  }
  renderHead();
}
function sideButton(iconName, label, id, run) {
  const kbd = id ? el('kbd', { class: 'side-key' }) : null;
  const node = el('button', { type: 'button', class: 'side-row', title: label, onclick: run }, icon(iconName), el('span', { class: 'side-label' }, label), kbd);
  if (id) keyed.set(node, { label, id, kbd });
  return node;
}
function keyedButton(iconName, label, id, run, extra = {}) {
  const node = el('button', { type: 'button', class: 'icon-btn', title: label, 'aria-label': label, onclick: run, ...extra }, icon(iconName));
  keyed.set(node, { label, id, kbd: null });
  return node;
}

export function mount() {
  const side = document.getElementById('sidebar');
  const { commands } = poly;
  speaker = el('div', { class: 'sr-only', 'aria-live': 'assertive' });
  const back = keyedButton('arrow-left', 'Go back', 'nav.back', () => commands.run('nav.back'), { disabled: true });
  const forward = keyedButton('arrow-right', 'Go forward', 'nav.forward', () => commands.run('nav.forward'), { disabled: true });
  // Fallback Settings button shown in sidebar-top only when the bottom status bar is hidden.
  const settingsFallback = keyedButton('settings', 'Settings', 'settings.open', () => commands.run('settings.open'), { class: 'icon-btn sidebar-settings-fallback' });
  poly.on('nav', where => { back.disabled = !where?.back; forward.disabled = !where?.forward; });
  const top = el('div', { class: 'sidebar-top', 'data-drag': '' }, keyedButton('sidebar', 'Toggle sidebar', 'view.sidebar', () => commands.run('view.sidebar')),
    el('div', { class: 'sidebar-history' }, back, forward, settingsFallback));
  // Single "New chat" entry: starts in the active project (with "General" selectable at the top of the composer's
  // project picker), or falls back to a standalone General chat when no project is open. ⌥⌘O remains available for
  // starting a standalone chat directly.
  const newChatRow = sideButton('compose', 'New chat', 'chat.new', () => commands.run('chat.new'));
  historyRow = el('button', { type: 'button', class: 'side-row history-row', 'aria-pressed': 'false', onclick: () => (historyShown ? history.leave({ focus: true }) : poly.history.open()) },
    icon('history'), el('span', { class: 'side-label' }, 'History'));
  const head = el('div', { class: 'side-head' },
    newChatRow,
    sideButton('search', 'Search', 'palette.open', () => commands.run('palette.open')),
    historyRow);
  // Anchored list header above `list`: view switcher, Sort & View, Activity, Quick-filter, Filter, Import/Add buttons,
  // tag filter bar, and inline filter input.
  viewSwitch = el('div', { class: 'view-switch', role: 'radiogroup', 'aria-label': 'Group chats' });
  sortButton = el('button', { type: 'button', class: 'view-sort', title: 'Sort & View options', 'aria-haspopup': 'menu', onclick: event => sortMenu(event.currentTarget) });
  activityButton = el('button', { type: 'button', class: 'icon-btn activity-button', 'aria-pressed': 'false', onclick: () => showActivity() }, icon('activity'));
  searchFilterButton = el('button', { type: 'button', class: 'icon-btn search-filter-button', title: 'Filter by name', 'aria-label': 'Filter by name', 'aria-pressed': 'false',
    onclick: () => (filterRow.hidden ? openFilter() : closeFilter()) }, icon('search'));
  filterButton = el('button', { type: 'button', class: 'icon-btn filter-button', title: 'Filter chats', 'aria-label': 'Filter chats', 'aria-haspopup': 'menu',
    onclick: event => filtersMenu(event.currentTarget) }, icon('filter'));
  addButton = keyedButton('plus', 'Add project', 'project.add', event => addProjectFrom(event.currentTarget), {
    oncontextmenu: event => { event.preventDefault(); addProjectMenu(event.currentTarget); },
  });
  // Direct one-click Import projects… button beside Add project (also accessible in the + menu when remotes are connected).
  const importButton = el('button', { type: 'button', class: 'icon-btn', title: 'Import projects…', 'aria-label': 'Import projects…', onclick: () => importProjects() }, icon('import'));
  heading = el('div', { class: 'projects-heading' }, sortButton,
    el('div', { class: 'heading-tools' }, activityButton, searchFilterButton, filterButton, importButton, addButton));
  tagBar = el('div', { class: 'tag-bar', role: 'group', 'aria-label': 'Tags', hidden: true });
  filterField = el('input', { class: 'input filter-field', type: 'search', placeholder: 'Filter chats', 'aria-label': 'Filter chats', autocomplete: 'off',
    oninput: () => setQuery(filterField.value),
    onkeydown: event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); if (filterField.value) { filterField.value = ''; setQuery(''); } else closeFilter(); }
      else if (event.key === 'ArrowDown') { event.preventDefault(); const first = list.querySelector('[data-nav]'); if (first) { roving(); first.focus(); } }
      else if (event.key === 'Enter') { event.preventDefault(); list.querySelector('.chat-row')?.click(); }
    } });
  filterField.spellcheck = false;
  filterRow = el('div', { class: 'filter-row', hidden: true }, filterField,
    el('button', { type: 'button', class: 'icon-btn', title: 'Close filter', 'aria-label': 'Close filter', onclick: () => closeFilter() }, icon('close')));
  listHead = el('div', { class: 'list-head' }, viewSwitch, heading, tagBar, filterRow);
  list = el('div', { class: 'project-list', role: 'tree', 'aria-label': 'Chats', 'aria-multiselectable': 'true' });
  const historyHost = el('div', { class: 'history', hidden: true });
  const body = el('div', { class: 'side-body' }, listHead, list, historyHost);
  const lowerHost = el('div', { class: 'lower-scroll' });
  const lowerPart = el('div', { class: 'lower-part' }, lowerHost);
  lowerPart.prepend(lowerDivider(lowerPart, body));
  side.append(top, head, body, lowerPart, speaker);
  // New chat falls back to a standalone General chat when no project is open, missing, or disconnected; tooltip explains why.
  renderHead = () => {
    const project = poly.state.project;
    const missing = project?.available === false;
    const away = notConnected(project);
    newChatRow.disabled = false;
    newChatRow.title = !project
      ? 'New chat, no project'
      : away ? `New chat, no project: ${machineName(project.connection)} is not connected`
        : missing ? 'New chat, no project: the project folder is missing'
          : keysReady ? keyedTitle(newChatRow) : 'New chat';
  };

  // History takes the full height of the sidebar below the top buttons, temporarily hiding the list and lower card.
  const giveWay = shown => {
    historyShown = shown;
    for (const node of [listHead, list, lowerPart]) node.classList.toggle('history-away', shown);
    historyHost.hidden = !shown;
    historyRow.classList.toggle('selected', shown);
    historyRow.setAttribute('aria-pressed', String(shown));
    lower?.hide(shown);
    drawFilter();
  };
  history = mountHistory(historyHost, {
    mark: chatMark,
    state: stateNode,
    show() { giveWay(true); },
    hide({ focus = false } = {}) {
      giveWay(false);
      render();
      if (focus) historyRow.focus({ preventScroll: true });
    },
  });
  commands.register('view.history-leave', { run: () => { if (historyShown) history.leave(); return true; } });
  lower = mountLower(lowerHost, { showWorktree: () => rowWorktree !== 'off' });
  poly.on('summary', onSummary);
  poly.on('route', onRoute);
  // A chat on screen (`poly.onScreen`: its tab in front of a shown pane) is read as the window comes back, every one of
  // them, and as its tab comes back to the front (core.js `on-screen`), but for one marked unread while open (`markedOpen`).
  const readShown = ids => {
    if (document.visibilityState !== 'visible') return;
    const read = ids.filter(id => id !== markedOpen && unread.delete(id));
    if (!read.length) return;
    keep('unread', unread);
    render();
  };
  document.addEventListener('visibilitychange', () => readShown([...unread].filter(id => poly.onScreen(id) || (sideOf(id) && sideShown(sideOf(id))))));
  poly.on('on-screen', id => readShown([id]));
  // A side chat is read as its tab comes to the front of a shown pane, as a chat is (`on-screen`).
  const readSides = () => readShown([...unread].filter(id => { const side = sideOf(id); return Boolean(side && sideShown(side)); }));
  poly.on('tabs', readSides);
  poly.on('layout', readSides);

  // Clicks: a chat opens (its row's own, `chatRow`); a project folds or unfolds, and a click on its name while folded
  // also opens its newest chat.
  list.addEventListener('click', event => {
    if (event.target.closest('button:not(.show-more), input')) return;
    const row = event.target.closest('.side-row');
    if (!row) return;
    if ('pinnedHead' in row.dataset) togglePinnedFold();
    else if (row.dataset.tree) selectTree(row);
    else if (row.dataset.machine) toggleMachine(row.dataset.machine);
    else if (row.dataset.more) {
      if (expanded.has(row.dataset.more)) expanded.delete(row.dataset.more); else expanded.add(row.dataset.more);
      // A heading's Show more (By worktree) is keyed by its project, then its tree; the group drawn again is the project's.
      const key = row.dataset.more;
      redrawGroup(key.startsWith('\u0000') ? key : key.split('\u0000')[0]);
    } else if (row.dataset.project) {
      const project = shell.projectById(row.dataset.project);
      if (!project) return;
      const wasOpen = isOpen(project);
      setOpen(project.id, !wasOpen);
      if (!wasOpen && event.target.closest('.project-label')) poly.openProject(project.id);
    }
  });
  list.addEventListener('contextmenu', event => {
    const row = event.target.closest('.side-row');
    if (row && 'pinnedHead' in row.dataset) { event.preventDefault(); poly.ui.menu(event, pinnedItems()); return; }
    // Project heading inside grouped Pinned opens the standard project menu.
    const label = !row && event.target.closest('.pinned-project-label[data-project-label]');
    if (label) { event.preventDefault(); projectMenu(event, label.dataset.projectLabel); return; }
    const tree = row?.dataset.tree ? treeAt(row) : null;
    if (tree) { event.preventDefault(); treeMenu(event, tree.project, tree.folder); return; }
    if (!row?.dataset.project) return;
    event.preventDefault();
    projectMenu(event, row.dataset.project);
  });
  list.addEventListener('keydown', event => {
    const row = event.target;
    if (!row.matches?.('[data-nav]') || modifiedArrow(event)) return;
    if (picked) {
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') moveBy(event.key === 'ArrowDown' ? 1 : -1);
      else if (event.key === ' ') drop(true);
      else if (event.key === 'Escape') drop(false);
      else return;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (treeKeys(event)) return;
    // Pinned's header folds as a machine's row does (→, ←), and on Return or Space, as the button it was.
    if ('pinnedHead' in row.dataset && (event.key === 'Enter' || event.key === ' ' || (event.key === 'ArrowRight' && pinnedFolded) || (event.key === 'ArrowLeft' && !pinnedFolded))) {
      event.preventDefault();
      togglePinnedFold();
      return;
    }
    const project = row.dataset.project && shell.projectById(row.dataset.project);
    const machineFolded = row.dataset.machine ? foldedMachines.has(row.dataset.machine) : null;
    if (machineFolded !== null && (event.key === 'ArrowRight' ? machineFolded : event.key === 'ArrowLeft' && !machineFolded)) toggleMachine(row.dataset.machine);
    else if (event.key === 'ArrowRight' && project && sortedChats(project).length && !isOpen(project)) setOpen(project.id, true);
    else if (event.key === 'ArrowLeft' && project && isOpen(project)) setOpen(project.id, false);
    else if (event.key === 'ArrowLeft' && row.dataset.chat) row.closest('.project')?.querySelector('.project-row')?.focus();
    else if (event.key === ' ' && movable(row)) pickUp(row);
    // Typing a printable character on a focused tree row opens the inline filter with that character.
    else if (event.key.length === 1 && /\S/.test(event.key) && !event.metaKey && !event.ctrlKey && !event.altKey) openFilter(event.key);
    else return;
    event.preventDefault();
  });
  // Row drag-and-drop (the whole row acts as the drag handle; `dropTarget` resolves drop destinations).
  list.addEventListener('dragstart', event => {
    const row = event.target.closest?.('.chat-row, .project-row');
    if (!row || picked) return;
    drag = { row, line: null };
    const kind = row.dataset.project ? 'projects' : 'chats';
    const id = row.dataset.project || row.dataset.chat;
    event.dataTransfer.setData(SIDEBAR_TYPE, JSON.stringify({ kind, id }));
    if (row.dataset.chat) {
      event.dataTransfer.setData(CHAT_TYPE, id);
      event.dataTransfer.setData('text/plain', row.title || id);
    }
    event.dataTransfer.effectAllowed = 'copyMove';
    // The drag image is the row as it stands; the row then dims in its place.
    requestAnimationFrame(() => row.classList.add('dragging'));
  });
  // Handle both `dragenter` and `dragover`: WebKit checks `dragenter` when entering a child element to decide drop validity.
  for (const type of ['dragenter', 'dragover']) list.addEventListener(type, event => {
    if (!drag || !event.dataTransfer.types.includes(SIDEBAR_TYPE)) return;
    const target = dropTarget(event);
    showDrop(target);
    if (!target) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
  });
  list.addEventListener('dragleave', event => { if (drag && !list.contains(event.relatedTarget)) showDrop(null); });
  list.addEventListener('drop', event => {
    if (!drag || !event.dataTransfer.types.includes(SIDEBAR_TYPE)) return;
    const target = dropTarget(event);
    event.preventDefault();
    event.stopPropagation();
    const dragged = drag;
    if (target) dropOn(target).catch(shell.fail).finally(() => { if (drag === dragged) endDrag(); });
    else endDrag();
  });
  list.addEventListener('dragend', () => endDrag());

  for (const type of ['dragenter', 'dragover']) side.addEventListener(type, event => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    side.classList.add('dropping');
    folderLine ||= list.appendChild(el('div', { class: 'drop-line' }));
    const groups = [...list.querySelectorAll('.project')];
    const at = folderIndex(event.clientY);
    const edge = groups[at] ? groups[at].getBoundingClientRect().top : (groups.at(-1)?.getBoundingClientRect().bottom ?? list.getBoundingClientRect().top);
    folderLine.style.setProperty('top', `${edge - list.getBoundingClientRect().top + list.scrollTop - 1}px`);
  });
  const clearDrop = () => { side.classList.remove('dropping'); folderLine?.remove(); folderLine = null; };
  side.addEventListener('dragleave', event => { if (!side.contains(event.relatedTarget)) clearDrop(); });
  side.addEventListener('drop', async event => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    const at = folderIndex(event.clientY);
    clearDrop();
    const paths = await poly.app.droppedPaths().catch(error => { shell.fail(error); return []; });
    if (paths.length) await addFolders(paths, { at });
  });

  // Mark cached working trees stale on `index` so Worktrees view refreshes them lazily on next draw.
  if (poly.state.projects.length) readPins();
  poly.on('index', () => { for (const entry of trees.values()) entry.fresh = false; readPins(); render(); });
  // Immediately refresh worktrees and active tree highlight when any chat switches worktrees.
  poly.on('trees-changed', event => {
    if (event?.projectId) {
      const entry = trees.get(event.projectId);
      if (entry) entry.fresh = false;
      if (group === 'worktree') {
        redrawGroup(event.projectId);
        const activeTree = openTreeKey();
        for (const row of list.querySelectorAll('.tree-row')) row.classList.toggle('current', row.dataset.tree === activeTree);
      }
    } else {
      for (const entry of trees.values()) entry.fresh = false;
      if (group === 'worktree') render();
    }
  });
  // Another window's order (the browser's) is taken as it is kept, so that this one does not write over it.
  window.addEventListener('storage', event => {
    if (event.key !== 'poly:chat-order') return;
    for (const key of Object.keys(manual)) delete manual[key];
    Object.assign(manual, poly.store.get('chat-order', {}) || {});
    render();
  });
  readUnreadable();
  const linked = new Set();
  poly.on('connection', event => {
    const status = event?.status;
    if (!status?.id) return;
    if (status.state !== 'connected') { linked.delete(status.id); return; }
    if (linked.has(status.id)) return;
    linked.add(status.id);
    readUnreadable();
  });
  // A tag renamed or recoloured, a machine's state, or sidebar display prefs show immediately on the rows they name.
  poly.on('settings', render);
  poly.on('prefs', event => {
    if (event?.key === 'show-pinned-in-projects') {
      const next = poly.store.get('show-pinned-in-projects', false) === true;
      if (next !== showPinnedInProjects) { showPinnedInProjects = next; render(); }
    } else if (event?.key === 'pinned-layout') {
      const next = readPinnedLayout();
      if (next !== pinnedLayout) { pinnedLayout = next; render(); }
    } else if (event?.key === 'pinned-order') {
      const next = readPinnedOrder();
      if (next !== pinnedOrder) { pinnedOrder = next; render(); }
    } else if (event?.key === 'pinned-time') {
      const next = readPinnedTime();
      if (next !== pinnedTime) { pinnedTime = next; render(); }
    } else if (event?.key === 'pinned-grouped' || event?.key === 'sidebar-details') {
      const grouped = readPinnedGrouped();
      const details = (poly.store.get('sidebar-details', null) || {}).pinned === 'on';
      if (grouped !== pinnedGrouped || details !== pinnedDetails) { pinnedGrouped = grouped; pinnedDetails = details; render(); }
    } else if (event?.key === 'sidebar-working-sides' || event?.key === 'worktrees-empty') {
      const sides = poly.store.get('sidebar-working-sides', false) === true;
      const empty = poly.store.get('worktrees-empty', true) !== false;
      if (sides !== showWorkingSides || empty !== showEmptyTrees) { showWorkingSides = sides; showEmptyTrees = empty; render(); }
    } else if (event?.key === 'row-worktree') {
      const next = readRowWorktree();
      if (next !== rowWorktree) { rowWorktree = next; render(); lower?.redraw(); }
    }
  });
  poly.on('connection', render);
  poly.on('connection', refreshConnectionColors);
  // Refresh displayed shortcut labels once the initial index loads and whenever shortcuts change.
  const firstIndex = poly.on('index', () => { firstIndex(); drawKeys(); });
  poly.on('keys', drawKeys);

  commands.register('chat.new', { title: 'New Chat', key: '⌘N, ⇧⌘O', run: () => newChat() });
  commands.register('chat.open', { run: id => (typeof id === 'string' && id ? shell.ready.then(() => poly.openChat(id)) : false) });
  // The Codex app's `previousThread` and `nextThread`: one command each, with both its keys (its command registry,
  // "Command+Alt+[, Command+Alt+Left").
  commands.register('chat.prev', { title: 'Previous Chat', key: '⌥⌘[, ⌥⌘←', run: () => stepChat(-1) });
  commands.register('chat.next', { title: 'Next Chat', key: '⌥⌘], ⌥⌘→', run: () => stepChat(1) });
  commands.register('chat.needs-you', { title: 'Next Chat Needing Attention', key: '⌥⌘A', run: needsYou });
  // Toggle unread on the active chat (or the chat ID passed from a chat context menu).
  commands.register('chat.unread', { title: 'Mark Chat as Unread', key: '⇧⌘U', run: toggleUnread });
  commands.register('unreads.clear', { title: 'Clear All Unreads', key: '⇧Esc', run: clearAllUnreads });
  commands.register('chat.delete', { title: 'Delete Chat…', key: '⇧⌘⌫', run: () => (poly.state.chatId ? deleteChat(poly.state.chatId).catch(shell.fail) : false) });
  // ⇧⌘C, the working folder, is one command, `workbench.js`'s Copy Working Folder (the Codex app's one
  // `copyWorkingDirectory`).
  for (const [kind, title, key] of [['conversation', 'Copy Conversation Path', '⌥⇧⌘C'], ['link', 'Copy Deep Link', '⌥⌘L']]) {
    commands.register(`chat.copy-${kind}`, { title, key, run: () => poly.state.chatId ? copyChatLocation(poly.state.chatId, kind) : false });
  }
  for (let number = 1; number <= 6; number += 1) {
    commands.register(`chat.recent-${number}`, { title: `Open Recent Chat ${number}`, key: `⌥⌘${number}`, run: () => openRecent(number) });
  }
  commands.register('chat.recent-prev', { title: 'Previous Recent Chat', run: () => stepRecent(1) });
  commands.register('chat.recent-next', { title: 'Next Recent Chat', run: () => stepRecent(-1) });
  // ⌥⌘U / View › Activity: toggle filtering to chats needing attention, running, or unread.
  commands.register('view.activity', { title: 'Activity', key: '⌥⌘U', run: showActivity });
  // View › History and command palette entry for History.
  commands.register('view.history', { title: 'History', run: () => { poly.history.open(); return true; } });
  // Project menu action to mark all chats in a project as read.
  commands.register('project.mark-read', { run: id => { if (typeof id !== 'string' || !shell.projectById(id)) return false; markProjectRead(id); return true; } });
  commands.register('sidebar.filter', { title: 'Filter Chats', run: () => { if (!poly.state.sidebarShown) commands.run('view.sidebar'); if (historyShown) history.leave(); openFilter(); return true; } });
  // ⌘1–⌘9: jump to the 1st–9th visible chat in the sidebar (or tab, per `number-target` preference).
  for (let number = 1; number <= 9; number += 1) {
    bind(`⌘${number}`, () => {
      if (poly.store.get('number-target', 'chats') === 'tabs') {
        const tab = poly.tabs.list()[number - 1];
        return tab ? poly.tabs.front(tab.id) : false;
      }
      const id = shownChats()[number - 1];
      if (!id) return false;
      poly.openChat(id);
      return true;
    });
  }
  // Refresh relative chat ages on window focus rather than running a periodic timer.
  window.addEventListener('focus', () => { for (const row of list.querySelectorAll('.chat-row')) { const chat = shell.chatSummary(row.dataset.chat); const node = row.querySelector('.age'); if (chat && node) node.textContent = age(chat.updatedAt); } });
  render();
}
