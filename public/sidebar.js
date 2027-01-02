// Left sidebar: New chat, Search, and History controls; the Pinned section (Compact/Tall; Flat, Group by project with
// independent draggable project folder order, or Group by tag with each tag's own order; Manual/Most recent); anchored
// list header (view switcher: Projects, Worktrees, List, Machines; Sort & Display menu, Activity, stay-open Filter
// popover, Add project menu; single-row
// Tag strip with overflow; honest Active Filter strip); project/tree/list/machine groups; chat rows (agent logo, unread
// dot, title, status or age, optional tags/worktree line); keyboard shortcuts; History swap-in; and the lower "This chat"
// card. Incremental updates redraw only the changed chat row (or a single folded project row). Rows, projects, and
// grouped Pinned folders support drag-and-drop and keyboard reordering. Cross-module calls happen at event time.
import { forkedWords, keepSame, poly, shell, untipped } from './core.js';
import { bind } from './keys.js';
import {
  addFolders, addProjectItems, addProjectMenu, agentMark, age, archiveChat, archiveMany, nextRunLabel, baseName, chatMenu, connectionOf, deleteChat, deleteWords, historySummaries, importProjects, keyOf, machineName,
  copyText, deleteMany, editTags, holdsWork, machineAddItems, moveChatProject, notConnected, pinChat, projectMark, projectMenu, saveOrder, TAG_COLORS, tagChips, tagDot, tagDots, tagNames, tagPieMark, withOwnTask,
} from './projects.js';
import { phoneIcon } from './composer.js';
import { mount as mountHistory } from './history.js';
import { lowerDivider, mount as mountLower } from './lower.js';
import { actLabel, copyChatLocation, connectionMark, machineState, refreshConnectionColors } from './final-sidebar/shared.js';
import { edgeScroll, resumeFlips, startFlip } from './final-sidebar/glide.js';
import { alertsOff, badge, dismissAlertsOff, openNotificationSettings } from './notify.js';
import { collectRestartCut, restartCutKey, restartResumeBanner } from './final-sidebar/restart-resume.js';

const { el, icon } = poly.ui;
const LIMIT = 10;
// Group key for the flat "List" view.
const LIST = '\u0000list';
// Sentinel tag key representing "Untagged" in the filter popover.
const NO_TAG = '\u0000none';
const keep = (key, set) => poly.store.set(key, [...set]);
// The counts of the listed chats (`counts`), made once and kept until what they count changes: a summary, the list read
// again, the open chat, an unread mark (`unread` below), Working side chats or the tags.
let tally = null;
poly.on('summary', () => { tally = null; });
// Sidebar UI state persisted locally (unfolded projects, unreads, sort, grouping, display prefs, manual order).
// Active search/popover filters are session-only and not persisted.
const unfolded = new Set(poly.store.get('unfolded', []) || []);
// Distinguish an uninitialized store (absent key) from a user who explicitly folded all projects (empty array).
const foldsKept = poly.store.get('unfolded', null) !== null;
const unread = new class extends Set {
  add(id) { tally = null; return super.add(id); }
  delete(id) { tally = null; finishImport(id); return super.delete(id); }
  clear() { tally = null; super.clear(); }
}(poly.store.get('unread', []) || []);
// Transfer pre-sync unread marks once. Keep only unfinished IDs across reloads so a later
// engine-side clear is never undone by this client's cached copy.
const pendingUnread = new Set(poly.store.get('unread-to-sync', [...unread]));
keep('unread-to-sync', pendingUnread);
function finishImport(id) {
  if (pendingUnread.delete(id)) keep('unread-to-sync', pendingUnread);
}
let importingUnread = false;
async function importUnread() {
  if (importingUnread || !pendingUnread.size) return;
  importingUnread = true;
  try {
    for (const chatId of pendingUnread) {
      if (unread.has(chatId)) await poly.post('/api/unread/mark', { chatId, unread: true });
      finishImport(chatId);
    }
  } catch (error) {
    poly.ui.toast(error.message, { error: true, action: 'Retry', run: importUnread });
  }
  finally { importingUnread = false; }
}
const manual = poly.store.get('chat-order', {}) || {};
const expanded = new Set();
export const ROW_WORKTREE_MODES = [['worktrees', 'Worktrees only'], ['always', 'Always'], ['off', 'Off']];
export function readRowWorktree() {
  const saved = poly.store.get('row-worktree', null);
  if (saved === 'worktrees' || saved === 'always' || saved === 'off') return saved;
  const legacy = poly.store.get('show-worktree', null);
  if (legacy === true) return 'always';
  if (legacy === false) return 'off';
  // Default to "Worktrees only": show the second-line worktree label only for chats running in a linked worktree.
  return 'worktrees';
}
// One-time migration from legacy `sidebar-details.pinned === 'on'` to `pinned-style: 'tall'`.
const legacyDetails = poly.store.get('sidebar-details', null);
if (legacyDetails !== null) {
  if (poly.store.get('pinned-style', null) === null && legacyDetails?.pinned === 'on') poly.store.set('pinned-style', 'tall');
  poly.store.set('sidebar-details', undefined);
}
// One-time migration for stores that previously used `pinned-order: 'project'` so changing sort order preserves grouping.
if (poly.store.get('pinned-grouped', null) === null && poly.store.get('pinned-order', null) === 'project') {
  poly.store.set('pinned-grouped', true);
  poly.store.set('pinned-order', 'manual');
}
export const readPinnedStyle = () => (poly.store.get('pinned-style', 'compact') === 'tall' ? 'tall' : 'compact');
// Pinned's layout, kept in `pinned-grouped`: `true` by project (as before Group by tag), `'tag'` by tag, else flat.
export const readPinnedLayout = () => { const saved = poly.store.get('pinned-grouped', false); return saved === true ? 'project' : saved === 'tag' ? 'tag' : 'flat'; };
export const readPinnedOrder = () => (poly.store.get('pinned-order', 'manual') === 'recent' ? 'recent' : 'manual');
const readPinnedProject = () => poly.store.get('pinned-project', true) !== false;
const readPinnedTime = () => poly.store.get('pinned-time', true) !== false;
const readPinnedProjectOrder = () => {
  const saved = poly.store.get('pinned-project-order', null);
  return Array.isArray(saved) ? saved.filter(id => typeof id === 'string' && id) : [];
};
const readShowPinnedInProjects = () => poly.store.get('show-pinned-in-projects', false) === true;
export const ROW_TAG_MODES = [['off', 'Off'], ['compact', 'Compact'], ['full', 'Full']];
// One-time migration of Pinned's own Show tags (to 0.3.21), which left the list's tags on: turned off, tags are off on
// every row.
if (poly.store.get('pinned-tags', null) !== null) {
  if (poly.store.get('pinned-tags', true) === false) poly.store.set('row-tags', 'off');
  poly.store.set('pinned-tags', undefined);
}
const readShowTagBar = () => poly.store.get('show-tag-bar', true) !== false;
export const readRowTags = () => {
  const raw = poly.store.get('row-tags', 'compact');
  if (raw === false || raw === 'off') return 'off';
  if (raw === 'full') return 'full';
  return 'compact';
};
export const AGENT_MARK_MODES = [['logo', 'Logo'], ['color', 'Color'], ['tag', 'Tag'], ['none', 'None']];
const readShowWorkingSides = () => poly.store.get('sidebar-working-sides', true) !== false;
export const readAgentMarks = () => {
  const saved = poly.store.get('agent-marks', 'logo');
  return saved === 'color' || saved === 'tag' || saved === 'none' ? saved : 'logo';
};
const readShowEmptyTrees = () => poly.store.get('worktrees-empty', true) !== false;

let sort = poly.store.get('chat-sort', 'updated');
// The phone groups by Status until it is set otherwise, its one default of its own; nothing else has it.
const readGroup = () => { const saved = poly.store.get('chat-group', shell.phone ? 'status' : 'project'); return saved === 'status' && !shell.phone ? 'project' : saved; };
let group = readGroup();
// One list of every project's chats: Recents, and the phone's Status, which heads it with Activity's sections.
const inOneList = () => group === 'list' || group === 'status';
let rowWorktree = readRowWorktree();
let pinnedStyle = readPinnedStyle();
let pinnedLayout = readPinnedLayout();
let pinnedOrder = readPinnedOrder();
let pinnedProject = readPinnedProject();
let pinnedTime = readPinnedTime();
let pinnedProjectOrder = readPinnedProjectOrder();
let pinnedFolded = poly.store.get('pinned-folded', false) === true;
// Keep pinned chats in the Pinned section alone unless "Also show in list" is enabled.
let showPinnedInProjects = readShowPinnedInProjects();
let showTagBar = readShowTagBar();
let rowTags = readRowTags();
// What Pinned's Show tags turns back on: the look the tags last had.
let shownTags = rowTags === 'off' ? 'compact' : rowTags;
// Optional nested rows for working/unread side chats under their parent chat (on by default).
let showWorkingSides = readShowWorkingSides();
// Leading chat-list mark mode (`agent-marks`: 'logo' | 'color' | 'tag' | 'none'; 'none' keeps unread dots aligned).
let agentMarks = readAgentMarks();
// Worktrees view lists every Git working tree by default unless "Empty worktrees" is off; primary always stays.
let showEmptyTrees = readShowEmptyTrees();
let sidebarRoot = null;
const includePinnedInProject = () => showPinnedInProjects;
const filters = { tags: new Set(), agents: new Set(), states: new Set() };
// Inline text filter matching against chat title, project name, branch, worktree, and tags (not persisted).
// Archived chats live exclusively in History rather than as a sidebar filter.
let query = '';
let tagMatch = 'any';
let generalOnly = false;
const chatsFor = project => project.chats || [];
const activeFilterCount = () => (query ? 1 : 0) + filters.tags.size + filters.agents.size + (isActivityOn() ? 1 : filters.states.size) + (generalOnly ? 1 : 0);
// The 3-state Activity toggle is shown by `[⚡]` itself; every other active filter (including partial state subsets
// like Status Bar's Needs you + Running, or typed text query) is honestly counted on the `[▽]` badge.
const filterBadgeCount = () => (query ? 1 : 0) + filters.tags.size + filters.agents.size + (isActivityOn() ? 0 : filters.states.size) + (generalOnly ? 1 : 0);
const filtering = () => activeFilterCount() > 0;
function normalizeTagMatch() {
  const realCount = [...filters.tags].filter(id => id !== NO_TAG).length;
  if (realCount < 2) tagMatch = 'any';
}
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
  const copies = away || !poly.offers('open');
  // The engine's own Reveal of a file by its whole path (`POST /api/open`, `finder`), this Mac's only.
  const reveal = () => Promise.resolve(poly.open('finder', { path: item.file })).catch(shell.fail);
  const copy = () => copyText(item.file);
  const actions = [
    ...(poly.offers('open') ? [{ label: 'Reveal in Finder', disabled: away, title: away ? "Finder can't show a file on another machine." : null, run: reveal }] : []),
    { label: 'Copy path', run: copy },
  ];
  const name = item.file.split('/').pop() || item.file;
  return el('div', {
    class: 'side-row chat-row has-line unreadable-row', role: 'treeitem', tabIndex: -1, title: [item.file, item.error].filter(Boolean).join('\n'), dataset: { nav: '' },
    onclick: () => (copies ? copy() : reveal()),
    oncontextmenu: event => { event.preventDefault(); poly.ui.menu(event, actions); },
  }, el('span', { class: 'chat-mark' }, icon('warning')), el('span', { class: 'chat-title' }, "Couldn't load this chat"), el('span', { class: 'row-gap' }),
  el('span', { class: 'row-tools' }, copies ? toolButton('copy', 'Copy path', copy) : toolButton('folder', 'Reveal in Finder', reveal)),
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
let activeFilters;
let addButton;
let historyRow;
let history = null;
const selection = new Set();
// The row a Shift-click's range starts at: its chat, and its tag group where Pinned shows the chat under several.
let selectionAnchor = null, anchorTag = null;
function selectChat(chatId, range = false, row = null) {
  // Lazily load bulk selection actions on first multi-select before rendering the selection bar.
  if (!more) { loadMore().then(() => selectChat(chatId, range, row)).catch(shell.fail); return; }
  if (range && selectionAnchor) {
    const rows = [...list.querySelectorAll('.chat-row[data-chat]')];
    const toRow = row && rows.includes(row) ? row : rows.find(item => item.dataset.chat === chatId);
    const anchors = rows.filter(item => item.dataset.chat === selectionAnchor);
    const fromRow = anchors.find(item => anchorTag !== null && inTagOf(item) === anchorTag) || anchors.find(item => item.parentElement === toRow?.parentElement) || anchors[0];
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
  anchorTag = row ? inTagOf(row) : null;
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
  render();
}
// Lazy-loaded bulk actions module (`final-sidebar/sidebar.js`): selection bar, bulk Remove, Clear all unreads.
let later, more = null;
const loadMore = () => (later ||= import('./final-sidebar/sidebar.js').then(module => (more = module)).catch(error => { later = null; throw error; }));
const removeSelectedFromProjects = () => loadMore().then(module => module.removeSelectedFromProjects({ selection, render }));
const selectedActions = () => more.selectedActions({ selection, render, archiveMany, removeSelectedFromProjects, deleteSelected });
const selectionBar = () => more?.selectionBar({ selection, render, selectedActions }) ?? null;
let selectionShown = null;
let clearsSelection = () => false;
// The tag group of the row a chat's menu was opened on (`neighborChat`: the focus goes back elsewhere as it closes).
let menuTag = null;
function sidebarChatMenu(anchor, chatId) {
  menuTag = { chat: chatId, tag: (anchor.currentTarget ?? anchor).closest?.('.chat-row')?.dataset.inTag };
  // On one of several selected chats, what acts on them all (Finder's, VS Code's); any other chat's menu is its own.
  if (selection.has(chatId) && selection.size > 1) poly.ui.menu(anchor, selectedActions());
  else chatMenu(anchor, chatId);
}
// Cache of rendered DOM groups and their chat IDs so single-chat summary updates can patch one row in place.
const drawn = new Map();
// Each group drawn (Pinned, a project, a machine's row, the unreadable chats) with what it was drawn from, so that `render`
// builds again only the groups whose inputs changed (`keepGroup`) and leaves every other in the page as it is: no rows
// built, nothing laid out again, its hover and focus kept. A group changed in place (`replaceRow`, a reorder's move) is
// built again at the next render (`markChanged`).
let kept = new Map();
let keeping = null;
const groupKey = new WeakMap();
let building = null;
function drawGroup(key, entry) {
  drawn.set(key, entry);
  building?.push([key, entry]);
}
// Read the chat's schedule projection (`src/schedules.ts` `projection`) carried on summaries.
export const scheduleOf = chat => chat.schedule;

const say = text => { speaker.textContent = ''; speaker.textContent = text; };
// What a chat is doing, as the engine says it (`ChatSummary.state`, `src/services/chat-state.ts`), by the four groups it is
// listed and counted in; none for an idle one. A failed one opened since (`read`: a snapshot of the unread set) is as if it had not.
const KINDS = { 'needs-you': 'needs', failed: 'problems', stuck: 'problems', working: 'running' };
const ownKind = (chat, read = unread) => (chat.state === 'failed' && !read.has(chat.id) ? (chat.since ? 'running' : null) : KINDS[chat.state] || null);
const WAIT_WORDS = { approval: 'Awaiting approval', question: 'Has a question', setup: 'Setup failed', limit: 'Usage limit' };
function terminalWaitWords(wait) {
  if (!wait) return '';
  const base = wait.kind === 'error' ? 'Terminal error' : 'Terminal waiting';
  const parts = [wait.app, wait.detail].map(value => (typeof value === 'string' ? value.trim() : '')).filter(Boolean);
  return parts.length ? `${base}: ${parts.join(' · ')}` : base;
}
export const waitWords = chat => (chat.waitingFor ? WAIT_WORDS[chat.waitingFor] || 'Needs you'
  : chat.terminalWaiting ? terminalWaitWords(chat.terminalWaiting) : '');
const isOpen = project => unfolded.has(project.id);
const inFront = () => document.visibilityState === 'visible' && document.hasFocus();
const onScreen = id => poly.onScreen(id) && !shell.chatsCovered() && inFront();
// Hide empty chats with no messages unless currently open or holding open terminals.
const listed = chat => !chat.empty || chat.id === poly.state.chatId || (chat.terminals || 0) > 0;
// Active non-archived side chats of a main chat, used to roll up live waiting/running status onto parent rows, folded
// badges, and Activity/Status Bar counts whenever nested "Working side chats" rows are hidden (`!showWorkingSides`).
function activeSidesOf(chat) {
  if (!chat || chat.sideParent) return [];
  const project = shell.projectById(chat.project);
  return (project?.sides || []).filter(side => side.sideParent === chat.id && !side.archived && !String(side.sideParent).startsWith('session:'));
}
// `rolled`: whether a chat stands for its side chats too, as where they have no rows ("Working side chats" off, ⌘K).
const sideRollupFor = (chat, rolled = !showWorkingSides) => (rolled ? activeSidesOf(chat) : []);
// A chat's kind with those of its side chats that have no rows of their own: the first that applies.
const firstKind = kinds => ['needs', 'problems', 'running'].find(kind => kinds.includes(kind)) || null;
const kindOf = (chat, read = unread, rolled) => firstKind([chat, ...sideRollupFor(chat, rolled)].map(item => ownKind(item, read)));
// The group a chat stands in with all its side chats, as it is counted and as the phone lists it, and the one of them it is for.
export function placeOf(chat, read = unread) {
  const kind = kindOf(chat, read, true);
  const these = [chat, ...activeSidesOf(chat)].filter(item => ownKind(item, read) === kind);
  return { kind: kind || (read.has(chat.id) ? 'unread' : null), of: kind === 'needs' ? these.sort(oldestWaiting)[0] : these[0] };
}
const ownWaits = chat => ownKind(chat) === 'needs';
const chatWaits = chat => kindOf(chat) === 'needs';
// Filter logic: OR within each category (agents, states; tags default Any or optional All for 2+ real tags), AND across categories.
const inState = (chat, state) => (state === 'unread' ? unread.has(chat.id) : kindOf(chat) === state);
// Match every whitespace-separated word against chat title, project name, branch/tree name, or tag names.
function typedIn(chat) {
  if (!query) return true;
  const project = shell.projectById(chat.project);
  const tags = tagNames(chat.tags);
  const text = [chat.title || 'New chat', project?.name, chat.checkout?.branch, chat.checkout?.tree?.name, ...tags].filter(Boolean).join(' ').toLowerCase();
  return query.toLowerCase().split(/\s+/).filter(Boolean).every(word => text.includes(word));
}
function matches(chat) {
  if (generalOnly && shell.projectById(chat.project)?.standalone !== true) return false;
  if (filters.tags.size) {
    const tags = chat.tags || [];
    const real = [...filters.tags].filter(id => id !== NO_TAG);
    const wantUntagged = filters.tags.has(NO_TAG);
    if (tagMatch === 'all' && real.length >= 2) {
      if (!real.every(id => tags.includes(id))) return false;
    } else if (!(real.some(id => tags.includes(id)) || (wantUntagged && !tags.length))) {
      return false;
    }
  }
  if (filters.agents.size && !filters.agents.has(chat.agent)) return false;
  if (filters.states.size && ![...filters.states].some(state => inState(chat, state))) return false;
  return typedIn(chat);
}
// Activity's order: needs you (longest wait first), problems, unread, working, background work, then last updated (shared with ⌘K).
const ACTIVITY = ['needs', 'problems', 'unread', 'running'];
export function activityRank(chat, read = unread, rolled) {
  const kind = kindOf(chat, read, rolled) || (read.has(chat.id) ? 'unread' : null);
  return kind ? ACTIVITY.indexOf(kind) : chat.background > 0 ? 4 : 5;
}
const newest = field => (a, b) => String(b[field]).localeCompare(String(a[field]));
const validSince = value => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null);
function waitingSinceOf(chat) {
  if (chat?.waitingFor) return validSince(chat.waitingSince);
  let best = null;
  let bestMs = Infinity;
  for (const side of sideRollupFor(chat)) {
    if (!side.waitingFor) continue;
    const value = validSince(side.waitingSince);
    if (!value) continue;
    const ms = Date.parse(value);
    if (ms < bestMs) { bestMs = ms; best = value; }
  }
  return best;
}
function oldestWaitingMs(chat) {
  const since = waitingSinceOf(chat);
  if (since) return Date.parse(since);
  const sideFallback = !chat?.waitingFor
    ? sideRollupFor(chat).filter(side => Boolean(side.waitingFor)).map(side => Date.parse(side.updatedAt || '')).filter(Number.isFinite).sort((a, b) => a - b)[0]
    : undefined;
  if (sideFallback !== undefined) return sideFallback;
  const updated = Date.parse(chat?.updatedAt || '');
  return Number.isFinite(updated) ? updated : Infinity;
}
const oldestWaiting = (a, b) => (oldestWaitingMs(a) - oldestWaitingMs(b)) || String(a.updatedAt || '').localeCompare(String(b.updatedAt || ''));
// True if any listed sidebar chat is currently unread.
export const anyUnread = () => poly.state.projects.some(project => (project.chats || []).some(chat => listed(chat) && unread.has(chat.id)));
// Clear all unread badges across all projects.
export function markAllRead() {
  pendingUnread.clear();
  keep('unread-to-sync', pendingUnread);
  unread.clear();
  keep('unread', unread);
  markedOpen = null;
  poly.post('/api/unread/clear', {}).catch(shell.fail);
  render();
}
function markProjectRead(projectId) {
  const cleared = [];
  for (const chat of shell.projectById(projectId)?.chats || []) {
    if (unread.delete(chat.id)) cleared.push(chat.id);
    if (markedOpen === chat.id) markedOpen = null;
  }
  keep('unread', unread);
  for (const chatId of cleared) poly.post('/api/unread/read', { chatId }).catch(shell.fail);
  render();
}
// ⇧Esc (Clear all unreads), lazily loaded from `final-sidebar/sidebar.js`. Returns false when nothing is unread so
// the shortcut propagates normally (`keys.js`).
function clearAllUnreads() {
  if (!anyUnread()) return false;
  loadMore().then(module => module.clearAllUnreads()).catch(shell.fail);
  return true;
}
// ⌥⌘U / View › Activity: toggles the sidebar to one list of the chats that need you, have a problem, are unread or work,
// each under its heading (`oneList`).
const isActivityOn = () => filters.states.size === ACTIVITY.length && ACTIVITY.every(state => filters.states.has(state));
// Every count of the listed chats, in one pass, kept until what it counts changes (`tally`): those that need you (Activity's
// badge, the Dock's), have a problem and work, each chat once with its side chats, and each tag's chats and the untagged
// (with the pinned side chats and the working ones shown, each once).
function counts() {
  const tags = poly.state.settings?.tags;
  if (tally && tally.projects === poly.state.projects && tally.chatId === poly.state.chatId && tally.working === showWorkingSides
    && tally.inProjects === showPinnedInProjects && tally.tagList === tags) return tally;
  const attention = { needs: 0, problems: 0, running: 0 };
  const byTag = new Map();
  let untagged = 0;
  for (const project of poly.state.projects) {
    for (const chat of project.chats || []) {
      if (!listed(chat)) continue;
      const { kind } = placeOf(chat);
      if (kind && kind !== 'unread') attention[kind] += 1;
    }
    const seen = new Set();
    for (const chat of [...chatsFor(project), ...sidebarSides(project)]) {
      if (seen.has(chat.id) || chat.archived || !listed(chat)) continue;
      seen.add(chat.id);
      for (const id of chat.tags || []) byTag.set(id, (byTag.get(id) || 0) + 1);
      if (!(chat.tags || []).length) untagged += 1;
    }
  }
  tally = { projects: poly.state.projects, chatId: poly.state.chatId, working: showWorkingSides, inProjects: showPinnedInProjects, tagList: tags, attention, tags: byTag, untagged };
  return tally;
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
// The status bar's counts ("1 needs you · 1 problem · 2 working"), each chat in one; the unread are not counted.
export const attentionCounts = () => counts().attention;
// Its click: the chats it counts and no others, by the State filter, with a chip saying so that takes it off (`drawTags`);
// never taken off by the click, which asks to see them. Activity (⌥⌘U), which adds the unread, is the sidebar's own.
const ATTENTION = ['needs', 'problems', 'running'];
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
// A row's place in Activity: the group it is counted in, else that of an unread side chat drawn under it.
const rowRank = chat => {
  const { kind } = placeOf(chat);
  return kind ? ACTIVITY.indexOf(kind) : Math.min(activityRank(chat), ...standingSides(chat).map(side => activityRank(side)));
};
const byActivity = (a, b) => rowRank(a) - rowRank(b) || (rowRank(a) === 0 ? oldestWaiting(placeOf(a).of, placeOf(b).of) : newest('updatedAt')(a, b));
// The phone's Status: Activity's sections in its order, then the rest as Recent, each (but Needs you, longest wait first)
// in the active sort.
const statusRank = chat => Math.min(rowRank(chat), ACTIVITY.length);
const byStatus = (a, b) => statusRank(a) - statusRank(b) || (statusRank(a) === 0 ? oldestWaiting(placeOf(a).of, placeOf(b).of) : bySort(LIST)(a, b));
// Comparator for the active sort mode. Manual order is stored per group key (`manual`); newly created chats appear first.
function bySort(key) {
  if (sort === 'manual') {
    const order = manual[key ?? LIST] || [];
    return (a, b) => (order.indexOf(a.id) - order.indexOf(b.id)) || newest('createdAt')(a, b);
  }
  if (sort === 'name') return (a, b) => (a.title || 'New chat').localeCompare(b.title || 'New chat', undefined, { sensitivity: 'base' });
  if (sort === 'activity') return byActivity;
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
// Pinned chats always live in the top Pinned section when ≥1 exist (and disappear cleanly when 0 exist or match filters).
// `show-pinned-in-projects` optionally also shows them inside their regular list with a quiet pin mark; when off,
// pinned chats never duplicate inside their project list even if every chat in that project is pinned.
const sortedChats = project => ordered(chatsFor(project).filter(chat => listed(chat) && matchesHere(chat) && (includePinnedInProject() || !chat.pinned)), project.id);
// A pinned folder (`project.pinned`, its menu's Pin project) stands in Pinned, in every view, as it would in the list, and
// leaves the list as a pinned chat does, unless "Also show in list" is on; Recents keeps its chats, a pin of its own aside.
const inList = project => includePinnedInProject() || !project.pinned;
const listProjects = () => shell.ordered(poly.state.projects).filter(inList);
// In flat List view, sort every shown chat purely by the active List sort so pinned chats aren't duplicated at the top.
const allChats = () => shell.ordered(poly.state.projects)
  .flatMap(project => chatsFor(project).filter(chat => listed(chat) && matchesHere(chat) && (includePinnedInProject() || isActivityOn() || !chat.pinned)))
  .sort(isActivityOn() ? byActivity : group === 'status' ? byStatus : bySort(LIST));
// Pinned's folders, after its own chats, in the projects' one order (`shell.ordered`), the list's too; under a filter,
// those with a match, as the list keeps its projects.
const pinnedFolders = () => shell.ordered(poly.state.projects).filter(project => project.pinned && (!filtering() || sortedChats(project).length));
// What Pinned shows, drawn (`pinnedGroup`) and checked against what was drawn (`pinnedShown`): its own chats, then its
// folders.
function pinnedContents() {
  const groups = pinnedLayout === 'tag' ? pinnedTagGroups() : null;
  return { folders: pinnedFolders().map(folderOf), groups, chats: groups ? [...new Set(groups.flatMap(entry => entry.chats))] : pinnedChats() };
}
function keepPinnedProjectOrder(order) {
  const clean = [...new Set(order.filter(id => typeof id === 'string' && id))];
  if (same(clean, pinnedProjectOrder)) return;
  pinnedProjectOrder = clean;
  poly.store.set('pinned-project-order', clean);
  shell.emit('prefs', { key: 'pinned-project-order' });
}
function ensurePinnedProjectOrder(projects = shell.ordered(poly.state.projects)) {
  if (poly.store.get('pinned-project-order', null) === null && projects.length) {
    pinnedProjectOrder = projects.map(project => project.id);
    poly.store.set('pinned-project-order', pinnedProjectOrder);
  }
}
function allListedPinnedChats(projects = shell.ordered(poly.state.projects)) {
  return projects.flatMap(project => [
    ...chatsFor(project),
    ...sidesFor(project).filter(side => !side.archived),
  ].filter(chat => listed(chat) && chat.pinned));
}
function pinnedProjectRankMap(projects, chats, mode = pinnedOrder) {
  ensurePinnedProjectOrder(projects);
  const mainRank = new Map(projects.map((project, index) => [project.id, index]));
  const manualRank = id => {
    const at = pinnedProjectOrder.indexOf(id);
    return at >= 0 ? at : pinnedProjectOrder.length + (mainRank.get(id) ?? projects.length);
  };
  if (mode === 'recent') {
    const latest = new Map();
    for (const chat of chats) {
      const cur = latest.get(chat.project) || '';
      const next = String(chat.updatedAt || '');
      if (next > cur) latest.set(chat.project, next);
    }
    const ids = [...new Set([...latest.keys(), ...pinnedProjectOrder, ...projects.map(project => project.id)])];
    ids.sort((a, b) => (latest.get(b) || '').localeCompare(latest.get(a) || '') || (manualRank(a) - manualRank(b)));
    return new Map(ids.map((id, index) => [id, index]));
  }
  const ids = [...new Set([...pinnedProjectOrder, ...projects.map(project => project.id)])];
  ids.sort((a, b) => manualRank(a) - manualRank(b));
  return new Map(ids.map((id, index) => [id, index]));
}
function fullRecentPinOrder() {
  const projects = shell.ordered(poly.state.projects);
  const loaded = projects.flatMap(project => [
    ...chatsFor(project),
    ...sidesFor(project).filter(side => !side.archived),
  ].filter(chat => chat.pinned));
  const recentIds = [...loaded].sort(newest('updatedAt')).map(chat => chat.id);
  const seen = new Set(recentIds);
  const preserved = (Array.isArray(manual[PINNED]) ? manual[PINNED] : []).filter(id => !seen.has(id) && !rowChat(id));
  return [...recentIds, ...preserved];
}
function fullPinnedProjectOrder(mode = pinnedOrder) {
  const projects = shell.ordered(poly.state.projects);
  return [...pinnedProjectRankMap(projects, allListedPinnedChats(projects), mode).keys()];
}
// Pinned's own chats in the order shown, each once (by tag, as first shown).
function pinnedChats() {
  if (pinnedLayout === 'tag') return [...new Set(pinnedTagGroups().flatMap(entry => entry.chats))];
  const projects = shell.ordered(poly.state.projects);
  const matching = allListedPinnedChats(projects).filter(matches);
  const mine = pinnedOrder === 'recent' ? [...matching].sort(newest('updatedAt')) : ordered(matching, PINNED);
  if (pinnedLayout !== 'project') return mine;
  // When grouped by project, sort groups by independent `pinned-project-order` (Manual) or max chat recency (Most recent).
  const rank = pinnedProjectRankMap(projects, matching, pinnedOrder);
  const at = new Map(mine.map((chat, index) => [chat.id, index]));
  return [...mine].sort((a, b) => ((rank.get(a.project) ?? Infinity) - (rank.get(b.project) ?? Infinity)) || (at.get(a.id) - at.get(b.id)));
}
// The Pinned section's key among the drawn groups, and its order's; the key its Manual order had before it was kept under
// every sort, read once by `readPins`.
const PINNED = '\u0000pins';
const OLD_PINNED = '\u0000pinned';
// Group by tag: a group per tag (Settings › Tags order) holding the pinned chats shown that carry it, a chat under each
// of its tags, then the untagged (`NO_TAG`); each newest first (Most recent) or in its tag's own Manual order, kept in
// `manual` under `TAG_ORDER` + the tag's id by a drop in its group: its chats there first, the others after them in
// Pinned's order (`manual[PINNED]`), so a chat pinned or tagged since goes last.
const TAG_ORDER = `${PINNED}\u0000`;
// A tag Settings no longer has (deleted while the chat's machine was away) counts as none.
const inTag = (chat, id) => (id === NO_TAG ? !(chat.tags || []).some(tag => (poly.state.settings?.tags || []).some(known => known.id === tag)) : (chat.tags || []).includes(id));
function tagOrdered(chats, id) {
  const own = manual[TAG_ORDER + id] || [];
  const at = chat => { const index = own.indexOf(chat.id); return index < 0 ? own.length : index; };
  return ordered(chats, PINNED).sort((a, b) => at(a) - at(b));
}
function pinnedTagGroups() {
  const matching = allListedPinnedChats().filter(matches);
  return [...(poly.state.settings?.tags || []), { id: NO_TAG, name: 'Untagged' }].map(tag => {
    const chats = matching.filter(chat => inTag(chat, tag.id));
    return { tag, chats: pinnedOrder === 'recent' ? chats.sort(newest('updatedAt')) : tagOrdered(chats, tag.id) };
  }).filter(entry => entry.chats.length);
}
// A tag's whole order, for a drop in its group: its kept order less the chats known to have left it (unpinned or the tag
// taken off; one on a machine not connected keeps its place), then its other pinned chats as Manual shows them; or, from
// Most recent (`recent`), its chats as that shows them.
function fullTagOrder(id, recent = false) {
  const chats = allListedPinnedChats().filter(chat => inTag(chat, id));
  const kept = (manual[TAG_ORDER + id] || []).filter(chatId => { const chat = rowChat(chatId); return !chat || (chat.pinned && inTag(chat, id)); });
  if (recent) return [...chats.sort(newest('updatedAt')).map(chat => chat.id), ...kept.filter(chatId => !rowChat(chatId))];
  return [...kept, ...tagOrdered(chats, id).map(chat => chat.id).filter(chatId => !kept.includes(chatId))];
}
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
      const list = Array.isArray(answer) ? answer : [];
      // The same trees as drawn: nothing to draw again.
      if (JSON.stringify(list) === JSON.stringify(entry.list)) return;
      entry.list = list;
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
// Show the first 10 chats per group followed by "Show more" / "Show less" (or all matches while any filter is active).
// Explicit jump navigation (`reveal: true` in `onRoute`) expands past the cap so the target row is visible; passive
// route changes never auto-expand. In Worktrees view, the cap is per tree.
const limitOf = key => (expanded.has(key) || filtering() || (key === LIST && group === 'status') ? Infinity : LIMIT);
const headKey = (project, folder) => `${project.id}\u0000${folder.key}`;
function shownFolders(project) {
  return byFolder(project).map(folder => {
    const key = headKey(project, folder);
    return { ...folder, more: folder.chats.length > LIMIT && !filtering() ? key : null, chats: folder.chats.slice(0, limitOf(key)) };
  });
}
// A project's folder as it stands, in the list or Pinned: its chats, and while open those it shows, by worktree under its
// trees, drawn even when empty (unless a filter is active).
function folderOf(project) {
  const chats = sortedChats(project);
  const open = (isOpen(project) || filtering()) && (chats.length > 0 || (byTrees(project) && !filtering()));
  const trees = open && byTrees(project) ? shownFolders(project) : null;
  return { project, chats, trees, shown: trees ? trees.flatMap(tree => tree.chats) : open ? chats.slice(0, limitOf(project.id)) : [],
    more: open && !trees && chats.length > LIMIT && !filtering() ? project.id : null };
}
// Visual neighbor lookup for archiving/deleting the active chat (`projects.js` `leaveIfGone`): inspects the active
// sidebar ordering (respecting grouping, Pinned vs regular section, sort order, and active filters), preferring the
// immediately following chat in the same section/project and falling back to the immediately preceding one, skipping
// side chats and every ID in `exclude`. Returns null when no other chat remains in that section/project.
function pickNeighbor(chats, chatId, skip) {
  const at = chats.findIndex(chat => chat.id === chatId);
  if (at < 0) return null;
  const usable = chat => Boolean(chat && !skip.has(chat.id) && !chat.archived && !isSide(chat) && shell.chatSummary(chat.id));
  for (let i = at + 1; i < chats.length; i += 1) if (usable(chats[i])) return chats[i].id;
  for (let i = at - 1; i >= 0; i -= 1) if (usable(chats[i])) return chats[i].id;
  return null;
}
function neighborChat(chatId, exclude = []) {
  if (!chatId) return null;
  const skip = new Set([chatId, ...(Array.isArray(exclude) ? exclude : exclude ? [exclude] : [])]);
  const summary = shell.chatSummary(chatId);
  const project = summary ? shell.projectById(summary.project) : null;
  const focusedRow = document.activeElement?.closest?.('.chat-row');
  const activeRow = focusedRow?.dataset.chat === chatId ? focusedRow : null;
  // The tag or the pinned folder of the row the focus is on or its menu was opened on.
  const rowTag = activeRow ? activeRow.dataset.inTag : menuTag?.chat === chatId ? menuTag.tag : undefined;
  const inFolder = Boolean(project?.pinned) && rowTag === project.id;
  const activeInPinned = !inFolder && Boolean(activeRow?.closest('.pinned-group'));
  const activeInRegular = inFolder || Boolean(activeRow && !activeInPinned);
  const inPinned = Boolean(summary?.pinned) && !activeInRegular && (activeInPinned || !includePinnedInProject());
  if (inPinned) {
    const pins = pinnedChats();
    // By tag, its row's group, else its first.
    const groups = pinnedLayout === 'tag' ? pinnedTagGroups() : [];
    const held = groups.filter(entry => entry.chats.some(chat => chat.id === chatId));
    const tagged = held.find(entry => entry.tag.id === rowTag) || held[0];
    const scope = pinnedLayout === 'project' && summary?.project ? pins.filter(chat => chat.project === summary.project) : tagged ? tagged.chats : pins;
    const picked = pickNeighbor(scope, chatId, skip);
    if (picked) return picked;
  }
  if (project && (group !== 'list' || inFolder)) {
    if (byTrees(project)) {
      const folders = byFolder(project);
      const folder = folders.find(entry => entry.chats.some(chat => chat.id === chatId));
      if (folder) {
        const inTree = pickNeighbor(folder.chats, chatId, skip);
        if (inTree) return inTree;
      }
      return pickNeighbor(folders.flatMap(entry => entry.chats), chatId, skip);
    }
    const inProject = pickNeighbor(sortedChats(project), chatId, skip);
    if (inProject) return inProject;
  }
  if (inOneList()) return pickNeighbor(allChats(), chatId, skip);
  // Fallback: inspect currently rendered DOM rows in the same container if summaries were already updated.
  const row = list?.querySelector?.(`.chat-row[data-chat="${CSS.escape(chatId)}"]:not(.side-chat-row)`);
  const container = row?.closest?.('.pinned-project-group, .pinned-tag-group, .pinned-folder, .pinned-group, .worktree-group, .project[data-id], .one-list');
  if (row && container) {
    const rows = [...container.querySelectorAll('.chat-row:not(.side-chat-row)')];
    const at = rows.indexOf(row);
    const usableRow = item => Boolean(item?.dataset.chat && !skip.has(item.dataset.chat) && shell.chatSummary(item.dataset.chat));
    for (let i = at + 1; i < rows.length; i += 1) if (usableRow(rows[i])) return rows[i].dataset.chat;
    for (let i = at - 1; i >= 0; i -= 1) if (usableRow(rows[i])) return rows[i].dataset.chat;
  }
  return null;
}
shell.neighborChat = neighborChat;

// ---- Rows -------------------------------------------------------------------------------------------------------------
function toolButton(iconName, label, run, extra = {}) {
  return el('button', { type: 'button', class: 'icon-btn', title: extra.title || label, 'aria-label': extra.aria || label, disabled: Boolean(extra.disabled), onclick: event => { event.stopPropagation(); run(event); } }, icon(iconName));
}
// Leading chat mark: agent logo/color, tag colours (up to 4), or hidden ('none'). Shared by sidebar and command palette
// (`inline` for inline flow).
export function chatMark(chat, inline = false, { mode = agentMarks } = {}) {
  const mark = mode === 'none' ? null
    : mode === 'tag' ? tagPieMark(chat.tags)
    : (chat.agent ? agentMark(chat.agent) : (chat.terminals || 0) > 0 ? icon('terminal') : null);
  return el('span', { class: `chat-mark${inline ? ' inline' : ''}` }, mark);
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
  // Unchanged text is not written again: past a minute it changes once in 60 ticks, and each write lays out and draws.
  for (const node of nodes) { const text = elapsed(node.dataset.since); if (node.textContent !== text) node.textContent = text; }
}
const startTicking = () => { if (!ticking && document.querySelector('.state-time[data-since]')) ticking = setInterval(tick, 1000); };
// macOS does not let Poly show an alert (`notify.js` `alertsOff`): said once, till it is dismissed or allowed.
const alertsOffBanner = () => el('div', { class: 'restart-banner', role: 'region', 'aria-label': 'Mac alerts are off' },
  el('span', { class: 'restart-banner-text' }, 'Mac alerts are off'),
  el('button', { type: 'button', class: 'btn restart-banner-action', title: 'Open System Settings', onclick: () => openNotificationSettings().catch(shell.fail) }, 'Turn on'),
  el('button', { type: 'button', class: 'icon-btn restart-banner-dismiss', title: 'Dismiss', 'aria-label': 'Dismiss', onclick: dismissAlertsOff }, icon('close')));
// Trailing state/age slot on a chat row: what waits for you, a problem, the running time, the unread dot with the age, a
// background count, or the age (never covered by hover buttons). Uses compact labels ("Approval", "Question", "Limited") so
// titles keep horizontal room, with full descriptions in the tooltip. When "Working side chats" is off, their states roll up
// onto their parent row, the first of each kind (`kindOf`) its own.
const SHORT_WAIT = { approval: 'Approval', question: 'Question', setup: 'Setup failed', limit: 'Limited' };
const WAIT_ICONS = { approval: 'approval', question: 'question' };
function earliestSince(chats) {
  let best = null;
  let bestMs = Infinity;
  for (const item of chats) {
    const value = validSince(item?.since);
    if (!value) continue;
    const ms = Date.parse(value);
    if (ms < bestMs) { bestMs = ms; best = value; }
  }
  return best;
}
const oldestWaitingSide = sides => [...sides].filter(ownWaits)
  .sort((a, b) => ((Date.parse(validSince(a.waitingSince) || a.updatedAt || '') || Infinity) - (Date.parse(validSince(b.waitingSince) || b.updatedAt || '') || Infinity)))[0] || null;
export function stateNode(chat, read = unread, rolled) {
  const kind = kindOf(chat, read, rolled);
  const own = ownKind(chat, read) === kind;
  const sides = sideRollupFor(chat, rolled).filter(side => ownKind(side, read) === kind);
  const of = own ? chat : kind === 'needs' ? oldestWaitingSide(sides) : sides[0];
  const tip = words => (own ? words : `Side chat (${of.title || 'Side chat'}): ${words}`);
  const timeOf = since => (since ? el('span', { class: 'state-time', dataset: { since } }, elapsed(since)) : null);
  // Its words are its tooltip too, for while the pointer is on the row and only its icon shows.
  const state = (tone, mark, words, title = words, since = null) => el('span', { class: 'chat-state', dataset: { tone }, title: tip(title) }, mark, el('span', null, words), timeOf(since));
  if (kind === 'needs') {
    if (of.waitingFor) return state('warn', icon(WAIT_ICONS[of.waitingFor] || 'warning'), SHORT_WAIT[of.waitingFor] || 'Needs you', waitWords(of), validSince(of.waitingSince));
    const failed = of.terminalWaiting?.kind === 'error';
    return state(failed ? 'danger' : 'warn', icon('terminal'), failed ? 'Terminal error' : 'Terminal', terminalWaitWords(of.terminalWaiting));
  }
  if (kind === 'problems') {
    if (of.state === 'stuck') return state('warn', icon('clock'), 'Stuck', 'Stuck: no output', validSince(of.silentSince));
    return of.last === 'limit' ? state('warn', icon('warning'), 'Limited', 'Usage limit') : state('danger', icon('failed'), 'Failed');
  }
  // Working: spinner + elapsed time, with "Working" in tooltip and screen-reader text so titles fit at 275 px.
  if (kind === 'running') {
    const since = own ? validSince(chat.since) : earliestSince(sides);
    const words = own ? (sides.length ? `Working (+ ${sides.length} side ${sides.length === 1 ? 'chat' : 'chats'})` : 'Working')
      : sides.length === 1 ? `Side chat working: ${of.title || 'Side chat'}` : `${sides.length} side chats working`;
    return el('span', { class: 'chat-state', dataset: { tone: 'work' }, title: words }, el('span', { class: 'spinner' }),
      el('span', { class: since ? 'sr-only' : null }, 'Working'), timeOf(since));
  }
  const time = el('span', { class: 'age' }, age(chat.updatedAt));
  if (read.has(chat.id)) return el('span', { class: 'row-unread', title: 'Unread' }, el('span', { class: 'unread-dot' }), time);
  if (chat.background > 0) return state('muted', icon('terminal'), String(chat.background), `${chat.background} in background`);
  return time;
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
// Compact task-list progress (`ChatSummary.planProgress`), shown only while tasks remain unfinished.
function planProgressOf(chat) {
  const progress = chat?.planProgress;
  if (!progress || typeof progress.total !== 'number' || typeof progress.done !== 'number') return null;
  if (progress.total <= 0 || progress.done >= progress.total) return null;
  const done = Math.max(0, Math.floor(progress.done));
  const total = Math.floor(progress.total);
  const current = typeof progress.current === 'string' && progress.current.trim() ? progress.current.trim() : null;
  return { done, total, current };
}
const planProgressTitle = progress => (progress.current ? `Tasks ${progress.done}/${progress.total} · ${progress.current}` : `Tasks ${progress.done}/${progress.total}`);
// Inline compact progress indicator (`2/5`, tabular numerals) for single-line sidebar rows and ⌘K.
export function planCountMark(chat) {
  const progress = planProgressOf(chat);
  if (!progress) return null;
  const title = planProgressTitle(progress);
  return el('span', { class: 'chat-plan-count', title }, icon('list'), el('span', null, `${progress.done}/${progress.total}`), el('span', { class: 'sr-only' }, ` ${title}`));
}
// Secondary-line progress detail (`2/5 · <current>`) for Tall pinned rows and regular rows that already show line 2.
function planLinePart(chat) {
  const progress = planProgressOf(chat);
  if (!progress) return null;
  const words = progress.current ? `${progress.done}/${progress.total} · ${progress.current}` : `${progress.done}/${progress.total}`;
  return el('span', { class: 'chat-line-part chat-plan-line', title: planProgressTitle(progress) }, icon('list'), el('span', { class: 'chat-line-words' }, words));
}
// Return a project's emoji mark when set (reusing `projectMark`'s shared `.project-emoji` contract), or null.
function emojiOf(project) {
  if (!project || project.standalone) return null;
  const mark = projectMark(project);
  return mark?.classList?.contains('project-emoji') ? mark : null;
}
// Optional second metadata line under a regular chat row: project/machine name (in flat List view so line 1 keeps room
// for the title), working tree label, active task progress (when a second line is already shown), and next scheduled
// run. Tags sit on their own wrapping row (`rowTagsLine`) so they never crowd narrow sidebar metadata.
function rowLine(chat, withTree, owner = null) {
  const parts = [];
  if (owner) parts.push(el('span', { class: 'chat-line-part' }, emojiOf(owner), el('span', { class: 'chat-line-words' }, owner.name)));
  const tree = checkoutWords(chat, withTree);
  if (tree) parts.push(el('span', { class: 'chat-line-part' }, icon('branch'), el('span', { class: 'chat-line-words' }, tree)));
  parts.push(nextRunPart(chat));
  if (parts.some(Boolean)) {
    const plan = planLinePart(chat);
    if (plan) parts.push(plan);
  }
  parts.push(machinePart(owner));
  return parts.some(Boolean) ? el('span', { class: 'chat-line' }, parts) : null;
}
// A remote chat's machine (server icon + status corner dot, name), at the right end of its second line.
const machinePart = owner => (owner?.connection ? el('span', { class: 'chat-line-part chat-line-machine', title: machineTitle(owner.connection) },
  connectionMark(owner.connection), el('span', { class: 'chat-line-words' }, machineName(owner.connection))) : null);
// Dedicated tags row under a session row, in Pinned (Tall) and the list alike (`row-tags`: `'off'` | `'compact'` |
// `'full'`). `'compact'` (default) renders one row of 10 px rounded color squares with per-square hover
// tooltips and no pill outline; `'full'` renders full outlined pill chips wrapping cleanly on their own row.
function rowTagsLine(chat, { compactPinned = false } = {}) {
  if (compactPinned || rowTags === 'off') return null;
  if (rowTags === 'full') {
    const chips = tagChips(chat.tags);
    return chips ? el('span', { class: 'chat-tags-row chat-tags-full' }, chips) : null;
  }
  const held = new Set(chat.tags || []);
  const shown = (poly.state.settings?.tags || []).filter(tag => held.has(tag.id));
  if (!shown.length) return null;
  return el('span', { class: 'chat-tags-row chat-tags-compact' }, ...shown.map(tag => tagDot(tag, { title: true })));
}
function nextRunPart(chat) {
  const schedule = scheduleOf(chat);
  if (!schedule || schedule.paused || !schedule.nextRunAt || !Number.isFinite(new Date(schedule.nextRunAt).getTime())) return null;
  const date = new Date(schedule.nextRunAt);
  return el('span', { class: 'chat-line-part', title: date.toISOString() }, icon('clock'), el('span', { class: 'chat-line-words' }, `Next run ${nextRunLabel(date)}`));
}
// Running sub-agent count ("2 agents") for Tall Pinned rows.
function agentsPart(chat) {
  const count = chat.subagents || 0;
  return count > 0 ? el('span', { class: 'chat-line-part', title: `${count} ${count === 1 ? 'sub-agent' : 'sub-agents'} working` }, icon('agent'), el('span', { class: 'chat-line-words' }, `${count} ${count === 1 ? 'agent' : 'agents'}`)) : null;
}
// Second metadata line under a Tall Pinned row (`pinned-style === 'tall'`): project/machine (when Flat and Show project
// is on), tags (when Show tags is on), worktree/branch (respecting `row-worktree`, including `'off'`), working sub-agents,
// active task progress, and next scheduled run. Returns null cleanly when empty so no blank second row renders.
function pinnedTallLine(chat, owner) {
  const parts = [];
  const grouped = !owner;
  if (owner && pinnedProject) {
    const remote = owner.connection || null;
    parts.push(el('span', { class: 'chat-line-part', title: remote ? `${owner.name} · ${machineName(remote)}:${owner.path}` : owner.path },
      emojiOf(owner), el('span', { class: 'chat-line-words' }, owner.name)));
  }
  const treeMode = rowWorktree === 'off' ? 'off' : grouped ? 'always' : rowWorktree;
  const treeWords = checkoutWords(chat, treeMode);
  if (treeWords) {
    parts.push(el('span', { class: 'chat-line-part', title: treeWords }, icon('branch'), el('span', { class: 'chat-line-words' }, treeWords)));
  }
  parts.push(agentsPart(chat));
  parts.push(planLinePart(chat));
  parts.push(nextRunPart(chat));
  if (pinnedProject) parts.push(machinePart(owner));
  return parts.some(Boolean) ? el('span', { class: 'chat-line' }, parts) : null;
}
// A fork's source while that chat exists (`ChatSummary.forkedFrom`, none once it is deleted: `engine.ts` `forkedFromOf`).
const forkOf = chat => (chat.forkedFrom && typeof chat.forkedFrom === 'object' ? chat.forkedFrom : null);
// A fork's title without the trailing " (fork)" older forks were named with; its source is its mark's (`forkMark`).
export function chatTitle(chat) {
  const title = chat.title || 'New chat';
  return el('span', { class: 'chat-title' }, forkOf(chat) ? title.replace(/ \(fork\)$/, '') : title);
}
// A fork's mark among the row's marks at its right: a button opening the chat it was forked from, shown where that chat
// is in the list. Its source's id is in the row (`data-source`), so a row that reads the same acts the same (`settle`).
function forkMark(fork) {
  if (!fork) return null;
  const node = toolButton('fork', forkedWords(fork), () => {
    if (selection.size) { selection.clear(); render(); }
    poly.openChat(fork.chat, { reveal: true, focus: true });
  });
  node.classList.add('chat-fork');
  node.dataset.source = fork.chat;
  return node;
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
// Right-aligned project label on Compact flat Pinned rows (with remote machine mark or emoji when set) so titles stay aligned;
// its icon, for a project without an emoji, where the row keeps no room for the name (`sidebar.css` `--name`).
function placeMark(project) {
  const remote = project.connection || null;
  return el('span', { class: 'chat-place', title: remote ? `${project.name} · ${machineName(remote)}:${project.path}` : project.path },
    remote ? connectionMark(remote) : null, project.standalone ? icon('chat') : projectMark(project), el('span', { class: 'chat-place-name' }, el('span', null, project.name)));
}
export function chatRow(chat, { project = false, line: withLine = rowWorktree, inPinned = false, grouped = false } = {}) {
  // A side chat's row (above, "Side chats as rows"): under its chat one step in, or in Pinned; never selected with
  // others, since what several selected chats share (Archive, Move) is not a side chat's.
  const side = isSide(chat);
  const selected = !side && chat.id === poly.state.chatId;
  const title = chat.title || 'New chat';
  const owner = project ? shell.projectById(chat.project) : null;
  const tallPinned = inPinned && pinnedStyle === 'tall';
  const compactPinned = inPinned && !tallPinned;
  // Under a tag's heading a row shows no tags, as under a project's no project: the headings say them, and a chat with two
  // is under both.
  const underTag = inPinned && pinnedLayout === 'tag';
  // Compact Pinned is 1 line; Tall Pinned uses `pinnedTallLine`; regular rows use `rowLine`. Tags sit on their own
  // wrapping `tagsRow` so they never share horizontal space with branch/project metadata.
  const second = tallPinned ? pinnedTallLine(chat, grouped ? null : owner) : compactPinned ? null : rowLine(chat, withLine, owner);
  const tagsRow = underTag ? null : rowTagsLine(chat, { compactPinned });
  const hasExtraLine = Boolean(second || tagsRow);
  const parentTitle = side ? chat.sideParentTitle || rowChat(chat.sideParent)?.title || 'New chat' : '';
  const names = tagNames(chat.tags);
  const tagText = Array.isArray(names) ? names.filter(Boolean).join(', ') : String(names || '').trim();
  const fork = forkOf(chat);
  const baseTitle = side ? `${title}\nSide chat of ${parentTitle}` : fork ? `${title}\n${forkedWords(fork)}` : title;
  const rowTitle = tagText ? `${baseTitle}\nTags: ${tagText}` : baseTitle;
  const showPr = !inPinned || tallPinned || grouped;
  const onPhone = shell.phone;
  // A Compact row's project at its right, and its tags beside it, but where its mark is its tags (Mark agents by Tag).
  const place = compactPinned && !grouped && pinnedProject && owner ? placeMark(owner) : null;
  const dots = compactPinned && !underTag && rowTags !== 'off' && !(place && agentMarks === 'tag') ? tagDots(chat.tags, place ? 4 : 3) : null;
  const row = el('div', {
    class: `side-row chat-row${side && !inPinned ? ' side-chat-row' : ''}${selected ? ' selected' : ''}${selection.has(chat.id) ? ' multi-selected' : ''}${(onPhone ? unread.has(chat.id) : activityRank(chat) < 3) ? ' unread' : ''}${onPhone || hasExtraLine ? ' has-line' : ''}`,
    role: 'treeitem', tabIndex: -1, 'aria-selected': String(selection.size ? selection.has(chat.id) : selected),
    title: rowTitle, draggable: onPhone ? null : 'true',
    dataset: { chat: chat.id, nav: '', ...(side ? { parent: chat.sideParent } : {}) },
    onclick: event => {
      if (side) { if (selection.size) { selection.clear(); render(); } openSide(rowChat(chat.id) || chat); return; }
      if (event.shiftKey || event.metaKey || event.ctrlKey) { event.preventDefault(); selectChat(chat.id, event.shiftKey, event.currentTarget); return; }
      if (selection.size) { selection.clear(); render(); }
      selectionAnchor = chat.id; anchorTag = inTagOf(event.currentTarget); poly.openChat(chat.id, { reveal: false, focus: true });
    },
    oncontextmenu: event => { event.preventDefault(); if (side) sideMenu({ x: event.clientX, y: event.clientY }, chat); else sidebarChatMenu(event, chat.id); },
  }, onPhone ? [el('span', { class: 'chat-main' }, chatTitle(chat), chat.pinned && !inPinned ? el('span', { class: 'chat-pin', title: 'Pinned' }, icon('pin')) : null,
    el('span', { class: 'row-gap' }), el('span', { class: 'row-end' }, phoneState(chat))), phoneLine(chat, inPinned && !pinnedProject ? null : owner)] : [chatMark(chat),
  // Keep line 1 non-wrapping so an optional second line never displaces status/age; the title truncates first.
  el('span', { class: 'chat-main' },
    chatTitle(chat),
    chat.pinned && !inPinned ? el('span', { class: 'chat-pin', title: 'Pinned' }, icon('pin')) : null,
    remoteMark(chat),
    dots && place ? el('span', { class: 'tag-fit' }, dots) : dots,
    el('span', { class: 'row-gap' }),
    forkMark(fork),
    showPr ? prMark(chat.pr) : null,
    second ? null : planCountMark(chat),
    place,
    // Trailing status/age slot followed by hover tools at the right edge so clicks on the title never hit hover icons.
    // In Pinned with Show time off, omit idle ages while keeping active/waiting states.
    el('span', { class: 'row-end' }, ((end) => { if (inPinned && !pinnedTime) end.querySelector(':scope > .age')?.remove(); return inPinned && !pinnedTime && end.classList.contains('age') ? null : end; })(stateNode(chat))),
    el('span', { class: 'row-tools' },
      inPinned && chat.pinned ? toolButton('pin', 'Unpin', () => pinChat(chat.id).catch(shell.fail), { title: 'Unpin', aria: `Unpin ${title}` }) : null,
      // In Pinned, Unpin replaces Archive as the hover shortcut (Archive stays in ⋯ / right-click) to keep two hover icons.
      chat.archived || (inPinned && chat.pinned) || side ? null : toolButton('archive', 'Archive chat', () => archiveChat(chat.id).catch(shell.fail), { title: `Archive chat${keyOf('chat.archive') ? ` ${keyOf('chat.archive')}` : ''}` }),
      toolButton('more', 'More', event => (side ? sideMenu(event.currentTarget, chat) : sidebarChatMenu(event.currentTarget, chat.id)), { aria: `${title} options` }))), second, tagsRow]);
  const chatProject = shell.projectById(chat.project);
  const canDragSideWorktree = side && group === 'worktree' && chatProject && chatProject.repo !== false && !chatProject.standalone;
  if (side && !inPinned && !canDragSideWorktree) row.draggable = false;
  return row;
}
// A chat's row on the phone: its title with its age or state at the right, and under it the agent's
// mark, the project and the branch, with a wait's words in the branch's place. What the desktop's row carries besides (its
// pull request, tasks, tags) goes at the end of the second line. Same chat, menu and click as the desktop's row (`chatRow`).
const PHONE_WAITS = { approval: 'Needs approval', question: 'Question waiting', limit: 'Usage limit', setup: 'Setup waiting' };
const branchWords = chat => (rowWorktree === 'off' || !chat.checkout ? '' : chat.checkout.removed ? 'Worktree cleaned up' : chat.checkout.tree?.name || chat.checkout.branch || chat.checkout.commit || '');
// The chat a wait is counted for: itself, or the side chat with no row of its own that has waited longest (`stateNode`).
const waitingOne = chat => (kindOf(chat) !== 'needs' ? null : ownWaits(chat) ? chat : oldestWaitingSide(sideRollupFor(chat)));
function phoneState(chat) {
  const waits = waitingOne(chat);
  const since = waits && (validSince(waits.waitingSince) || waits.updatedAt);
  return since ? el('span', { class: 'age', title: waitWords(waits), dataset: { since } }, age(since)) : stateNode(chat);
}
function phoneLine(chat, owner) {
  const waits = waitingOne(chat);
  const part = (className, words, mark = null) => el('span', { class: `chat-line-part ${className}` }, mark, el('span', { class: 'chat-line-words' }, words));
  const branch = branchWords(chat);
  const held = new Set(chat.tags || []);
  const tags = rowTags === 'off' ? [] : (poly.state.settings?.tags || []).filter(tag => held.has(tag.id));
  return el('span', { class: 'chat-line' }, chatMark(chat),
    owner ? part('chat-line-project', owner.name, emojiOf(owner)) : null,
    waits ? part('chat-line-wait', PHONE_WAITS[waits.waitingFor] || (waits.waitingFor ? 'Needs you' : waits.terminalWaiting?.kind === 'error' ? 'Terminal error' : 'Terminal waiting')) : branch ? part('chat-line-branch', branch) : null,
    nextRunPart(chat), machinePart(owner), prMark(chat.pr), planCountMark(chat), remoteMark(chat),
    tags.length ? (rowTags === 'full' ? tagChips(chat.tags) : el('span', { class: 'chat-tags-compact' }, ...tags.map(tag => tagDot(tag, { title: true })))) : null);
}
// Folded group summary badge: its most urgent chat's state, in Activity's order.
// Includes pinned chats when shown inside folders, and active/waiting side chats whether Working side chats is on or off.
function foldedState(project) { return foldedOf([...(project.chats || []), ...(project.chats || []).flatMap(chat => standingSides(chat))], includePinnedInProject()); }
function foldedOf(all, pinnedToo = includePinnedInProject()) {
  const chats = all.filter(chat => listed(chat) && (pinnedToo || !chat.pinned));
  const [first] = chats.map(chat => [activityRank(chat), chat]).sort((a, b) => a[0] - b[0] || (a[0] === 0 ? oldestWaiting(a[1], b[1]) : 0));
  if (!first || first[0] > 3) return null;
  if (first[0] < 2) return stateNode(first[1]);
  return first[0] === 2 ? el('span', { class: 'unread-dot', title: 'Unread' }) : el('span', { class: 'spinner', title: 'Working' });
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
    notConnected(project) ? null : toolButton('plus', `New chat in ${project.name}`, () => poly.newChat(project.id, { reveal: false, focus: true }), { disabled: project.available === false }),
    toolButton('more', 'More', event => projectMenu(event.currentTarget, project.id), { aria: `${project.name} options` }));
}
// `pinned`: the row of a pinned folder in Pinned, keyed apart from its row in the list (`data-pinned-folder`), which "Also
// show in list" keeps too.
function projectRow(project, { pinned = false } = {}) {
  const chats = sortedChats(project);
  const open = isOpen(project) || Boolean(filtering() && chats.length);
  const missing = project.available === false;
  const remote = Boolean(project.connection);
  const machine = remote ? machineName(project.connection) : '';
  const connection = connectionOf(project.connection);
  const away = notConnected(project);
  const location = remote ? `${machine}:${project.path}` : missing ? 'This project folder was deleted or moved' : project.path;
  const counted = project.chats || [];
  const title = `${location}\n${counted.length} chats · ${counted.filter(chat => kindOf(chat) === 'running').length} working · ${counted.filter(chat => unread.has(chat.id)).length} unread · ${counted.filter(chatWaits).length} need you`;
  // Highlight the active project's folder icon (`current`, updated by onRoute).
  const current = project.id === poly.state.project?.id;
  const named = remote && (pinned || group !== 'connection');
  const second = named && away && connection ? machineLine(connection, { withWhy: false }) : null;
  // Show General's default folder (`~` or configured `projectlessFolder` basename) with full path on hover.
  const generalHint = project.standalone && !remote
    ? (poly.state.settings?.projectlessFolder ? baseName(poly.state.settings.projectlessFolder) : '~')
    : null;
  const first = [el('span', { class: 'project-icon', onmousedown: event => { if (event.button === 0) event.preventDefault(); } }, missing && !remote ? icon('warning') : project.standalone ? icon('chat') : projectMark(project), icon('chevron-right')),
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
    dataset: { [pinned ? 'pinnedFolder' : 'project']: project.id, nav: '' },
  }, second ? [el('span', { class: 'row-main' }, first), second] : first);
}
const showMoreRow = key => el('button', { type: 'button', class: 'side-row show-more', tabIndex: -1, dataset: { more: key, nav: '' } }, expanded.has(key) ? 'Show less' : 'Show more');
// Build a chat row adapted for its container: flat List includes project name; Worktrees omits tree line (heading names
// it); Pinned uses Compact (1-line) or Tall (2-line) style; regular rows show quiet pin mark when duplicated.
const listRow = (chat, { inPinned = false, hideProject = false } = {}) => (inPinned
  ? chatRow(chat, { project: !hideProject, inPinned: true, grouped: hideProject })
  : chatRow(chat, { project: (inOneList() || isActivityOn()) && !hideProject, line: group === 'worktree' && !isActivityOn() ? false : rowWorktree }));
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
const sideShown = side => inFront() && Boolean(poly.tabs?.isShown?.(sideTab(side)));
// A pinned side chat renders in Pinned (`pinnedChats`), so show it nested under its parent only when pinned chats also
// appear inside project folders — never nested inside Pinned itself (avoiding duplicates in Pinned's manual order).
const standingSides = (chat, inPinned = false) => {
  if (!showWorkingSides) return [];
  const project = shell.projectById(chat.project);
  return sidesFor(project).filter(side => side.sideParent === chat.id && !side.archived && (ownKind(side) || unread.has(side.id))
    && (!side.pinned || isActivityOn() || (!inPinned && includePinnedInProject())));
};
// Under a filter, a chat stands where one of its side chats that stands matches, so that Activity or a tag finds it.
const matchesHere = chat => matches(chat) || (showWorkingSides && filtering() && standingSides(chat).some(matches));
function openSide(side, { reveal = false } = {}) {
  Promise.resolve(poly.openChat(side.sideParent, { reveal }))
    .then(() => poly.background?.open?.({ kind: 'side', id: side.id, agent: side.agent, title: side.title })).catch(shell.fail);
}
const sideMenu = (anchor, side) => import('./projects.js').then(module => module.sideChatMenu(anchor, side.id, side.sideParent)).catch(shell.fail);
const sideRows = (chat, inPinned = false) => standingSides(chat, inPinned).filter(side => !filtering() || matches(side)).map(side => chatRow(side, { line: false }));
function openLiveSubagent(chat, sub) {
  sub = rowChat(chat.id)?.liveSubagents?.find(item => item.id === sub.id) || sub;
  Promise.resolve(poly.openChat(chat.id, { reveal: false }))
    .then(() => poly.background?.open?.({ kind: 'agent', id: sub.id, agent: sub.agent, title: sub.title, state: sub.state }))
    .catch(shell.fail);
}
// Live cross-harness sub-agents nested under their parent chat row so spawned agents from another CLI stay visible.
const liveSubagentRows = chat => (chat.liveSubagents || []).map(sub => {
  const title = sub.title || 'Sub-agent';
  const waiting = sub.state === 'waiting';
  const tip = `${title}\n${waiting ? 'Needs you' : 'Working'} · sub-agent of ${chat.title || 'New chat'}`;
  const state = waiting
    ? el('span', { class: 'chat-state', dataset: { tone: 'warn' }, title: 'Needs you' }, icon('approval'), el('span', null, 'Needs you'))
    : el('span', { class: 'chat-state', dataset: { tone: 'work' }, title: 'Working' }, el('span', { class: 'spinner' }), el('span', { class: 'sr-only' }, 'Working'));
  return el('div', {
    class: 'side-row chat-row side-chat-row subagent-row',
    role: 'treeitem', tabIndex: -1, 'aria-selected': 'false', title: tip, draggable: 'false',
    dataset: { subagent: sub.id, parent: chat.id, nav: '' },
    onclick: () => { if (selection.size) { selection.clear(); render(); } openLiveSubagent(chat, sub); },
  }, chatMark({ agent: sub.agent }, false, { mode: agentMarks === 'tag' ? 'logo' : agentMarks }),
  el('span', { class: 'chat-main' },
    el('span', { class: 'chat-title' }, title),
    el('span', { class: 'row-gap' }),
    el('span', { class: 'row-end' }, state)));
});
// A chat's row and, under it, its working side chats and live cross-harness sub-agents.
const rowsOf = (chat, options = {}) => [listRow(chat, options), ...sideRows(chat, Boolean(options.inPinned)), ...liveSubagentRows(chat)];
// A row drawn again in its place, as its place draws it: a folder's, Pinned's own (under a project's heading or alone), or
// the list's.
const rowAgain = (row, chat) => listRow(chat, { inPinned: Boolean(row.closest('.pinned-group')) && !row.closest('.pinned-folder'), hideProject: Boolean(row.closest('.pinned-project-group, .pinned-folder')) });
// Worktree header row (Orca-style): branch icon, tree name, "Primary" badge for the main checkout, active highlight,
// and `+` / `⋯` hover actions. Clicking opens the tree's newest chat or starts a new chat there if empty.
const headOf = folder => `${folder.key}\u0000${folder.words}`;
async function newChatIn(project, folder) {
  try {
    const summary = await poly.post('/api/chats/new-in', { project: project.id, folder: folder.key });
    shell.applySummary(summary);
    await poly.openChat(summary.id, { reveal: false, focus: true });
  } catch (error) { shell.fail(error); }
}
const openTreeKey = () => {
  const chat = shell.chatSummary(poly.state.chatId);
  const project = chat && shell.projectById(chat.project);
  return project ? `${project.id}\u0000${treeOf(chat, project).root}` : null;
};
function treeRow(project, folder) {
  // The tree as it is when a button is pressed: the row stands while it reads the same (`STANDS`).
  const now = event => treeAt(event.currentTarget.closest('.tree-row')) || { project, folder };
  const key = `${project.id}\u0000${folder.key}`;
  const off = project.available === false || notConnected(project);
  return el('div', {
    class: `side-row tree-row${key === openTreeKey() ? ' current' : ''}`, role: 'treeitem', tabIndex: -1, title: folder.key,
    dataset: { tree: key, of: project.id, root: folder.key, nav: '' },
  }, el('span', { class: 'tree-icon' }, icon('branch')),
  el('span', { class: 'side-label worktree-words' }, folder.words),
  folder.tree.primary ? el('span', { class: 'worktree-primary' }, 'Primary') : null,
  el('span', { class: 'row-gap' }),
  el('span', { class: 'row-tools' }, toolButton('plus', `New chat in ${folder.words}`, event => { const at = now(event); newChatIn(at.project, at.folder); }, { disabled: off }),
    toolButton('more', 'More', event => { const at = now(event); treeMenu(event.currentTarget, at.project, at.folder); }, { aria: `${folder.words} options` })));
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
    ...(poly.offers('open') ? [{ label: 'Reveal in Finder', disabled: Boolean(away), title: away, run: () => Promise.resolve(poly.open('finder', { path: folder.key })).catch(shell.fail) }] : []),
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
  if (latest) poly.openChat(latest.id, { reveal: false, focus: true });
  else if (project.available !== false && !notConnected(project)) newChatIn(project, folder);
}
// Its rows carry the project (`data-in-tag`, as a tag's group's do) in Pinned, where a chat pinned too has its own row.
function drawFolder({ project, trees, shown, more }, pinned = false) {
  const box = el('div', { class: `${pinned ? 'pinned-folder' : 'project'}${notConnected(project) ? ' away' : ''}`, role: 'group', 'aria-label': project.name, dataset: { [pinned ? 'folder' : 'id']: project.id } },
    projectRow(project, { pinned }));
  const rows = chat => rowsOf(chat, { hideProject: true });
  if (trees) box.append(...trees.map(tree => el('div', { class: 'worktree-group', role: 'group', 'aria-label': tree.words }, treeRow(project, tree), tree.chats.map(rows), tree.more ? showMoreRow(tree.more) : null)));
  else box.append(...shown.flatMap(rows), ...(more ? [showMoreRow(more)] : []));
  if (pinned) for (const row of box.querySelectorAll('.chat-row')) row.dataset.inTag = project.id;
  return box;
}
const folderHeads = folder => (folder.trees || []).map(headOf);
function projectGroup(project) {
  const folder = folderOf(project);
  const box = drawFolder(folder);
  drawGroup(project.id, { group: box, ids: folder.shown.map(chat => chat.id), heads: folderHeads(folder) });
  return box;
}
// Flat "List" view: all listed chats across projects, showing project name on line 2, capped at 10 with Show more.
function oneList() {
  const chats = allChats();
  const shown = chats.slice(0, limitOf(LIST));
  // Activity's headings, each over the first chat of its kind; in the phone's Status, Recent over the rest.
  const rankOf = isActivityOn() ? rowRank : group === 'status' ? statusRank : null;
  const headed = rankOf ? shown.flatMap((chat, at) => {
    const rank = rankOf(chat);
    if (at && rankOf(shown[at - 1]) === rank) return rowsOf(chat);
    const kind = ACTIVITY[rank] || 'recent';
    return [el('div', { class: 'side-row activity-heading', dataset: { heading: kind } }, el('span', { class: 'side-label' }, STATES.find(([value]) => value === kind)?.[1] || 'Recent'),
      el('span', { class: 'section-count' }, String(shown.filter(item => rankOf(item) === rank).length))), ...rowsOf(chat)];
  }) : null;
  const node = el('div', { class: 'project one-list', role: 'group' }, headed || shown.flatMap(chat => rowsOf(chat)),
    chats.length > LIMIT && !filtering() && group !== 'status' ? showMoreRow(LIST) : null);
  drawGroup(LIST, { group: node, ids: shown.map(chat => chat.id), heads: statusHeads(shown) });
  return chats.length ? node : null;
}
// Pinned section rendered directly under the anchored filters/view controls, obeying active filters, collapsible via
// `pinned-folded`, and supporting Manual or Most recent order (flat or grouped by project).
function togglePinnedFold() {
  pinnedFolded = !pinnedFolded;
  poly.store.set('pinned-folded', pinnedFolded);
  render();
}
const SVG_NS = 'http://www.w3.org/2000/svg';
function gripMark() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 6 12');
  svg.setAttribute('width', '6');
  svg.setAttribute('height', '12');
  svg.setAttribute('aria-hidden', 'true');
  for (const cy of [2, 6, 10]) {
    for (const cx of [1.5, 4.5]) {
      const dot = document.createElementNS(SVG_NS, 'circle');
      dot.setAttribute('cx', String(cx));
      dot.setAttribute('cy', String(cy));
      dot.setAttribute('r', '1');
      dot.setAttribute('fill', 'currentColor');
      svg.append(dot);
    }
  }
  return el('span', { class: 'pinned-project-grip', 'aria-hidden': 'true' }, svg);
}
// Per-project heading inside grouped Pinned: draggable & keyboard-reorderable, with project icon/emoji/name, remote
// host badge/menu, hover tools, and right-click project menu.
function pinnedProjectGroup(projectId, items) {
  const project = shell.projectById(projectId);
  const remote = project?.connection || null;
  return el('div', { class: 'pinned-project-group', role: 'group', 'aria-label': project?.name || 'Project', dataset: { pinnedProject: projectId } },
    el('div', {
      class: 'side-row pinned-project-label',
      role: 'treeitem',
      tabIndex: -1,
      draggable: 'true',
      title: project ? (remote ? `${machineName(remote)}:${project.path}` : project.path) : null,
      dataset: { nav: '', pinnedProjectHead: projectId, ...(project ? { projectLabel: projectId } : {}) },
    },
    gripMark(),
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
// A tag's heading inside Pinned by tag, built as a project's: its colour dot (the untagged's hollow) and its name. Never
// dragged: the groups stand in the tags' order, changed in Manage tags…, which its right-click opens. Its rows carry its
// tag (`data-in-tag`), so that each row of a chat under two tags is found again as itself.
function pinnedTagGroup({ tag, chats }) {
  const rows = chats.flatMap(chat => rowsOf(chat, { inPinned: true }));
  for (const row of rows) row.dataset.inTag = tag.id;
  return el('div', { class: 'pinned-tag-group', role: 'group', 'aria-label': tag.name, dataset: { pinnedTag: tag.id } },
    el('div', { class: 'side-row pinned-project-label pinned-tag-label', role: 'treeitem', tabIndex: -1, title: tag.name, dataset: { nav: '', pinnedTagHead: tag.id } },
      el('span', { class: 'pinned-tag-mark' }, tag.id === NO_TAG ? el('span', { class: 'tag-dot tag-none' }) : tagDot(tag, { title: false })),
      el('span', { class: 'pinned-project-name' }, tag.name)),
    rows);
}
// Pinned's ids and trees as drawn, in the page's order; by tag, each row's group and its own.
const pinnedIds = ({ folders, groups, chats }) => [...(groups ? groups.flatMap(entry => entry.chats.map(chat => `${entry.tag.id}\u0000${chat.id}`)) : chats.map(chat => chat.id)), ...folders.flatMap(folder => folder.shown.map(chat => chat.id))];
const pinnedHeads = ({ folders }) => folders.flatMap(folder => [folder.project.id, ...folderHeads(folder)]);
function pinnedGroup(inputs) {
  const contents = pinnedContents();
  const { folders, groups, chats } = contents;
  if (!chats.length && !folders.length) return null;
  const folded = !filtering() && pinnedFolded;
  const body = [];
  const add = (projectId, ...nodes) => { for (const node of nodes) drawnFrom.set(node, inputs.get(projectId)); body.push(...nodes); };
  if (!folded) {
    if (groups) {
      // A tag's group is drawn from each project with a chat in it.
      for (const entry of groups) {
        const node = pinnedTagGroup(entry);
        drawnFrom.set(node, [...new Set(entry.chats.map(chat => chat.project))].flatMap(id => [id, ...inputs.get(id)]));
        body.push(node);
      }
    } else if (pinnedLayout === 'project') {
      const byProject = new Map();
      for (const chat of chats) {
        if (!byProject.has(chat.project)) byProject.set(chat.project, []);
        byProject.get(chat.project).push(chat);
      }
      for (const [projectId, items] of byProject) add(projectId, pinnedProjectGroup(projectId, items));
    } else {
      for (const chat of chats) add(chat.project, ...rowsOf(chat, { inPinned: true }));
    }
    for (const folder of folders) add(folder.project.id, drawFolder(folder, true));
  }
  // Pinned section heading (visually distinct from project rows): click folds/unfolds, ⋯ and right-click open Pinned
  // options, and when folded shows the highest-priority state badge across everything in it alongside its count of
  // folders and chats.
  const count = folders.length + chats.length;
  const within = [...chats, ...folders.flatMap(folder => [...folder.chats, ...folder.chats.flatMap(chat => standingSides(chat))])];
  const headBtn = el('div', {
    class: 'side-row pinned-heading',
    role: 'button', tabIndex: -1,
    'aria-expanded': String(!folded),
    title: folded ? `Expand ${folders.length ? 'Pinned' : 'Pinned chats'} (${count})` : `Collapse ${folders.length ? 'Pinned' : 'Pinned chats'}`,
    dataset: { nav: '', pinnedHead: '' },
  }, el('span', { class: 'pinned-heading-label' }, 'Pinned'), el('span', { class: 'pinned-fold' }, icon('chevron-down')),
  el('span', { class: 'row-gap' }),
  el('span', { class: 'row-end' }, folded ? [foldedOf(within, true), el('span', { class: 'section-count' }, String(count))] : null),
  el('span', { class: 'row-tools' }, toolButton('more', 'Pinned options', event => poly.ui.menu(event.currentTarget, pinnedItems()))));
  const node = el('div', { class: `pinned-group${folded ? ' folded' : ''}`, role: 'group', 'aria-label': 'Pinned' }, headBtn, ...body);
  drawGroup(PINNED, { group: node, ids: folded ? [] : pinnedIds(contents), heads: folded ? [] : pinnedHeads(contents) });
  return node;
}
function activeFilterSummary() {
  const names = [];
  if (query) names.push(`“${query}”`);
  if (isActivityOn()) names.push('Active');
  else {
    for (const [value, label] of STATES) if (filters.states.has(value)) names.push(label);
  }
  for (const id of filters.agents) {
    const agent = (poly.state.agents || []).find(item => item.id === id);
    names.push(agent?.name || id);
  }
  for (const tag of poly.state.settings?.tags || []) if (filters.tags.has(tag.id)) names.push(tag.name);
  if (filters.tags.has(NO_TAG)) names.push('Untagged');
  if (generalOnly) names.push('General only');
  return names;
}
function noMatch() {
  const names = activeFilterSummary();
  const text = names.length ? `No chats match ${names.join(' · ')}` : 'No chats match the filters';
  return el('div', { class: 'side-empty side-empty-filter' },
    el('p', { class: 'side-empty-words' }, text),
    el('button', { type: 'button', class: 'btn btn-primary side-empty-clear', onclick: () => clearFilters() }, 'Clear filters'));
}
// ---- Machines view ---------------------------------------------------------------------------------------------------
// Collapsible host header rows (modeled on Orca's `HostSectionHeader.tsx` and VS Code's Remote Explorer): server glyph
// with status corner badge (`connectionMark`), host name, inline state and primary action (Connect / Retry) when not
// connected, failure details on a second line, hover actions (+ Add folder, Settings, ⋯ menu), and persisted fold state.
// Lists all configured hosts even with zero projects so a newly added host can receive its first folder directly.
const LOCAL = '\u0000local';
// The keys of a machine's row and of the unreadable chats among the groups drawn (`keepGroup`).
const MACHINE = '\u0000machine:';
const UNREADABLE = '\u0000unreadable';
const RESTART_CUT = '\u0000restart-cut';
const ALERTS_OFF = '\u0000alerts-off';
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
  const folded = !filtering() && foldedMachines.has(key);
  const name = id ? machineName(id) : 'This Mac';
  // Connected says nothing in words, its green mark says it, as Orca's host header keeps healthy silent
  // (`HostSectionHeader.tsx` `HostHeaderHealthIcon`: "only surface states needing attention").
  const state = status && (status.state !== 'connected' || status.silent) ? machineState(status) : null;
  const act = actLabel(status);
  const local = !id;
  const add = local ? () => poly.commands.run('project.add') : () => poly.commands.run(`connection.add-folder:${id}`);
  const menu = event => (local ? poly.ui.menu(event, [...machineAddItems(null), '-', { label: 'Import Projects…', run: () => importProjects() }]) : machineMenu(event, id));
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
      // + opens a folder where one can be added now (this Mac, a Connected machine), in one click; the menu keeps Open
      // Folder… with why it waits.
      local || status?.state === 'connected' ? toolButton('plus', local ? 'Open Folder…' : `Open Folder on ${name}…`, add) : null,
      // Settings gear opens Settings › Connections focused on this host, alongside the ⋯ menu.
      local ? null : toolButton('settings', `Edit ${name} connection`, () => poly.settings.open('connections', `connection:${id}`)),
      toolButton('more', 'More', event => menu(event.currentTarget), { aria: `${name} options` }))),
  state?.why ? machineLine(status, { withAct: false }) : null);
}
// Each machine's section is kept from one drawing to the next, as the list's groups are; its row and its projects' groups
// are kept while unchanged (`keepGroup`) and put in place with the list's own (`placing`, `render`).
let sections = new Map();
let sectionsNext = null;
let placing = [];
function connectionGroups(projects, shared) {
  const groups = new Map([['', []], ...(filtering() ? [] : (poly.state.connections || []).map(connection => [connection.id, []]))]);
  for (const project of projects) {
    const id = project.connection || '';
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id).push(project);
  }
  const order = ['', ...(poly.state.connections || []).map(connection => connection.id)];
  return [...groups].filter(([id, list]) => id || list.length || !filtering()).sort(([a], [b]) => order.indexOf(a) - order.indexOf(b)).map(([id, list]) => {
    const key = id || LOCAL;
    const title = id ? machineName(id) : 'This Mac';
    const folded = !filtering() && foldedMachines.has(key);
    const section = sections.get(key) || el('section', { class: 'connection-group', role: 'group', dataset: { machine: key } });
    if (section.getAttribute('aria-label') !== title) section.setAttribute('aria-label', title);
    sectionsNext?.set(key, section);
    // A folded machine's row shows the first state of its chats (`foldedOf`), so it is drawn from them too.
    const row = keepGroup(`${MACHINE}${key}`, [shared, folded, ...(folded ? list.flatMap(project => projectInputs(project, '')) : [])], () => machineRow(id || null, list));
    placing.push([section, [row, ...(folded ? [] : list.map(project => keptProject(project, shared)))]]);
    return section;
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
    subagent: row.dataset.subagent || null,
    parent: row.dataset.parent || null,
    project: row.dataset.project || null,
    pinnedFolder: row.dataset.pinnedFolder || null,
    pinnedProjectHead: row.dataset.pinnedProjectHead || null,
    pinnedTagHead: row.dataset.pinnedTagHead ?? null,
    inTag: row.dataset.inTag ?? null,
    pinnedHead: 'pinnedHead' in row.dataset,
    inPinned: Boolean(row.closest('.pinned-group')),
    projectId: row.closest('.project[data-id]')?.dataset.id || null,
  };
}
// What every group is drawn from alike: the view, the sort, the filters, the display options, the tags, the machines and
// the agents (their names and marks), the key shown in Archive's tooltip, the selection, and the day (a next run's words).
// Folds, a group's Show more, its manual order, Pinned's own options and order are its own inputs (`projectInputs`,
// `pinnedInputs`).
function sharedInputs() {
  return JSON.stringify([group, sort, rowWorktree, pinnedStyle, pinnedLayout, pinnedOrder, pinnedProject, pinnedTime,
    showPinnedInProjects, rowTags, showWorkingSides, agentMarks, showEmptyTrees, query, tagMatch, generalOnly, [...filters.tags], [...filters.agents], poly.prompts?.enabled?.('continue') !== false,
    [...filters.states], [...selection], poly.state.settings?.tags || [], poly.state.settings?.projectlessFolder || '',
    poly.state.connections || [], (poly.state.agents || []).map(agent => [agent.id, agent.name]), keyOf('chat.archive'), new Date().toDateString()]);
}
// A chat's summary and a project as each came from the engine, by their text, made once for each (an event or a read of
// the list gives new ones); a project's own text leaves out its chats, which are inputs one by one.
const texts = new WeakMap();
function textOf(item, own = false) {
  let text = texts.get(item);
  if (text === undefined) {
    if (own) { const { chats, sides, ...rest } = item; text = JSON.stringify(rest); }
    else text = JSON.stringify(item);
    texts.set(item, text);
  }
  return text;
}
// What a project's group is drawn from besides the shared inputs: the project; its chats and side chats; which of them are
// unread; whether it is open, is the open project, holds the open chat; its Show more and manual order; and in Worktrees
// its working trees and the open one (read as `projectGroup` reads them, `treesOf`).
function projectInputs(project, shared) {
  const chats = chatsFor(project);
  const sides = sidesFor(project);
  const own = key => key === project.id || key.startsWith(`${project.id}\u0000`);
  const parts = [shared, textOf(project, true), isOpen(project), project.id === poly.state.project?.id,
    shell.chatSummary(poly.state.chatId)?.project === project.id ? poly.state.chatId : null,
    [...chats, ...sides].filter(chat => unread.has(chat.id)).map(chat => chat.id).join(' '), [...expanded].filter(own).join(' '),
    JSON.stringify(manual[project.id] ?? null), chats.some(chat => chat.pinned) ? JSON.stringify([manual[PINNED] ?? null, manual[OLD_PINNED] ?? null]) : null];
  if (byTrees(project) && isOpen(project) && !filtering()) {
    const tree = openTreeKey();
    parts.push(JSON.stringify(treesOf(project)), tree && own(tree) ? tree : null);
  }
  parts.push(chats.length, ...chats.map(chat => textOf(chat)), ...sides.map(side => textOf(side)));
  return parts;
}
// Pinned is drawn from the projects pinned or holding a pin (each as its group is, `projectInputs`: put in `each` by the
// project's id), the projects' order, and its own fold and orders (by tag, each tag's).
function pinnedInputs(shared, each) {
  const pins = JSON.stringify([manual[PINNED] ?? null, manual[OLD_PINNED] ?? null, Object.entries(manual).filter(([key]) => key.startsWith(TAG_ORDER))]);
  const parts = [shared, pinnedFolded, pins, JSON.stringify(pinnedProjectOrder), shell.ordered(poly.state.projects).map(project => project.id).join(' ')];
  for (const project of poly.state.projects) {
    if (!project.pinned && !chatsFor(project).some(chat => chat.pinned) && !sidesFor(project).some(side => side.pinned)) continue;
    const own = projectInputs(project, '');
    each.set(project.id, [shared, pins, ...own]);
    parts.push(...own);
  }
  return parts;
}
// What each part of Pinned (a folder, a project's group, a chat's rows) was drawn from: its project's inputs. While they
// are the same the part stays in the page as it is (`settle`), as a project's own group does in the list (`keepGroup`):
// a chat at work in one pinned project never takes the rows of another from under the pointer or the keys.
const drawnFrom = new WeakMap();
const keptProject = (project, shared) => keepGroup(project.id, projectInputs(project, shared), () => projectGroup(project));
// Ages move on with the clock, not with a summary: a group kept is given its rows' ages again at most every 15 s.
const ageStamp = () => Math.floor(Date.now() / 15000);
function refreshAges(root) {
  for (const node of root.querySelectorAll('.chat-row .age')) {
    const chat = rowChat(node.closest('.chat-row').dataset.chat);
    const text = chat ? age(node.dataset.since || chat.updatedAt) : null;
    if (text !== null && node.textContent !== text) node.textContent = text;
  }
}
// A group drawn before, kept where its inputs are the same and nothing changed it in place since; else drawn again.
function keepGroup(key, inputs, build) {
  const old = kept.get(key);
  let entry;
  if (old && !old.changed && same(old.inputs, inputs)) {
    entry = old;
    for (const [at, drawnEntry] of entry.entries) drawn.set(at, drawnEntry);
    building?.push(...entry.entries);
    if (entry.node && entry.stamp !== ageStamp()) { refreshAges(entry.node); entry.stamp = ageStamp(); }
  } else {
    const outer = building;
    building = [];
    let node = build();
    // Drawn again while the one before is in the page: that one stays, and takes the new rows in (`settle`, at `render`'s end).
    if (node && old?.node?.isConnected && settles(old.node, node)) {
      settling.push([old.node, node]);
      const mine = building.find(([at]) => at === key)?.[1];
      if (mine) mine.group = old.node;
      node = old.node;
    }
    entry = { node, inputs, entries: building, stamp: ageStamp(), changed: false };
    building = outer;
    building?.push(...entry.entries);
    if (node) groupKey.set(node, key);
  }
  (keeping || kept).set(key, entry);
  return entry.node;
}
// A group changed in place (a row patched, a reorder's move) is drawn again at the next render, with every group it is in.
function markChanged(node) {
  for (let at = node; at && at !== list; at = at.parentElement) {
    drawnFrom.delete(at);
    const entry = kept.get(groupKey.get(at));
    if (entry?.node === at) entry.changed = true;
  }
}
// The rows a redraw leaves standing where they read the same: what their own buttons act on is in the row itself (its
// chat's or project's id, a list's key), so a row that reads the same acts the same; a side chat's, a sub-agent's and a
// working tree's buttons read it again as they act (`rowChat`, `treeAt`).
const STANDS = '.project-row, .chat-row, .tree-row, .show-more, .pinned-heading, .pinned-project-label';
// A pinned folder, a project's or a tag's group within Pinned, and a working tree's group within a project or a pinned
// folder, stand as groups: kept, and their rows settled into them as their group's are (`settle`), so that a row in one
// stays there with its hover; each group's rows are keyed within it alone.
const NESTS = '.pinned-folder, .pinned-project-group, .pinned-tag-group, .worktree-group';
const standKey = node => (node.matches(STANDS) ? [...ROW_KEYS, 'parent'].map(key => (key in node.dataset ? `${key}\u0000${node.dataset[key]}` : '')).join('')
  : node.matches('.pinned-project-group') ? `group\u0000${node.dataset.pinnedProject}`
  : node.matches('.pinned-tag-group') ? `tag\u0000${node.dataset.pinnedTag}`
  : node.matches('.pinned-folder') ? `folder\u0000${node.dataset.folder}`
  : node.matches('.worktree-group') ? `worktree\u0000${node.querySelector(':scope > .tree-row')?.dataset.tree ?? ''}` : null);
const settles = (old, fresh) => ['project', 'pinned-group'].some(kind => old.classList.contains(kind) && fresh.classList.contains(kind));
// Groups drawn again by `render` (`keepGroup`), each with the one in the page it goes into, as the list is put in order.
let settling = [];
// Whether a row in the page reads as the one just drawn for it. Its tooltip's words alone (a folder's counts) are brought to
// now in place, never a reason to replace the row under the pointer; one picked up by the keyboard stays so in the new row.
function reads(old, fresh) {
  if (old === picked) fresh.classList.add('picked');
  const same = untipped(() => { if (fresh.title && old.title !== fresh.title) old.title = fresh.title; return old.isEqualNode(fresh); });
  if (!same && old === picked) picked = fresh;
  return same;
}
// A group drawn again (`fresh`) goes into the one in the page (`old`) row by row: a row that stands there the same is
// left as it is, with its hover, its focus and a press under way (a row taken out and put back loses all three); the
// others come in, go out or move (`place`). Every summary of a working chat draws its group's rows again, and its
// project's row with them: replaced whole each time, a row lost its hover tools under the pointer and a click its release.
function settle(old, fresh) {
  const moving = picked && unitOf(picked)?.parentElement === old;
  const twins = new Map(), stoodFor = new Map();
  for (const node of old.children) { const key = standKey(node); if (key) twins.set(key, node); }
  const wanted = [...fresh.children].map(node => {
    const twin = twins.get(standKey(node));
    if (!twin) return node;
    const from = drawnFrom.get(node);
    if (from && same(from, drawnFrom.get(twin) || [])) { refreshAges(twin); return twin; }
    if (from) drawnFrom.set(twin, from);
    if (twin.matches(NESTS)) { settle(twin, node); return twin; }
    node.tabIndex = twin.tabIndex;
    if (reads(twin, node)) return twin;
    stoodFor.set(node, twin);
    return node;
  });
  for (const name of old.getAttributeNames()) if (!fresh.hasAttribute(name)) old.removeAttribute(name);
  for (const name of fresh.getAttributeNames()) if (old.getAttribute(name) !== fresh.getAttribute(name)) old.setAttribute(name, fresh.getAttribute(name));
  // Rows among which one is being moved by the keyboard keep the order it has given them, till it is dropped (`drop`).
  if (moving && wanted.length === old.childElementCount && wanted.every(node => node.parentElement === old || stoodFor.has(node))) {
    for (const node of wanted) stoodFor.get(node)?.replaceWith(node);
    return;
  }
  place({ parent: old, wanted, how: 'some' });
}
// How `wanted` is put in `parent`: not at all where it stands so already; one node at a time where a few groups come or
// go, moving only what is out of place, so that a node already where it belongs is left as it is (taken out and put back,
// it would be laid out again and lose its hover and focus); at once where many do. In WebKit, with 50 projects open, a
// group takes about 1 ms to put in and 2 ms to take out one by one, and the whole list 11 ms to replace at once and 21 ms
// to lay out again. Replacing the list is cheaper past 16 groups in and out.
function placement(parent, wanted) {
  const current = [...parent.children].filter(node => !node.classList.contains('drop-line'));
  if (current.length === wanted.length && current.every((node, at) => node === wanted[at])) return { parent, wanted, how: null };
  const held = new Set(wanted);
  const here = new Set(current);
  const bulk = current.filter(node => !held.has(node)).length + wanted.filter(node => !here.has(node)).length > 16;
  return { parent, wanted, how: bulk ? 'all' : 'some' };
}
// Puts what `placement` planned in the page; drop lines stay. One node at a time, the new goes in before what is no longer
// wanted goes out.
function place({ parent, wanted, how }) {
  if (!how) return;
  if (how === 'all') { parent.replaceChildren(...wanted, ...[...parent.children].filter(node => node.classList.contains('drop-line'))); return; }
  const held = new Set(wanted);
  const passed = node => node && (!held.has(node) || node.classList.contains('drop-line'));
  const after = node => { let next = node.nextElementSibling; while (passed(next)) next = next.nextElementSibling; return next; };
  let at = parent.firstElementChild;
  for (const node of wanted) {
    while (passed(at)) at = at.nextElementSibling;
    if (at === node) { at = after(at); continue; }
    // `at` belongs further down: it stays, and is moved there when its turn comes.
    if (at && after(at) === node) { at = after(node); continue; }
    parent.insertBefore(node, at);
  }
  for (const node of [...parent.children]) if (!held.has(node) && !node.classList.contains('drop-line')) node.remove();
}
// One minimal anchor compensator shared by `render`, `redrawGroup`, and `replaceRow`: before a DOM update while
// scrolled down (`scrollTop > 0`), note the first rows inside the viewport starting strictly below any partially
// clipped top-edge row (falling back to the first intersecting row if none starts inside). After the update, if the
// anchor moved and native `overflow-anchor` did not already compensate, adjust with `scrollBy({ behavior: 'instant' })`.
// Positions use layout (`offsetTop`) so FLIP glides (`startFlip`) are never misread as scroll shifts.
const ROW_KEYS = ['chat', 'subagent', 'project', 'pinnedFolder', 'tree', 'pinnedProjectHead', 'pinnedTagHead', 'pinnedHead', 'machine', 'more'];
const inTagOf = row => row.dataset.inTag ?? null;
function topOf(node) {
  let top = 0;
  for (let at = node; at && at !== list; at = at.offsetParent) top += at.offsetTop;
  return top;
}
function noteView() {
  const top = list.scrollTop;
  if (top <= 0) return { top: 0, anchors: [] };
  const rows = [...list.querySelectorAll('[data-nav]')];
  let first = 0;
  for (let high = rows.length; first < high;) {
    const mid = (first + high) >> 1;
    if (topOf(rows[mid]) + rows[mid].offsetHeight <= top + 0.5) first = mid + 1; else high = mid;
  }
  const end = top + list.clientHeight;
  const full = [];
  let fallback = null;
  for (let at = first; at < rows.length && full.length < 8; at++) {
    const row = rows[at];
    const y = topOf(row);
    if (y >= end) break;
    const key = ROW_KEYS.find(name => name in row.dataset) || null;
    const entry = { row, offset: y - top, key, id: key ? row.dataset[key] : null, pinned: Boolean(row.closest('.pinned-group')), inTag: inTagOf(row) };
    if (y >= top - 0.5) full.push(entry);
    else if (!fallback) fallback = entry;
  }
  return { top, anchors: full.length ? full : fallback ? [fallback] : [] };
}
function resolveAnchor(anchor) {
  if (list.contains(anchor.row)) return anchor.row;
  if (!anchor.key) return null;
  const attr = anchor.key.replace(/[A-Z]/g, letter => `-${letter.toLowerCase()}`);
  for (const other of list.querySelectorAll(`[data-nav][data-${attr}="${CSS.escape(anchor.id)}"]`)) {
    if (Boolean(other.closest('.pinned-group')) === anchor.pinned && inTagOf(other) === anchor.inTag) return other;
  }
  return null;
}
function anchorDelta(anchors) {
  const deltas = [];
  for (const anchor of anchors) {
    const now = resolveAnchor(anchor);
    if (!now) continue;
    const delta = (topOf(now) - list.scrollTop) - anchor.offset;
    if (deltas.length === 0 && Math.abs(delta) < 1) return 0;
    deltas.push(delta);
  }
  if (!deltas.length) return null;
  if (deltas.length === 1) return deltas[0];
  const match = deltas.find((d, i) => deltas.some((o, j) => j !== i && Math.abs(o - d) < 2));
  return match ?? deltas[0];
}
function steady(change, from = null) {
  const snap = from || noteView();
  change();
  if (!snap.anchors.length) return;
  const delta = anchorDelta(snap.anchors);
  if (delta === null) {
    if (from && snap.top > 0 && list.scrollTop === 0) list.scrollTop = snap.top;
    return;
  }
  if (Math.abs(delta) >= 1) list.scrollBy({ top: Math.round(delta), behavior: 'instant' });
}
// A filter the person changes (typed, a pill, Activity, Clear) is their own act, so the list may move for it, as T3
// Code's sidebar search and VS Code's tree filter move theirs: each change shows the first match, the chat Return opens
// (T3 Code scrolls its first result into view at each new query, `SidebarSearchResultRow`; VS Code reveals the match it
// focuses, `abstractTree.ts` `applyPattern`), from the list's top, where only its headings stand above it, when it is
// not wholly in view. The filter's end puts back the rows in view before it began (`steady`); a chat opened meanwhile
// stays in view (VS Code keeps its focused match revealed, Orca keeps the active row in view as filters clear,
// `keepActiveRowInView`). `filterDrawn` is the filter the list was last drawn with ('' for none); `unfiltered`, where
// it stood before.
let filterDrawn = '';
let unfiltered = null;
const filterNow = () => (filtering() ? JSON.stringify([query, tagMatch, generalOnly, [...filters.tags], [...filters.agents], [...filters.states]]) : '');
function showFirstMatch() {
  const first = list.querySelector('.chat-row');
  if (!first) return;
  const box = list.getBoundingClientRect();
  const row = first.getBoundingClientRect();
  if (row.top < box.top - 0.5 || row.bottom > box.bottom + 0.5) list.scrollTop = 0;
}
// The list drawn from the state: each group kept or drawn again (`keepGroup`), then put in order (`steady`).
function render() {
  if (rowsHeld()) return;
  sidebarRoot?.classList.toggle('hide-agent-icons', agentMarks === 'none');
  drawn.clear();
  keeping = new Map();
  sectionsNext = new Map();
  placing = [];
  const focused = focusOrigin(document.activeElement);
  // The keys on the selection's bar, given back to the list's row when the bar goes (`roving`), as VS Code's list keeps
  // its focus as Esc clears the selection; to the same button of a bar drawn again.
  const onBar = selectionShown?.contains(document.activeElement) ? document.activeElement : null;
  const listRow = onBar ? focusOrigin(list.querySelector('[data-nav][tabindex="0"]')) : null;
  // Not while the list is out of the page (History), where it has no place to note or give back.
  const filter = filterNow();
  const refiltered = filter !== filterDrawn && list.clientHeight > 0;
  if (refiltered && !filterDrawn) unfiltered = { ...noteView(), chatId: poly.state.chatId };
  const shared = sharedInputs();
  const parts = new Map();
  const pinned = isActivityOn() ? null : keepGroup(PINNED, pinnedInputs(shared, parts), () => pinnedGroup(parts));
  // While a filter is active, hide projects that have no matching chats.
  const projects = listProjects().filter(project => !filtering() || sortedChats(project).length);
  const rest = inOneList() || isActivityOn() ? [oneList()].filter(Boolean)
    : group === 'connection' ? connectionGroups(projects, shared) : projects.map(project => keptProject(project, shared));
  const nodes = [];
  const restartCut = !filtering() ? collectRestartCut(poly.state.projects || []) : [];
  if (restartCut.length) {
    nodes.push(keepGroup(RESTART_CUT, [shared, restartCutKey(restartCut)],
      () => restartResumeBanner(restartCut, {
        machineName,
        onOpen: chat => (chat.sideParent ? openSide(chat) : poly.openChat(chat.id, { reveal: true, focus: true })),
      })));
  }
  if (alertsOff() && !filtering()) nodes.push(keepGroup(ALERTS_OFF, [], alertsOffBanner));
  if (pinned) nodes.push(pinned);
  // Show unreadable chat logs above projects (suppressed while any filter is active).
  if (unreadable.length && !filtering()) {
    nodes.push(keepGroup(UNREADABLE, [shared, JSON.stringify(unreadable)],
      () => el('div', { class: 'project unreadable-chats', role: 'group', 'aria-label': "Chats that couldn't be loaded" }, unreadable.map(unreadableRow))));
  }
  nodes.push(...(filtering() && !pinned && !rest.length ? [noMatch()] : rest));
  const plans = [[list, nodes], ...placing].map(([parent, wanted]) => placement(parent, wanted)).filter(plan => plan.how);
  placing = [];
  const settled = settling;
  settling = [];
  const ended = refiltered && !filter ? unfiltered : null;
  // The times in the page first brought to now, as the rows just drawn read them (`tick`, `refreshAges`): else a working
  // chat's row drawn as its second turns reads "12s" against "11s", and is replaced under the pointer.
  if (settled.length) { tick(); for (const [old] of settled) refreshAges(old); }
  if (plans.length || settled.length || ended) steady(() => { for (const [old, fresh] of settled) settle(old, fresh); plans.forEach(place); }, ended);
  if (refiltered) {
    filterDrawn = filter;
    if (filter) showFirstMatch();
    else {
      unfiltered = null;
      if (ended && poly.state.chatId !== ended.chatId) list.querySelector('.chat-row.selected')?.scrollIntoView({ block: 'nearest' });
    }
  }
  // While chats are selected their bar takes the sort row's place, inside that row's own box (as Gmail's, Drive's and
  // Finder's selection toolbars take their toolbar's): patch in place so live updates never drop clicks or lose focus.
  const bar = selectionBar();
  heading.classList.toggle('selecting', Boolean(bar));
  if (bar) {
    if (selectionShown?.isConnected) {
      const nextLabel = bar.querySelector('.side-label');
      const curLabel = selectionShown.querySelector('.side-label');
      if (curLabel && nextLabel && curLabel.textContent !== nextLabel.textContent) curLabel.textContent = nextLabel.textContent;
      const nextTag = bar.querySelector('.sidebar-selection-tag');
      const curTag = selectionShown.querySelector('.sidebar-selection-tag');
      if (nextTag && !curTag) curLabel?.after(nextTag);
      else if (!nextTag && curTag) curTag.remove();
    } else {
      heading.append(bar);
      selectionShown = bar;
    }
  } else {
    selectionShown?.remove();
    selectionShown = null;
  }
  if (onBar && selectionShown && !onBar.isConnected) {
    (selectionShown.querySelector(`[aria-label="${CSS.escape(onBar.getAttribute('aria-label') || '')}"]`) || selectionShown.querySelector('button'))?.focus({ preventScroll: true });
  }
  kept = keeping;
  keeping = null;
  sections = sectionsNext;
  sectionsNext = null;
  roving(focused || (onBar && !bar ? listRow : null));
  // No row to give them to (a filter shows none): the sort row's first control, back in the bar's place.
  if (onBar && !bar && document.activeElement === document.body) sortButton.focus({ preventScroll: true });
  renderHead();
  drawFilter();
  resumeFlips(list);
  startTicking();
}
// The keys to one row, the one the list's Tab then reaches (`roving`).
function takeRow(row) {
  for (const other of list.querySelectorAll('[data-nav]')) other.tabIndex = -1;
  row.tabIndex = 0;
  row.focus({ preventScroll: true });
}
// The row now drawn for one drawn before (a chat's, a project's, a tree's), or null.
function rowLike(old) {
  const data = old?.dataset;
  const key = data && (data.chat !== undefined ? ['chat', data.chat] : data.subagent !== undefined ? ['subagent', data.subagent] : data.project !== undefined ? ['project', data.project]
    : data.pinnedFolder !== undefined ? ['pinned-folder', data.pinnedFolder] : data.tree !== undefined ? ['tree', data.tree] : null);
  const rows = key ? [...list.querySelectorAll(`[data-nav][data-${key[0]}="${CSS.escape(key[1])}"]`)] : [];
  return rows.find(row => inTagOf(row) === inTagOf(old)) || rows[0] || null;
}
// WAI-ARIA roving tabindex: one tree row accepts Tab, arrow keys move between rows.
function roving(focused = null) {
  const rows = [...list.querySelectorAll('[data-nav]')];
  const pick = (focused?.chat && (rows.find(row => row.dataset.chat === focused.chat
      && Boolean(row.closest('.pinned-group')) === Boolean(focused.inPinned) && inTagOf(row) === focused.inTag
      && (!focused.projectId || row.closest('.project[data-id]')?.dataset.id === focused.projectId))
    || rows.find(row => row.dataset.chat === focused.chat)))
    || (focused?.subagent && (rows.find(row => row.dataset.subagent === focused.subagent
      && (!focused.parent || row.dataset.parent === focused.parent)
      && Boolean(row.closest('.pinned-group')) === Boolean(focused.inPinned) && inTagOf(row) === focused.inTag
      && (!focused.projectId || row.closest('.project[data-id]')?.dataset.id === focused.projectId))
      || rows.find(row => row.dataset.subagent === focused.subagent)))
    || (focused?.pinnedProjectHead && rows.find(row => row.dataset.pinnedProjectHead === focused.pinnedProjectHead))
    || (focused?.pinnedTagHead != null && rows.find(row => row.dataset.pinnedTagHead === focused.pinnedTagHead))
    || (focused?.pinnedHead && rows.find(row => 'pinnedHead' in row.dataset))
    || (focused?.project && rows.find(row => row.dataset.project === focused.project))
    || (focused?.pinnedFolder && rows.find(row => row.dataset.pinnedFolder === focused.pinnedFolder))
    // A folder pinned or unpinned from its row's menu: the keys follow it into Pinned or back to the list.
    || ((focused?.project || focused?.pinnedFolder) && rows.find(row => (row.dataset.project || row.dataset.pinnedFolder) === (focused.project || focused.pinnedFolder)))
    || rows.find(row => row.classList.contains('selected')) || rows[0];
  // Written only where it changes, so the rows kept as they were are not touched.
  for (const row of rows) { const index = row === pick ? 0 : -1; if (row.tabIndex !== index) row.tabIndex = index; }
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
// Preserve keyboard focus (including focus inside a row's ⋯ button) and the rows in view when replacing a row in place.
// Uses `steady` directly so top-edge partial rows and momentum scrolling share one anchor compensator.
function replaceRow(old, fresh) {
  if (rowsHeld()) return;
  fresh.tabIndex = old.tabIndex;
  // Drawn again in its place, it is in the same tag's group by tag.
  if (old.dataset.inTag !== undefined) fresh.dataset.inTag = old.dataset.inTag;
  // The row as it stands already: left in the page, with its hover, its focus and a press under way (`settle`); its
  // times brought to now first (`render`).
  tick();
  refreshAges(old);
  if (reads(old, fresh)) return;
  const hadFocus = old.contains(document.activeElement);
  markChanged(old);
  steady(() => old.replaceWith(fresh));
  if (hadFocus) fresh.focus({ preventScroll: true });
}
function redrawGroup(key) {
  if (rowsHeld()) return;
  // Pinned section changes can add or remove the section header, so redraw the full list.
  if (key === PINNED) { render(); return; }
  const entry = drawn.get(key);
  const project = key === LIST ? null : shell.projectById(key);
  // A pinned folder stands in Pinned too (its trees read, a Show more): every group it is in is drawn again.
  if (!entry || (key !== LIST && !project) || project?.pinned) { render(); return; }
  const focused = entry.group.contains(document.activeElement) ? focusOrigin(document.activeElement) : null;
  const fresh = key === LIST ? oneList() : projectGroup(project);
  if (!fresh) { render(); return; }
  // Into the group in the page, row by row (`settle`): that node stays the group's, in `drawn` and in `kept`.
  const group = entry.group;
  steady(() => settle(group, fresh));
  drawn.get(key).group = group;
  // A project's group kept by `render` is kept as drawn now, with what it is drawn from now: a kept entry must never
  // point at a node that has left the list.
  const held = kept.get(key);
  if (project && held) {
    Object.assign(held, { node: group, inputs: projectInputs(project, sharedInputs()), entries: [[key, drawn.get(key)]], stamp: ageStamp(), changed: false });
    groupKey.set(group, key);
  } else markChanged(group);
  roving(focused);
}
const same = (a, b) => a.length === b.length && a.every((item, at) => item === b[at]);
// A group's ids and trees as they would be drawn now, to tell a change of order or heading.
const statusHeads = chats => (group === 'status' ? chats.map(chat => String(statusRank(chat))) : []);
function shownIn(key) {
  if (key === LIST) { const chats = allChats().slice(0, limitOf(LIST)); return [chats.map(chat => chat.id), statusHeads(chats)]; }
  const project = shell.projectById(key);
  const folder = project && folderOf(project);
  return folder ? [folder.shown.map(chat => chat.id), folderHeads(folder)] : [[], []];
}
// Pinned's from one reading: its chats, folders and their trees.
const pinnedShown = () => { const contents = !filtering() && pinnedFolded ? null : pinnedContents(); return contents ? [pinnedIds(contents), pinnedHeads(contents)] : [[], []]; };
const stale = key => {
  const entry = drawn.get(key);
  if (!entry) return false;
  const [ids, heads] = key === PINNED ? pinnedShown() : shownIn(key);
  return !same(ids, entry.ids) || !same(heads, entry.heads);
};
// Incremental update on chat summary change: patch just the row (or folded project row), redrawing the group only if
// visibility or order changed, or the whole list while filters are active.
function onSummary(summary, previous) {
  badge(attentionCounts().needs);
  // The engine alone decides whether a completed chat is unread across all viewing devices.
  // A side chat's pin stays in Pinned's order. Redraw its rows or the parent and folded badges.
  if (summary.sideParent) {
    if (String(summary.sideParent).startsWith('session:')) return;
    if (Boolean(summary.restartCut) !== Boolean(previous?.restartCut)) { render(); return; }
    takePin(summary, previous);
    if (summary.archived && unread.delete(summary.id)) keep('unread', unread);
    const prevFolder = bare(previous?.checkout?.folder);
    const nextFolder = bare(summary?.checkout?.folder);
    if (prevFolder && nextFolder && prevFolder !== nextFolder) {
      const tEntry = trees.get(summary.project);
      if (tEntry) tEntry.fresh = false;
    }
    if (showWorkingSides || summary.pinned || previous?.pinned) { render(); return; }
    const sideStateChanged = !previous
      || previous.state !== summary.state
      || (previous.subagents || 0) !== (summary.subagents || 0)
      || (previous.waitingFor || null) !== (summary.waitingFor || null)
      || JSON.stringify(previous.terminalWaiting || null) !== JSON.stringify(summary.terminalWaiting || null)
      || (previous.waitingSince || null) !== (summary.waitingSince || null)
      || Boolean(previous.archived) !== Boolean(summary.archived)
      || (previous.since || null) !== (summary.since || null)
      || (previous.title || '') !== (summary.title || '')
      || JSON.stringify(previous.liveSubagents || null) !== JSON.stringify(summary.liveSubagents || null);
    const tagsChanged = JSON.stringify(summary.tags || []) !== JSON.stringify(previous?.tags || []);
    if (sideStateChanged) {
      const parent = shell.chatSummary(summary.sideParent);
      const project = parent ? shell.projectById(parent.project) : shell.projectById(summary.project);
      const foldedPinnedHit = Boolean((parent?.pinned || project?.pinned) && pinnedFolded && !filtering());
      const foldedMachineHit = Boolean(group === 'connection' && project && foldedMachines.has(project.connection || LOCAL));
      if (filtering() || sort === 'activity' || group === 'status' || foldedPinnedHit || foldedMachineHit) {
        render();
        return;
      }
      if (parent) {
        for (const row of list.querySelectorAll(`.chat-row[data-chat="${CSS.escape(parent.id)}"]:not(.side-chat-row)`)) {
          replaceRow(row, rowAgain(row, parent));
        }
      }
      if (project) {
        const pRow = list.querySelector(`.project-row[data-project="${CSS.escape(project.id)}"]`);
        if (pRow) replaceRow(pRow, projectRow(project));
        const head = list.querySelector(`.project-row[data-pinned-folder="${CSS.escape(project.id)}"]`);
        if (head) replaceRow(head, projectRow(project, { pinned: true }));
      }
      startTicking();
    }
    if (sideStateChanged || tagsChanged) countsSoon();
    return;
  }
  takePin(summary, previous);
  if (summary.archived && unread.delete(summary.id)) keep('unread', unread);
  // Side chat just promoted to a main chat: full redraw clears the former parent's rolled-up status immediately.
  if (previous?.sideParent) { render(); return; }
  // Refresh this project's worktree cache and active tree row if the chat's working folder changed.
  const prevFolder = bare(previous?.checkout?.folder);
  const nextFolder = bare(summary?.checkout?.folder);
  if (prevFolder && nextFolder && prevFolder !== nextFolder) {
    const tEntry = trees.get(summary.project);
    if (tEntry) tEntry.fresh = false;
  }
  if (filtering()) { render(); return; }
  if (Boolean(summary.restartCut) !== Boolean(previous?.restartCut)) { render(); return; }
  // Pinning/unpinning moves a chat between the Pinned section and its project group.
  if (Boolean(summary.pinned) !== Boolean(previous?.pinned)) { render(); return; }
  // Live cross-harness sub-agent rows sit as siblings under the parent row, so redraw when they appear, change, or end.
  if (JSON.stringify(previous?.liveSubagents || null) !== JSON.stringify(summary.liveSubagents || null)) { render(); return; }
  const project = shell.projectById(summary.project);
  // In Pinned: a pinned chat, or any chat of a pinned folder; in the list too where it stands there as well.
  const folder = Boolean(project?.pinned);
  const listedToo = inOneList() ? includePinnedInProject() || !summary.pinned : project && inList(project) && (!summary.pinned || includePinnedInProject());
  const keys = [...(summary.pinned || folder ? [PINNED] : []), ...(listedToo ? [inOneList() ? LIST : summary.project] : [])];
  if (!project || !drawn.has(keys[0])) { render(); return; }
  if (summary.archived || (keys.includes(PINNED) && (pinnedFolded || stale(PINNED)))) { render(); return; }
  for (const key of keys) {
    const entry = drawn.get(key);
    if (!entry) continue;
    if (key !== LIST && key !== PINNED) {
      const pRow = entry.group.querySelector(`[data-project="${CSS.escape(project.id)}"]`);
      if (pRow) { replaceRow(pRow, projectRow(project)); if (!isOpen(project)) continue; }
    }
    if (key === PINNED && folder) {
      const head = entry.group.querySelector(`[data-pinned-folder="${CSS.escape(project.id)}"]`);
      if (head) replaceRow(head, projectRow(project, { pinned: true }));
    }
    if ((key !== PINNED && stale(key)) || (prevFolder && nextFolder && prevFolder !== nextFolder && group === 'worktree')) { redrawGroup(key); continue; }
    // Every row of it there: by tag, one under each of its tags.
    for (const row of entry.group.querySelectorAll(`[data-chat="${CSS.escape(summary.id)}"]`)) {
      replaceRow(row, rowAgain(row, summary));
    }
  }
  if (group === 'worktree') {
    const activeTree = openTreeKey();
    for (const row of list.querySelectorAll('.tree-row')) row.classList.toggle('current', row.dataset.tree === activeTree);
  }
  countsSoon();
  startTicking();
}
// What the counts show (Activity, the tag strip's chips, Filter's while open), drawn again at most once a frame however
// many summaries come in it, after all of them (`counts`).
let countsFrame = 0;
function countsSoon() {
  if (countsFrame) return;
  countsFrame = requestAnimationFrame(() => { countsFrame = 0; drawActivity(); drawTags(); });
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
  poly.post('/api/unread/mark', { chatId, unread: Boolean(on) }).catch(shell.fail);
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
function onRoute({ projectId, chatId, reveal = false } = {}) {
  markedOpen = null;
  const clearedUnread = Boolean(chatId && onScreen(chatId) && unread.delete(chatId));
  if (clearedUnread) {
    keep('unread', unread);
    poly.post('/api/unread/read', { chatId }).catch(shell.fail);
  }
  const left = lastRouted && lastRouted !== chatId ? shell.chatSummary(lastRouted) : null;
  lastRouted = chatId;
  // On a brand-new store with no saved folds yet, unfold the initial project once on startup without scrolling.
  const firstFresh = !routedOnce && !foldsKept;
  routedOnce = true;
  // Home keeps its place on the phone: the chat opens over it, and Back returns to the list as it was left.
  const shouldReveal = Boolean(reveal) && !shell.phone;
  const routed = projectId && shell.projectById(projectId);
  const opened = chatId ? shell.chatSummary(chatId) : null;
  // Where it stands: its own row in Pinned, a pinned folder there (the project alone, for New chat or a project opened, its
  // folder), and the list; in a folder, `capKey` is the Show more it is past.
  const past = chats => chats.findIndex(chat => chat.id === chatId) >= LIMIT;
  const deep = routed && byTrees(routed) ? byFolder(routed).find(entry => past(entry.chats)) : null;
  const capKey = deep ? headKey(routed, deep) : routed && !byTrees(routed) && past(sortedChats(routed)) ? projectId : null;
  const ownPin = Boolean(chatId && opened?.pinned && pinnedChats().some(chat => chat.id === chatId));
  const inFolder = Boolean(routed?.pinned) && (!chatId || sortedChats(routed).some(chat => chat.id === chatId));
  const inTheList = inOneList() ? Boolean(chatId) && (includePinnedInProject() || !opened?.pinned)
    : Boolean(routed) && inList(routed) && (!opened?.pinned || includePinnedInProject());
  const shownInPinned = (!pinnedFolded || filtering()) && (ownPin || (inFolder && (isOpen(routed) || filtering()) && (!capKey || limitOf(capKey) === Infinity)));
  const onlyInPinned = (ownPin || inFolder) && !inTheList;
  // Scroll the active row into view with `block: 'nearest'` ONLY on explicit jump navigation (`reveal: true`) and only
  // when no matching row is already visible in the sidebar viewport.
  const showOpen = () => {
    if (!shouldReveal) return;
    const box = list.getBoundingClientRect();
    if (box.height <= 0) return;
    const selectedRows = [...list.querySelectorAll('.chat-row.selected')];
    const targets = selectedRows.length ? selectedRows
      : (projectId ? [...list.querySelectorAll(`.project-row:is([data-project="${CSS.escape(projectId)}"], [data-pinned-folder="${CSS.escape(projectId)}"])`)] : []);
    if (!targets.length) return;
    const visible = targets.some(row => {
      const rect = row.getBoundingClientRect();
      return rect.top >= box.top && rect.bottom <= box.bottom;
    });
    if (visible) return;
    const active = targets.find(row => row.contains(document.activeElement));
    (active || targets[0]).scrollIntoView({ block: 'nearest' });
  };
  // Only expand past the 10-item cap or auto-unfold collapsed groups on explicit jump navigation (`reveal: true`),
  // never on passive events (tab close, archive/delete neighbor, sidebar click, startup restore, or background updates).
  if (shouldReveal && chatId && !shownInPinned) {
    if (inOneList() && !onlyInPinned) { if (past(allChats())) expanded.add(LIST); }
    else if (capKey && !(ownPin && onlyInPinned)) expanded.add(capKey);
  }
  let unfoldedAny = false;
  if (firstFresh && projectId && !unfolded.has(projectId)) {
    unfolded.add(projectId);
    keep('unfolded', unfolded);
    unfoldedAny = true;
  } else if (shouldReveal && !shownInPinned) {
    if (onlyInPinned && !filtering()) {
      if (pinnedFolded) { pinnedFolded = false; poly.store.set('pinned-folded', false); }
      if (!ownPin && !isOpen(routed)) { unfolded.add(projectId); keep('unfolded', unfolded); }
      unfoldedAny = true;
    } else if (!inOneList() && projectId && !onlyInPinned) {
      if (group === 'connection' && routed) {
        const machineKey = routed.connection || LOCAL;
        if (foldedMachines.delete(machineKey)) { keep('machines-folded', foldedMachines); unfoldedAny = true; }
      }
      if (!unfolded.has(projectId)) {
        unfolded.add(projectId);
        keep('unfolded', unfolded);
        unfoldedAny = true;
      }
    }
  }
  if (unfoldedAny) { render(); showOpen(); return; }
  for (const row of list.querySelectorAll('.chat-row.selected')) { row.classList.remove('selected'); row.setAttribute('aria-selected', 'false'); }
  for (const row of list.querySelectorAll('.project-row')) row.classList.toggle('current', (row.dataset.project || row.dataset.pinnedFolder) === projectId);
  // By worktree, the open chat's tree is the one selected (Orca's active worktree card).
  const tree = openTreeKey();
  for (const row of list.querySelectorAll('.tree-row')) row.classList.toggle('current', row.dataset.tree === tree);
  // Drop an empty chat that was just navigated away from, and insert the newly opened chat if not yet rendered.
  const keys = [...(drawn.has(PINNED) ? [PINNED] : []), ...(inOneList() ? [LIST] : [...new Set([projectId, left?.project].filter(Boolean))])];
  const moved = keys.filter(key => stale(key) || (key !== LIST && key === left?.project && left.empty));
  // A folded Pinned's badge, a folded pinned folder's, a folded project's, or a folded machine's count the unread in it.
  const chatSummary = opened || (chatId ? sideOf(chatId) : null);
  const unreadProject = routed || (chatSummary?.project ? shell.projectById(chatSummary.project) : null);
  const pinnedFoldedChanged = (pinnedFolded && !filtering() && ((clearedUnread && (chatSummary?.pinned || unreadProject?.pinned)) || (left?.empty && left.pinned) || (opened?.empty && opened.pinned)))
    || (clearedUnread && Boolean(unreadProject?.pinned) && !isOpen(unreadProject) && !filtering());
  const foldedMachineChanged = clearedUnread && group === 'connection' && Boolean(unreadProject) && foldedMachines.has(unreadProject.connection || LOCAL) && !filtering();
  const unreadFilterChanged = clearedUnread && filters.states.has('unread');
  if (moved.includes(PINNED) || pinnedFoldedChanged || foldedMachineChanged || unreadFilterChanged) { render(); renderHead(); drawActivity(); showOpen(); return; }
  for (const key of moved) redrawGroup(key);
  if (clearedUnread && unreadProject && !isOpen(unreadProject) && !moved.includes(unreadProject.id)) {
    const pRow = list.querySelector(`.project-row[data-project="${CSS.escape(unreadProject.id)}"]`);
    if (pRow) replaceRow(pRow, projectRow(unreadProject));
    const head = list.querySelector(`.project-row[data-pinned-folder="${CSS.escape(unreadProject.id)}"]`);
    if (head) replaceRow(head, projectRow(unreadProject, { pinned: true }));
  }
  if (chatId) {
    const summary = chatSummary || { id: chatId, project: projectId };
    for (const row of list.querySelectorAll(`[data-chat="${CSS.escape(chatId)}"]`)) {
      if (row.classList.contains('selected')) continue;
      replaceRow(row, rowAgain(row, summary));
    }
  }
  showOpen();
  roving();
  renderHead();
  drawActivity();
}
// `inPinned`: folded or opened at its row in Pinned (a pinned folder). Only keyboard fold/unfold focuses the row
// (via roving `takeRow`); mouse clicks leave focus untouched (e.g. in the composer).
function setOpen(projectId, open, inPinned = false, { focus = false } = {}) {
  if (open) unfolded.add(projectId); else unfolded.delete(projectId);
  keep('unfolded', unfolded);
  redrawGroup(projectId);
  if (focus) {
    const row = list.querySelector(`[data-${inPinned ? 'pinned-folder' : 'project'}="${CSS.escape(projectId)}"]`);
    if (row) takeRow(row);
  }
}
let renderHead = () => {};

// ---- Drag-and-drop and keyboard reordering ---------------------------------------------------------------------------
// The whole row is the drag handle: projects reorder among peers (within their pin/machine group); chats reorder within
// their group in any sort (switching to Manual order on drop with an Undo toast). Dropping a chat onto another project
// moves it to that project; dropping onto another worktree switches its worktree; dragging a chat out of the sidebar
// exposes `application/x-poly-chat` for pane drops. Keyboard reordering uses Space to pick up/drop, ↑/↓ to move, Esc to cancel.
const SIDEBAR_TYPE = 'application/x-poly-sidebar';
const CHAT_TYPE = 'application/x-poly-chat';
// Nested side-chat rows cannot be reordered among main chats, but in Worktrees view they can be dragged onto another
// worktree group of the same project to switch their worktree.
const worktreeDraggable = row => Boolean(row?.dataset.chat && row.classList.contains('side-chat-row') && group === 'worktree');
// A side chat's row moves only among the pins, as a pinned row: under its chat it keeps its place there.
// Projects (including General), grouped Pinned project headers and pinned folders (among themselves, in Pinned) reorder
// freely; a pinned folder's chats as a project's do.
const movable = row => Boolean(
  row?.dataset.project
  || row?.dataset.pinnedProjectHead
  || row?.dataset.pinnedFolder
  || (row?.dataset.chat && !isActivityOn() && (!row.dataset.parent || !row.classList.contains('side-chat-row'))
      && row.parentElement?.matches('.project, .worktree-group, .pinned-group, .pinned-project-group, .pinned-tag-group, .pinned-folder, .one-list')),
);
function peers(row) {
  if (row.dataset.pinnedProjectHead) {
    const pins = row.closest('.pinned-group');
    return pins ? [...pins.querySelectorAll(':scope > .pinned-project-group > .pinned-project-label[data-pinned-project-head]')] : [];
  }
  if (row.dataset.pinnedFolder) {
    const pins = row.closest('.pinned-group');
    return pins ? [...pins.querySelectorAll(':scope > .pinned-folder > .project-row[data-pinned-folder]')] : [];
  }
  if (row.dataset.project) {
    const project = shell.projectById(row.dataset.project);
    if (!project) return [];
    const pinned = Boolean(project.pinned);
    return [...list.querySelectorAll('.project-row')].filter(item => {
      const candidate = shell.projectById(item.dataset.project);
      return candidate && Boolean(candidate.pinned) === pinned
        && item.closest('.connection-group') === row.closest('.connection-group');
    });
  }
  const direct = [...row.parentElement.querySelectorAll(':scope > .chat-row:not(.side-chat-row)')];
  if (row.parentElement.matches('.one-list')) return direct;
  const pinned = Boolean(rowChat(row.dataset.chat)?.pinned);
  return direct.filter(item => Boolean(rowChat(item.dataset.chat)?.pinned) === pinned);
}
const nameOf = row => (row.dataset.pinnedProjectHead || row.dataset.pinnedFolder ? shell.projectById(row.dataset.pinnedProjectHead || row.dataset.pinnedFolder)?.name
  : row.dataset.project ? shell.projectById(row.dataset.project)?.name
  : rowChat(row.dataset.chat)?.title) || 'Item';
const unitOf = row => (row.dataset.pinnedProjectHead ? row.closest('.pinned-project-group')
  : row.dataset.pinnedFolder ? row.closest('.pinned-folder')
  : row.dataset.project ? row.closest('.project')
  : row);
function placeBefore(row, target, after) {
  const unit = unitOf(row);
  const anchor = unitOf(target);
  anchor.parentElement.insertBefore(unit, after ? anchor.nextSibling : anchor);
  // Rows moved within a group: it is drawn again at the next render. Projects moved among the list's groups are put back
  // in the list's order by the render itself (`place`).
  markChanged(anchor.parentElement);
}
// Resolve a group's key in the user's manual order (`manual`), and enumerate all its member chats.
function orderKeyOf(container) {
  // Pinned's own, its chats in one list or, by Group by project, each in its project's group within it.
  if (container.matches('.pinned-group, .pinned-project-group')) return PINNED;
  if (container.matches('.one-list')) return LIST;
  return container.closest('.project')?.dataset.id || container.closest('.pinned-folder')?.dataset.folder || null;
}
function membersOf(key) {
  const projects = shell.ordered(poly.state.projects);
  if (key === LIST) return projects.flatMap(project => (project.chats || []).filter(chat => includePinnedInProject() || !chat.pinned));
  const project = shell.projectById(key);
  return project ? [...(project.chats || [])] : [];
}
const SORT_NAMES = { updated: 'Last updated', created: 'Created', name: 'Name', activity: 'Agent activity' };
// The switch to Manual order at a drop: each group's order as it shows now becomes its own, so nothing else moves.
function toManualOrder() {
  if (sort === 'manual') return;
  const before = sort;
  const keys = [LIST, ...poly.state.projects.map(project => project.id)];
  for (const key of keys) manual[key] = (key === LIST ? [...membersOf(key)].sort(bySort(key)) : ordered(membersOf(key), key)).map(chat => chat.id);
  sort = 'manual';
  poly.store.set('chat-sort', sort);
  poly.ui.toast('Sorted by Manual order: chats stay where you drop them', { action: `Back to ${SORT_NAMES[before] || 'the sort before'}`, run: () => {
    sort = before; poly.store.set('chat-sort', sort); render();
  } });
}
function restorePinnedOrder(before, { hadProjectOrder, prevProjectOrder, prevPins }) {
  return () => {
    if (hadProjectOrder) keepPinnedProjectOrder(prevProjectOrder);
    else {
      pinnedProjectOrder = [];
      poly.store.set('pinned-project-order', undefined);
      shell.emit('prefs', { key: 'pinned-project-order' });
    }
    if (prevPins !== null) keepPins([...prevPins]);
    else {
      delete manual[PINNED];
      poly.store.set('chat-order', manual);
    }
    pinnedOrder = before;
    poly.store.set('pinned-order', before);
    shell.emit('prefs', { key: 'pinned-order' });
    render();
  };
}
// A drop in a tag's group (Group by tag) keeps that tag's order alone: Pinned's own (Flat's, By project's) and the other
// tags' stay as they were. From Most recent, Manual takes over with each tag's order as it showed, as a drop in Flat does.
function commitTagOrder(container) {
  const id = container.dataset.pinnedTag;
  const moved = [...container.querySelectorAll(':scope > .chat-row:not(.side-chat-row)')].map(item => item.dataset.chat);
  const before = pinnedOrder;
  const kept = Object.entries(manual).filter(([key]) => key.startsWith(TAG_ORDER));
  if (before !== 'manual') {
    for (const tag of [...(poly.state.settings?.tags || []), { id: NO_TAG }]) {
      const shown = fullTagOrder(tag.id, true);
      if (shown.length) manual[TAG_ORDER + tag.id] = shown;
    }
  }
  const order = fullTagOrder(id);
  const shown = moved.filter(chatId => order.includes(chatId));
  shown.map(chatId => order.indexOf(chatId)).sort((a, b) => a - b).forEach((at, index) => { order[at] = shown[index]; });
  manual[TAG_ORDER + id] = order;
  poly.store.set('chat-order', manual);
  if (before !== 'manual') {
    pinnedOrder = 'manual';
    poly.store.set('pinned-order', 'manual');
    shell.emit('prefs', { key: 'pinned-order' });
    poly.ui.toast('Pinned set to Manual order', { action: 'Back to Most recent', run: () => {
      for (const key of Object.keys(manual)) if (key.startsWith(TAG_ORDER)) delete manual[key];
      Object.assign(manual, Object.fromEntries(kept));
      poly.store.set('chat-order', manual);
      pinnedOrder = before;
      poly.store.set('pinned-order', before);
      shell.emit('prefs', { key: 'pinned-order' });
      render();
    } });
  }
  render();
}
async function commit(row) {
  // Reordering grouped Pinned project folders persists to independent `pinned-project-order` without touching main list.
  if (row.dataset.pinnedProjectHead) {
    const pins = row.closest('.pinned-group');
    if (!pins) return;
    const moved = [...pins.querySelectorAll(':scope > .pinned-project-group > .pinned-project-label[data-pinned-project-head]')]
      .map(item => item.dataset.pinnedProjectHead);
    const before = pinnedOrder;
    const snapshot = {
      hadProjectOrder: poly.store.get('pinned-project-order', null) !== null,
      prevProjectOrder: [...pinnedProjectOrder],
      prevPins: Array.isArray(manual[PINNED]) ? [...manual[PINNED]] : null,
    };
    const order = fullPinnedProjectOrder(before);
    for (const id of moved) if (!order.includes(id)) order.push(id);
    const shown = moved.filter(id => order.includes(id));
    shown.map(id => order.indexOf(id)).sort((a, b) => a - b).forEach((at, index) => { order[at] = shown[index]; });
    keepPinnedProjectOrder(order);
    if (before !== 'manual') {
      keepPins(fullRecentPinOrder());
      pinnedOrder = 'manual';
      poly.store.set('pinned-order', 'manual');
      shell.emit('prefs', { key: 'pinned-order' });
      poly.ui.toast('Pinned set to Manual order', {
        action: 'Back to Most recent',
        run: restorePinnedOrder(before, snapshot),
      });
    }
    render();
    return;
  }
  // A pinned folder moves among Pinned's folders in the projects' one order, the list's (`shell.ordered`).
  if (row.dataset.project || row.dataset.pinnedFolder) {
    // Capture full order before flipping `project-order` so hidden/other-machine/filtered projects keep their exact slots.
    const full = shell.ordered(poly.state.projects).map(project => project.id);
    const moved = peers(row).map(item => item.dataset.project || item.dataset.pinnedFolder);
    const shown = moved.filter(id => full.includes(id));
    shown.map(id => full.indexOf(id)).sort((a, b) => a - b).forEach((at, index) => { full[at] = shown[index]; });
    if (projectOrder() !== 'manual') {
      poly.store.set('project-order', 'manual');
      shell.emit('prefs', { key: 'project-order' });
      poly.ui.toast('Projects are in your order now', { action: 'Back to Recent activity', run: () => { poly.store.set('project-order', 'recent'); shell.emit('prefs', { key: 'project-order' }); render(); } });
    }
    await saveOrder(full);
    return;
  }
  // The chats moved among (the group's shown), in their new order, take the places they held in the group's order; every
  // other chat keeps its place.
  const container = row.parentElement;
  if (container.matches('.pinned-tag-group')) { commitTagOrder(container); return; }
  const key = orderKeyOf(container);
  if (!key) return;
  // Exclude nested side-chat rows (they travel with their parent) so pinned side chats are never double-counted.
  const moved = [...container.querySelectorAll(':scope > .chat-row:not(.side-chat-row)')].map(item => item.dataset.chat);
  const pins = !container.closest('.pinned-folder') && container.closest('.pinned-group');
  const inList = container.matches('.one-list');
  // In List view, all rows share `manual[LIST]`; in Pinned or project folders, pinned chats follow `manual[PINNED]`.
  const pinned = !inList && Boolean(rowChat(row.dataset.chat)?.pinned);
  const prevPins = Array.isArray(manual[PINNED]) ? [...manual[PINNED]] : null;
  if (pinned && !Array.isArray(manual[PINNED])) readPins();
  if (pinned && pins && pinnedOrder !== 'manual') {
    const before = pinnedOrder;
    const snapshot = {
      hadProjectOrder: poly.store.get('pinned-project-order', null) !== null,
      prevProjectOrder: [...pinnedProjectOrder],
      prevPins,
    };
    // Merge visible DOM order back into ALL pinned chats (including hidden/filtered/disconnected) so zero pins are lost.
    const order = fullRecentPinOrder();
    for (const id of moved) if (!order.includes(id)) order.push(id);
    const shown = moved.filter(id => order.includes(id));
    shown.map(id => order.indexOf(id)).sort((a, b) => a - b).forEach((at, index) => { order[at] = shown[index]; });
    keepPins(order);
    if (pinnedLayout === 'project') keepPinnedProjectOrder(fullPinnedProjectOrder(before));
    pinnedOrder = 'manual';
    poly.store.set('pinned-order', 'manual');
    shell.emit('prefs', { key: 'pinned-order' });
    poly.ui.toast('Pinned set to Manual order', {
      action: 'Back to Most recent',
      run: restorePinnedOrder(before, snapshot),
    });
    render();
    return;
  }
  if (!pinned) toManualOrder();
  const order = pinned ? [...(manual[PINNED] || [])]
    : (inList ? [...membersOf(key)].sort(bySort(key)) : ordered(membersOf(key), key)).map(chat => chat.id);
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
  const units = items.map(unitOf);
  const before = new Map(units.map(unit => [unit, unit.getBoundingClientRect().top]));
  placeBefore(picked, items[to], delta > 0);
  startFlip(before, units);
  picked.focus({ preventScroll: true });
  say(`Moving ${nameOf(picked)} to position ${to + 1} of ${items.length}`);
}
function drop(save) {
  const row = picked;
  picked = null;
  row.classList.remove('picked');
  // Drawn in its own order again, whatever was drawn while it was moved (`settle`).
  markChanged(row);
  if (save) { say(`${nameOf(row)} released`); commit(row).catch(shell.fail); }
  else { say('Reordering cancelled'); render(); }
}
// Position a persistent `.drop-line` via `transform: translateY(...)`, snapping cleanly on first appearance so it never
// streaks in from y=0, then gliding smoothly across slots.
function positionDropLine(node, y, wasVisible) {
  if (!node.isConnected) list.append(node);
  const rounded = Math.round(y);
  if (!wasVisible) {
    node.style.transition = 'none';
    node.style.transform = `translateY(${rounded}px)`;
    void node.offsetHeight;
    node.style.removeProperty('transition');
    node.classList.add('visible');
  } else {
    node.style.transform = `translateY(${rounded}px)`;
    node.classList.add('visible');
  }
}
let edgeScrolling = null;
let dragLeaveTimer = 0;
const cancelDragLeave = () => { if (dragLeaveTimer) { clearTimeout(dragLeaveTimer); dragLeaveTimer = 0; } };
// Replacing a native drag source can cancel the gesture. While held, keep receiving state but postpone all
// row/group replacements until release. Resolve the original destination by identity after that redraw: a
// status change can sort a different chat under the pointer or remove an archived chat entirely.
function currentDragRow(row) {
  if (list.contains(row)) return row;
  const key = ROW_KEYS.find(name => name in row.dataset);
  if (!key) return null;
  const pinned = Boolean(row.closest('.pinned-group'));
  return [...list.querySelectorAll('.side-row')].find(other => other.dataset[key] === row.dataset[key]
    && other.dataset.parent === row.dataset.parent && Boolean(other.closest('.pinned-group')) === pinned && inTagOf(other) === inTagOf(row)
    && other.closest('.project')?.dataset.id === row.closest('.project')?.dataset.id);
}
let drag = null;
// A press holds the rows as a drag does, until its click and for a second at most: a row moved from under the pointer
// (one above it new, or sorted elsewhere) would take the click with it.
let press = null;
function rowsHeld() {
  const by = drag || press;
  if (by) by.redraw = true;
  return Boolean(by);
}
function letGo() {
  if (!press) return;
  const { redraw, timer } = press;
  clearTimeout(timer);
  press = null;
  if (redraw) setTimeout(render);
}
// Where a drop over `event` lands: { line: { item, after } } to reorder, { into: projectRow } to move a chat to another
// project, { intoTree } to switch worktree, { noop: true } over its own unchanged slot (keeps drop accepted without
// WebKit snap-back or redundant commit); null where nothing takes it. Resolves across horizontal padding and inter-row
// gaps by bounding-box hit testing so drifting 1 px off a row never flickers or cancels the drag.
function dropTarget(event) {
  if (!drag || !drag.row.isConnected) return null;
  const row = drag.row;
  const listBox = list.getBoundingClientRect();
  const inListX = event.clientX >= listBox.left && event.clientX <= listBox.right;
  const inListY = event.clientY >= listBox.top && event.clientY <= listBox.bottom;
  if (!inListX || !inListY) return null;
  const over = event.target instanceof Element ? event.target.closest('.side-row, .worktree-group, .project, .pinned-folder, .pinned-group, .one-list') : null;
  const isSideRow = Boolean(row.dataset.parent);
  const pinnedGroupEl = row.closest('.pinned-group');
  const inPinned = Boolean(pinnedGroupEl);
  const inPinnedZone = Boolean(inPinned && event.clientY <= pinnedGroupEl.getBoundingClientRect().bottom + 12);
  // A chat in a pinned folder is its folder's, as a chat in a project is: within Pinned it moves onto its folder's trees.
  const ownFolder = row.closest('.pinned-folder');
  // Dragging a chat (including a side chat) onto another worktree group within the same project switches its worktree directly.
  if (row.dataset.chat && group === 'worktree' && (!inPinnedZone || ownFolder)) {
    const treeGroup = over?.closest('.worktree-group')
      || [...list.querySelectorAll('.worktree-group')].find(node => { const r = node.getBoundingClientRect(); return event.clientY >= r.top && event.clientY <= r.bottom; });
    const targetTreeRow = treeGroup?.querySelector(':scope > .tree-row');
    if (treeGroup && targetTreeRow) {
      const chat = rowChat(row.dataset.chat);
      const targetProjectId = targetTreeRow.dataset.of;
      const targetRoot = targetTreeRow.dataset.root;
      // The tree the chat is drawn under (`byFolder` keys groups by `treeOf`), not its folder: a chat in a sub-folder of
      // its tree dropped on that same tree from Pinned is no move.
      const chatProject = chat ? shell.projectById(chat.project) : null;
      const currentRoot = chatProject ? bare(treeOf(chat, chatProject).root) : bare(chat?.checkout?.folder || '');
      const sameTree = Boolean((currentRoot && bare(targetRoot) === currentRoot) || treeGroup.contains(row));
      if (chat && targetProjectId && targetRoot && chat.project === targetProjectId && chat.status !== 'running') {
        if (!sameTree) return { intoTree: targetTreeRow, chatId: chat.id, projectId: targetProjectId, folder: targetRoot };
        if (row.classList.contains('side-chat-row') || (inPinned && !ownFolder?.contains(treeGroup))) return { noop: true };
      }
    }
  }
  // Nested side chats can only switch worktree via drop — never move to another project or reorder among main chats.
  if (row.classList.contains('side-chat-row')) return null;
  // A chat over another project (including horizontal padding), its row or its chats, moves into it; over a pinned folder
  // too.
  if (row.dataset.chat && !isSideRow) {
    const box = over?.closest('.project[data-id], .pinned-folder')
      || (inPinnedZone ? null : [...list.querySelectorAll('.project[data-id], .pinned-folder')].find(node => { const r = node.getBoundingClientRect(); return event.clientY >= r.top && event.clientY <= r.bottom; }));
    if (box && !box.contains(row)) {
      const chat = shell.chatSummary(row.dataset.chat);
      const target = shell.projectById(box.dataset.id || box.dataset.folder);
      const from = shell.projectById(chat?.project);
      const projectRow = box.querySelector(':scope > .project-row');
      if (projectRow && target && chat && target.id !== chat.project && !target.standalone && (target.connection || null) === (from?.connection || null)) return { into: projectRow };
      if (!inPinned) return null;
    }
  }
  const peerList = drag.peers;
  if (peerList.length) {
    const firstBox = unitOf(peerList[0]).getBoundingClientRect();
    const lastBox = unitOf(peerList.at(-1)).getBoundingClientRect();
    const container = row.dataset.pinnedProjectHead || row.dataset.pinnedFolder
      ? row.closest('.pinned-group')
      : row.dataset.project
        ? (row.closest('.connection-group') || list)
        : row.parentElement;
    const inOwn = Boolean(container?.contains(event.target))
      || (event.clientY >= firstBox.top - 12 && event.clientY <= lastBox.bottom + 12);
    if (inOwn) {
      const ownIndex = peerList.indexOf(row);
      const others = peerList.filter(item => item !== row);
      if (!others.length) return { noop: true };
      let slot = others.length;
      for (let i = 0; i < others.length; i += 1) {
        const box = unitOf(others[i]).getBoundingClientRect();
        if (event.clientY < box.top + box.height / 2) { slot = i; break; }
      }
      if (slot === ownIndex) return { noop: true };
      return slot < others.length
        ? { line: { item: others[slot], after: false } }
        : { line: { item: others.at(-1), after: true } };
    }
  }
  return null;
}
function showDrop(target) {
  if (!drag) return;
  for (const node of list.querySelectorAll('.drop-into')) {
    if (node !== target?.into && node !== target?.intoTree) node.classList.remove('drop-into');
  }
  if (target?.into) target.into.classList.add('drop-into');
  if (target?.intoTree) target.intoTree.classList.add('drop-into');
  if (target?.line) {
    drag.line ||= list.appendChild(el('div', { class: 'drop-line' }));
    const box = unitOf(target.line.item).getBoundingClientRect();
    const top = (target.line.after ? box.bottom : box.top) - list.getBoundingClientRect().top + list.scrollTop - 1;
    positionDropLine(drag.line, top, drag.lineShown);
    drag.lineShown = true;
  } else if (drag.line) {
    drag.line.classList.remove('visible');
    drag.lineShown = false;
  }
}
function endDrag() {
  cancelDragLeave();
  edgeScrolling.stop();
  if (!drag) return;
  drag.line?.remove();
  drag.row.classList.remove('dragging');
  unitOf(drag.row)?.classList.remove('dragging');
  for (const node of list.querySelectorAll('.drop-into')) node.classList.remove('drop-into');
  const { redraw } = drag;
  drag = null;
  if (redraw) render();
}
async function dropOn(source, target) {
  const row = currentDragRow(source);
  if (!row) return;
  if (target.line) {
    const item = currentDragRow(target.line.item);
    const current = peers(row);
    if (!item || !current.includes(item)) return;
    const units = current.map(unitOf);
    const before = new Map(units.map(unit => [unit, unit.getBoundingClientRect().top]));
    placeBefore(row, item, target.line.after);
    startFlip(before, units);
    await commit(row);
    return;
  }
  if (target.intoTree) {
    const chat = rowChat(target.chatId);
    const tree = currentDragRow(target.intoTree);
    if (!tree || chat?.project !== target.projectId || chat.status === 'running') return;
    const summary = await shell.moveChatFolder(target.chatId, target.folder);
    if (!summary) return;
    shell.applySummary(summary);
    shell.emit('trees-changed', { projectId: target.projectId, chatId: target.chatId });
    return;
  }
  const id = row.dataset.project || row.dataset.chat;
  if (target.into && currentDragRow(target.into)) await moveChatProject(id, target.into.dataset.project || target.into.dataset.pinnedFolder);
}

// ---- Folder drop onto sidebar ----------------------------------------------------------------------------------------
const hasFiles = event => Boolean(event.dataTransfer?.types?.includes('Files'));
let folderLine = null;
function folderIndex(clientY) {
  const groups = [...list.querySelectorAll('.project[data-id]')];
  const at = groups.findIndex(item => clientY < item.getBoundingClientRect().top + item.getBoundingClientRect().height / 2);
  return at < 0 ? groups.length : at;
}
// That place among the groups on screen as a place in the projects' order (`placeProjects`), which holds the pinned
// folders standing in Pinned, and By machine another order, too.
function orderAt(index) {
  const groups = [...list.querySelectorAll('.project[data-id]')];
  const ids = shell.ordered(poly.state.projects).map(project => project.id);
  if (groups[index]) return Math.max(0, ids.indexOf(groups[index].dataset.id));
  return groups.length ? ids.indexOf(groups.at(-1).dataset.id) + 1 : 0;
}

// ---- Chat navigation shortcuts ---------------------------------------------------------------------------------------
const shownChats = () => [...new Set([...list.querySelectorAll('.chat-row')].map(row => row.dataset.chat).filter(Boolean))];
function stepChat(delta) {
  const ids = shownChats();
  if (!ids.length) return false;
  const at = ids.indexOf(poly.state.chatId);
  poly.openChat(ids[at < 0 ? (delta > 0 ? 0 : ids.length - 1) : (at + delta + ids.length) % ids.length], { reveal: true });
  return true;
}
// Recently viewed chats (`poly.nav.recent()`, most recent first) for ⌥⌘1–⌥⌘6 and Previous/Next Recent Chat, excluding
// the active chat and any unlisted chats.
const recentChats = () => [...new Set((poly.nav.recent() || []).map(item => (typeof item === 'string' ? item : item?.chatId)))]
  .filter(id => id && id !== poly.state.chatId && shell.chatSummary(id));
function openRecent(number) {
  const id = recentChats()[number - 1];
  if (!id) return false;
  poly.openChat(id, { reveal: true });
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
  poly.openChat(id, { reveal: true });
  return true;
}
// ⌥⌘A: jump to the next chat needing attention (oldest-waiting-first, including a waiting side chat of the open chat
// when nested rows are hidden), falling back to the next with a problem or unread in sidebar order.
function needsYou() {
  const current = poly.state.chatId ? shell.chatSummary(poly.state.chatId) : null;
  if (!showWorkingSides && current && !ownWaits(current)) {
    const hiddenWait = oldestWaitingSide(activeSidesOf(current).filter(side => !sideShown(side)));
    if (hiddenWait) { openSide(hiddenWait, { reveal: true }); return true; }
  }
  const seen = new Set();
  const all = [...pinnedChats(), ...pinnedFolders().flatMap(projectChats), ...(inOneList() ? allChats() : listProjects().flatMap(projectChats))].filter(chat => {
    if (seen.has(chat.id)) return false;
    seen.add(chat.id);
    return true;
  });
  const waiting = all.filter(chatWaits).sort(oldestWaiting);
  let next = null;
  if (waiting.length) {
    const at = waiting.findIndex(chat => chat.id === poly.state.chatId);
    const orderedWaiting = at >= 0 ? [...waiting.slice(at + 1), ...waiting.slice(0, at + 1)] : waiting;
    next = orderedWaiting.find(chat => chat.id !== poly.state.chatId) || null;
  }
  if (!next) {
    const at = all.findIndex(chat => chat.id === poly.state.chatId);
    const after = [...all.slice(at + 1), ...all.slice(0, at + 1)];
    next = after.find(chat => activityRank(chat) < 3 && chat.id !== poly.state.chatId) || null;
  }
  if (!next) {
    if (!showWorkingSides && current && !ownWaits(current)) {
      const anyWait = oldestWaitingSide(activeSidesOf(current));
      if (anyWait) { openSide(anyWait, { reveal: true }); return true; }
    }
    return false;
  }
  if (isSide(next)) openSide(next, { reveal: true });
  else if (!showWorkingSides && !ownWaits(next) && chatWaits(next)) {
    const sideWait = oldestWaitingSide(activeSidesOf(next));
    if (sideWait) openSide(sideWait, { reveal: true });
    else poly.openChat(next.id, { reveal: true });
  } else poly.openChat(next.id, { reveal: true });
  return true;
}
// New chat opens a composer in the active (or first available) project, falling back to a standalone General (~) chat
// when no project is available so the control is never dead.
function newChat() {
  const project = poly.state.project || shell.ordered(poly.state.projects).find(item => item.available !== false && !notConnected(item));
  if (!project) return poly.commands.run('chat.standalone');
  if (project.available === false || notConnected(project)) return poly.commands.run('chat.standalone');
  return poly.newChat(project.id, { reveal: true, focus: true }).catch(shell.fail);
}

// ---- Sidebar view switcher, sorting, and filtering -------------------------------------------------------------------
// Anchored list header: one-click view switcher (Projects, Worktrees, List, Machines when remote hosts exist), Sort &
// Display menu, 3 toolbar actions (Activity, stay-open Filter popover, Add project menu), single-row Tag strip with
// overflow, and honest Active Filter strip.
const SORTS = [['updated', 'Last updated'], ['created', 'Created'], ['name', 'Name'], ['activity', 'Agent activity'], ['manual', 'Manual order']];
const PROJECT_ORDERS = [['manual', 'Manual'], ['recent', 'Recent activity']];
// Grouping views: Projects, Worktrees, List, and Machines (shown when at least one remote connection exists).
const GROUPS = [['project', 'Projects', 'Chats under their project'], ['worktree', 'Worktrees', 'Chats under their worktree'], ['list', 'Recents', 'Recent chats across all projects'], ['connection', 'Machines', 'Projects under their machine']];
const STATES = [['needs', 'Needs you'], ['problems', 'Problems'], ['unread', 'Unread'], ['running', 'Working']];
function setGroup(next) {
  if (next === group) return;
  group = next;
  poly.store.set('chat-group', next);
  render();
}
// The list's head is drawn again at each render and each count's change, each part only where what it shows changed
// (`headDrawn`), so that an `index` or a summary leaves it, and its layout, as it was.
const headDrawn = new Map();
const headChanged = (part, inputs) => {
  const text = JSON.stringify(inputs);
  if (headDrawn.get(part) === text) return false;
  headDrawn.set(part, text);
  return true;
};
const viewGroups = () => GROUPS.filter(([key]) => key !== 'connection' || group === 'connection' || (poly.state.connections || []).length);
function drawViewSwitch() {
  if (!viewSwitch) return;
  const groups = viewGroups();
  if (!headChanged('views', [group, groups.length])) return;
  viewSwitch.replaceChildren(...groups.map(([key, words, title]) => el('button', {
    type: 'button', class: 'view-choice', role: 'radio', 'aria-checked': String(group === key), title, onclick: () => setGroup(key),
  }, words)));
}
// The sort's value in words at the list's head; its menu: Sort chats, Order projects (where projects are listed), and Display.
function drawSort() {
  if (!sortButton || !headChanged('sort', sort)) return;
  sortButton.replaceChildren(icon('sort'), el('span', { class: 'view-sort-words' }, SORTS.find(([key]) => key === sort)?.[1] || 'Last updated'), icon('chevron-down'));
}
function syncSet(target, key) {
  const saved = poly.store.get(key, []) || [];
  const next = new Set(Array.isArray(saved) ? saved : []);
  if (next.size === target.size && [...next].every(item => target.has(item))) return false;
  target.clear();
  for (const item of next) target.add(item);
  return true;
}
// Refresh in-memory sidebar state from `poly.store` for one key (or all keys when `key === null`). Returns
// `{ changed, worktree }` so `prefs` and `storage` events redraw only when state actually changed.
function applyPref(key) {
  const all = key === null;
  let changed = false;
  let worktree = false;
  const take = (k, current, read, set) => {
    if (!all && key !== k) return;
    const next = read();
    if (next !== current) { set(next); changed = true; if (k === 'row-worktree') worktree = true; }
  };
  take('chat-sort', sort, () => poly.store.get('chat-sort', 'updated'), v => { sort = v; });
  take('chat-group', group, readGroup, v => { group = v; });
  take('row-worktree', rowWorktree, readRowWorktree, v => { rowWorktree = v; });
  take('pinned-style', pinnedStyle, readPinnedStyle, v => { pinnedStyle = v; });
  take('pinned-grouped', pinnedLayout, readPinnedLayout, v => { pinnedLayout = v; });
  take('pinned-order', pinnedOrder, readPinnedOrder, v => { pinnedOrder = v; });
  take('pinned-project', pinnedProject, readPinnedProject, v => { pinnedProject = v; });
  take('pinned-time', pinnedTime, readPinnedTime, v => { pinnedTime = v; });
  take('pinned-folded', pinnedFolded, () => poly.store.get('pinned-folded', false) === true, v => { pinnedFolded = v; });
  take('show-pinned-in-projects', showPinnedInProjects, readShowPinnedInProjects, v => { showPinnedInProjects = v; });
  take('show-tag-bar', showTagBar, readShowTagBar, v => { showTagBar = v; });
  take('row-tags', rowTags, readRowTags, v => { rowTags = v; if (v !== 'off') shownTags = v; });
  take('sidebar-working-sides', showWorkingSides, readShowWorkingSides, v => { showWorkingSides = v; });
  take('agent-marks', agentMarks, readAgentMarks, v => { agentMarks = v; });
  take('worktrees-empty', showEmptyTrees, readShowEmptyTrees, v => { showEmptyTrees = v; });
  if (all || key === 'pinned-project-order') {
    const next = readPinnedProjectOrder();
    if (!same(next, pinnedProjectOrder)) { pinnedProjectOrder = next; changed = true; }
  }
  if (all || key === 'chat-order') {
    const next = poly.store.get('chat-order', {}) || {};
    if (JSON.stringify(next) !== JSON.stringify(manual)) {
      for (const k of Object.keys(manual)) delete manual[k];
      Object.assign(manual, next);
      changed = true;
    }
  }
  if (all || key === 'project-order') changed = true;
  if (key === 'prompts') changed = true;
  if (all || key === 'unfolded') if (syncSet(unfolded, 'unfolded')) changed = true;
  if (all || key === 'unread') if (syncSet(unread, 'unread')) changed = true;
  if (all || key === 'machines-folded') if (syncSet(foldedMachines, 'machines-folded')) changed = true;
  return { changed, worktree };
}
function syncPref(key) {
  const { changed, worktree } = applyPref(key);
  if (changed) render();
  if (worktree) lower?.redraw();
}
function writePref(key, value) {
  poly.store.set(key, value);
  if (key === 'agent-marks') document.dispatchEvent(new CustomEvent('poly-theme', { detail: {} }));
  const { changed, worktree } = applyPref(key);
  shell.emit('prefs', { key });
  if (changed || key === 'project-order') render();
  if (worktree || key === 'row-worktree') lower?.redraw();
}
// Pinned ⋯ (and right-click on Pinned heading) options: Style, Layout, Order, and per-row metadata toggles.
function pinnedItems() {
  return [
    { heading: 'Style' },
    { label: 'Compact', checked: pinnedStyle === 'compact', run: () => writePref('pinned-style', 'compact') },
    { label: 'Tall', checked: pinnedStyle === 'tall', run: () => writePref('pinned-style', 'tall') },
    '-',
    { heading: 'Layout' },
    { label: 'Flat', checked: pinnedLayout === 'flat', run: () => writePref('pinned-grouped', false) },
    { label: 'Group by project', checked: pinnedLayout === 'project', run: () => writePref('pinned-grouped', true) },
    // Listed where there are tags to group by, as the Display menu lists its tag items (`sortMenu`).
    ...((poly.state.settings?.tags || []).length || pinnedLayout === 'tag'
      ? [{ label: 'Group by tag', checked: pinnedLayout === 'tag', run: () => writePref('pinned-grouped', 'tag') }] : []),
    '-',
    { heading: 'Order' },
    { label: 'Manual', checked: pinnedOrder === 'manual', run: () => writePref('pinned-order', 'manual') },
    { label: 'Most recent', checked: pinnedOrder === 'recent', run: () => writePref('pinned-order', 'recent') },
    '-',
    ...(pinnedLayout !== 'project' ? [{ label: 'Show project', checked: pinnedProject, keepOpen: true, run: next => writePref('pinned-project', typeof next === 'boolean' ? next : !pinnedProject) }] : []),
    { label: 'Show tags', checked: rowTags !== 'off', keepOpen: true, run: next => writePref('row-tags', (typeof next === 'boolean' ? next : rowTags === 'off') ? shownTags : 'off') },
    { label: 'Show time', checked: pinnedTime, keepOpen: true, run: next => writePref('pinned-time', typeof next === 'boolean' ? next : !pinnedTime) },
    { label: 'Also show in list', checked: showPinnedInProjects, keepOpen: true, run: next => writePref('show-pinned-in-projects', typeof next === 'boolean' ? next : !showPinnedInProjects) },
  ];
}
function sortItems() {
  const section = (title, value, entries, set) => [{ heading: title }, ...entries.map(([key, label]) => ({ label, checked: value === key, run: () => set(key) })), '-'];
  const tags = poly.state.settings?.tags || [];
  const rowTagsDetail = ROW_TAG_MODES.find(([key]) => key === rowTags)?.[1] || 'Compact';
  const agentMarksDetail = AGENT_MARK_MODES.find(([key]) => key === agentMarks)?.[1] || 'Logo';
  const worktreeDetail = ROW_WORKTREE_MODES.find(([key]) => key === rowWorktree)?.[1] || 'Off';
  const flag = (label, get, key) => ({ label, checked: get(), keepOpen: true, run: next => writePref(key, typeof next === 'boolean' ? next : !get()) });
  const displayItems = [
    { heading: 'Display' },
    ...(tags.length ? [
      flag('Show tag bar', () => showTagBar, 'show-tag-bar'),
      {
        label: 'Sidebar tags',
        value: rowTagsDetail,
        items: ROW_TAG_MODES.map(([mode, label]) => ({
          label,
          checked: rowTags === mode,
          run: () => writePref('row-tags', mode),
        })),
      },
    ] : []),
    {
      label: 'Mark agents by',
      value: agentMarksDetail,
      items: AGENT_MARK_MODES.map(([mode, label]) => ({
        label,
        checked: agentMarks === mode,
        run: () => writePref('agent-marks', mode),
      })),
    },
    flag('Working side chats', () => showWorkingSides, 'sidebar-working-sides'),
    ...(group === 'worktree' ? [flag('Empty worktrees', () => showEmptyTrees, 'worktrees-empty')] : []),
    ...(group === 'worktree' ? [] : [{
      label: 'Worktree line',
      value: worktreeDetail,
      items: ROW_WORKTREE_MODES.map(([mode, label]) => ({
        label,
        checked: rowWorktree === mode,
        run: () => writePref('row-worktree', mode),
      })),
    }]),
  ];
  return [
    ...section('Sort chats', sort, SORTS, next => writePref('chat-sort', next)),
    ...(inOneList() ? [] : section('Order projects', projectOrder(), PROJECT_ORDERS, next => writePref('project-order', next))),
    ...displayItems,
  ];
}
const sortMenu = anchor => poly.ui.menu(anchor, sortItems());
// The phone's View and filter (`mobile-shell.js`): the list's head in one menu, its grouping with Status first, Sort &
// Display, Filter chats and Add project.
export const viewItems = () => [
  { heading: 'Group by' },
  ...[['status', 'Status'], ...viewGroups()].map(([key, label]) => ({ label, checked: group === key, run: () => setGroup(key) })),
  '-',
  { label: 'Sort & Display', items: sortItems() },
  { label: 'Filter chats', run: () => openFilter() },
  '-',
  { label: 'Add project', items: addProjectItems() },
];
// Count how many sidebar-visible, non-archived chats (including pinned or shown working side chats) carry each tag.
const sidebarSides = project => sidesFor(project).filter(side => !side.archived && (side.pinned || (showWorkingSides && (ownKind(side) || unread.has(side.id)))));
const tagCounts = () => counts().tags;
const untaggedCount = () => counts().untagged;
function stateCounts() {
  const counts = { needs: 0, problems: 0, running: 0, unread: 0 };
  const seen = new Set();
  const rolledUp = new Set();
  const count = (chat, kind) => {
    seen.add(chat.id);
    if (kind) counts[kind] += 1;
    if (unread.has(chat.id)) counts.unread += 1;
  };
  for (const project of poly.state.projects || []) {
    for (const chat of chatsFor(project)) {
      if (seen.has(chat.id) || !listed(chat)) continue;
      const kind = kindOf(chat);
      count(chat, kind);
      if (kind !== ownKind(chat)) for (const side of sideRollupFor(chat)) if (ownKind(side) === kind) rolledUp.add(side.id);
    }
    for (const side of sidesFor(project).filter(item => !item.archived && (item.pinned || showWorkingSides))) {
      if (!seen.has(side.id) && listed(side)) count(side, rolledUp.has(side.id) ? null : ownKind(side));
    }
  }
  return counts;
}
function toggleTagFilter(id) {
  if (filters.tags.has(id)) {
    filters.tags.delete(id);
  } else {
    if (id === NO_TAG) tagMatch = 'any';
    filters.tags.add(id);
  }
  normalizeTagMatch();
  render();
}
async function saveTags(next) {
  const saved = await poly.post('/api/settings', { tags: next });
  poly.state.settings = saved;
  shell.emit('settings', saved);
}
function tagChipMenu(anchor, tag) {
  const currentTags = () => [...(poly.state.settings?.tags || [])];
  poly.ui.menu(anchor, [
    {
      label: 'Rename…',
      run: async () => {
        const name = (await poly.ui.prompt({ title: 'Rename tag', value: tag.name, placeholder: 'Tag name' }))?.trim();
        if (!name || name === tag.name) return;
        await saveTags(currentTags().map(item => (item.id === tag.id ? { ...item, name } : item))).catch(shell.fail);
      },
    },
    {
      label: 'Color',
      items: TAG_COLORS.map(([value, label]) => ({
        label,
        mark: tagDot({ name: label, color: value }),
        checked: (tag.color || 'grey') === value,
        run: () => saveTags(currentTags().map(item => (item.id === tag.id ? { ...item, color: value } : item))).catch(shell.fail),
      })),
    },
    '-',
    { label: 'Manage tags…', run: () => editTags() },
    '-',
    {
      label: `Remove ${tag.name}…`,
      danger: true,
      run: async () => {
        const seen = new Set();
        for (const project of poly.state.projects || []) {
          for (const chat of [...chatsFor(project), ...sidesFor(project)]) {
            if (chat?.id && (chat.tags || []).includes(tag.id)) seen.add(chat.id);
          }
        }
        const count = seen.size;
        if (count > 0) {
          const yes = await poly.ui.confirm({
            title: `Remove "${tag.name}"?`,
            body: `This removes the tag from ${count} ${count === 1 ? 'chat' : 'chats'}.`,
            confirm: 'Remove',
            danger: true,
          });
          if (!yes) return;
        }
        await saveTags(currentTags().filter(item => item.id !== tag.id)).catch(shell.fail);
      },
    },
  ]);
}
function clearFilters() {
  query = '';
  if (filterField) filterField.value = '';
  generalOnly = false;
  tagMatch = 'any';
  filters.tags.clear();
  filters.agents.clear();
  filters.states.clear();
  render();
}

// ---- Tag strip (Compact single-row with +N overflow vs Full multi-row wrap), Active Filter strip, and Filter popover -
const overflowTagIds = new Set();
let tagBarState = null;
function fitTagBar() {
  if (!tagBar || tagBar.hidden || !tagBarState || rowTags === 'full') {
    const had = overflowTagIds.size > 0;
    overflowTagIds.clear();
    if (tagBarState) {
      for (const chip of tagBarState.chips) { chip.hidden = false; chip.classList.remove('sole'); }
      tagBarState.overflowButton.hidden = true;
    }
    return had;
  }
  const { orderedTags, counts, chips, matchChip, overflowButton, addChip } = tagBarState;
  const before = new Set(overflowTagIds);
  for (const chip of chips) { chip.hidden = false; chip.classList.remove('sole'); }
  overflowButton.hidden = true;
  const style = getComputedStyle(tagBar);
  const available = tagBar.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
  if (available <= 0) {
    overflowTagIds.clear();
    return before.size > 0;
  }
  const gap = parseFloat(style.columnGap || style.gap) || 4;
  const fixedWidth = addChip.offsetWidth + gap + (matchChip ? matchChip.offsetWidth + gap : 0);
  const widths = chips.map(chip => chip.offsetWidth);
  const totalChips = widths.reduce((sum, w) => sum + w, 0) + gap * Math.max(0, widths.length - 1);
  overflowTagIds.clear();
  if (totalChips + fixedWidth <= available) {
    return before.size > 0;
  }
  if (chips.length === 1) {
    chips[0].classList.add('sole');
    return before.size > 0;
  }
  const setOverflowLabel = text => {
    const label = overflowButton.querySelector('.tag-chip-overflow-count');
    if (label) { if (label.textContent !== text) label.textContent = text; }
    else overflowButton.replaceChildren(el('span', { class: 'tag-chip-overflow-count' }, text), icon('chevron-down'));
  };
  overflowButton.hidden = false;
  setOverflowLabel(`+${orderedTags.length}`);
  const ovWidth = overflowButton.offsetWidth + gap;
  const budget = available - fixedWidth - ovWidth;
  let used = 0;
  let shown = 0;
  for (let i = 0; i < chips.length; i += 1) {
    const need = widths[i] + (shown > 0 ? gap : 0);
    if (shown === 0 || used + need <= budget) {
      used += need;
      shown += 1;
    } else {
      break;
    }
  }
  if (shown >= chips.length) {
    overflowButton.hidden = true;
    return before.size > 0;
  }
  if (shown === 1 && widths[0] > budget) chips[0].classList.add('sole');
  for (let i = shown; i < chips.length; i += 1) chips[i].hidden = true;
  if (tagBar.contains(document.activeElement) && document.activeElement.hidden) {
    overflowButton.focus({ preventScroll: true });
  }
  const hiddenTags = orderedTags.slice(shown);
  for (const tag of hiddenTags) overflowTagIds.add(tag.id);
  setOverflowLabel(`+${hiddenTags.length}`);
  overflowButton.title = `${hiddenTags.length} more ${hiddenTags.length === 1 ? 'tag' : 'tags'}`;
  overflowButton.setAttribute('aria-label', `${hiddenTags.length} more tags`);
  overflowButton.onclick = event => poly.ui.menu(event.currentTarget, [
    ...hiddenTags.map(tag => ({
      label: tag.name,
      mark: tagDot(tag),
      value: counts.get(tag.id) ? String(counts.get(tag.id)) : '',
      checked: filters.tags.has(tag.id),
      run: () => toggleTagFilter(tag.id),
    })),
    '-',
    { label: 'Manage tags…', run: () => editTags() },
  ]);
  return before.size !== overflowTagIds.size || [...overflowTagIds].some(id => !before.has(id));
}
function tagMatchPill() {
  return el('button', {
    type: 'button', class: 'tag-chip tag-match-pill', 'aria-pressed': String(tagMatch === 'all'),
    title: tagMatch === 'all' ? 'Matching all selected tags · Click to match any' : 'Matching any selected tag · Click to match all',
    onclick: () => {
      tagMatch = tagMatch === 'all' ? 'any' : 'all';
      if (tagMatch === 'all') filters.tags.delete(NO_TAG);
      render();
    },
  }, tagMatch === 'all' ? 'All' : 'Any');
}
// Tag strip (shown when tags exist and `show-tag-bar` is on): in Compact mode, strictly 1 row with `+N ⌄` overflow;
// in Full mode (`tag-bar-full`), wraps across rows so every tag is visible at once. Chips are patched in place keyed by
// `tag.id` so live count updates never drop clicks or lose keyboard focus.
function drawTags() {
  if (!tagBar) return;
  const tags = poly.state.settings?.tags || [];
  const hide = !tags.length || !showTagBar;
  if (tagBar.hidden !== hide) tagBar.hidden = hide;
  const full = rowTags === 'full';
  tagBar.classList.toggle('tag-bar-full', full);
  if (hide) {
    tagBarState = null;
    overflowTagIds.clear();
    headDrawn.delete('tags');
    return;
  }
  const counts = tagCounts();
  if (!headChanged('tags', [tags, [...counts], [...filters.tags], tagMatch, full])) return;
  const focusedEl = tagBar.contains(document.activeElement) ? document.activeElement : null;
  const realSelected = tags.filter(tag => filters.tags.has(tag.id));
  const orderedTags = full ? tags : [...realSelected, ...tags.filter(tag => !filters.tags.has(tag.id))];
  const existingChips = new Map([...tagBar.querySelectorAll(':scope > .tag-chip[data-tag-id]')].map(btn => [btn.dataset.tagId, btn]));
  const chips = orderedTags.map(tag => {
    const active = filters.tags.has(tag.id);
    const count = counts.get(tag.id) || 0;
    const title = `${active ? `Filtering by ${tag.name}` : `Click to filter by ${tag.name}`} · Right-click for options`;
    let btn = existingChips.get(tag.id);
    if (!btn) {
      btn = el('button', {
        type: 'button', class: 'tag-chip', dataset: { tagId: tag.id }, 'aria-pressed': String(active), title,
        onclick: () => toggleTagFilter(tag.id),
        oncontextmenu: event => {
          event.preventDefault();
          const current = (poly.state.settings?.tags || []).find(item => item.id === tag.id) || tag;
          tagChipMenu(event, current);
        },
      }, tagDot(tag, { title: false }), el('span', { class: 'tag-chip-name' }, tag.name), count ? el('span', { class: 'tag-chip-count' }, String(count)) : null);
    } else {
      if (btn.getAttribute('aria-pressed') !== String(active)) btn.setAttribute('aria-pressed', String(active));
      if (btn.title !== title) btn.title = title;
      const dot = btn.querySelector(':scope > .tag-dot');
      if (dot) {
        const color = tag.color || 'grey';
        if (dot.dataset.color !== color) dot.dataset.color = color;
        if (dot.getAttribute('aria-label') !== tag.name) dot.setAttribute('aria-label', tag.name);
      }
      const nameEl = btn.querySelector(':scope > .tag-chip-name');
      if (nameEl && nameEl.textContent !== tag.name) nameEl.textContent = tag.name;
      const countEl = btn.querySelector(':scope > .tag-chip-count');
      if (count) {
        if (countEl) { if (countEl.textContent !== String(count)) countEl.textContent = String(count); }
        else btn.append(el('span', { class: 'tag-chip-count' }, String(count)));
      } else if (countEl) {
        countEl.remove();
      }
    }
    return btn;
  });
  let matchChip = null;
  if (realSelected.length >= 2) {
    matchChip = tagBarState?.matchChip?.isConnected ? tagBarState.matchChip : tagMatchPill();
    const pressed = String(tagMatch === 'all');
    const title = tagMatch === 'all' ? 'Matching all selected tags · Click to match any' : 'Matching any selected tag · Click to match all';
    const text = tagMatch === 'all' ? 'All' : 'Any';
    if (matchChip.getAttribute('aria-pressed') !== pressed) matchChip.setAttribute('aria-pressed', pressed);
    if (matchChip.title !== title) matchChip.title = title;
    if (matchChip.textContent !== text) matchChip.textContent = text;
  }
  const overflowButton = tagBarState?.overflowButton?.isConnected
    ? tagBarState.overflowButton
    : el('button', { type: 'button', class: 'tag-chip tag-chip-overflow', 'aria-haspopup': 'menu', hidden: true },
      el('span', { class: 'tag-chip-overflow-count' }), icon('chevron-down'));
  const addChip = tagBarState?.addChip?.isConnected ? tagBarState.addChip : el('button', {
    type: 'button', class: 'icon-btn tag-chip-add', title: 'Add tag · Right-click to manage tags', 'aria-label': 'Add tag',
    onclick: () => editTags({ startAdding: true }),
    oncontextmenu: event => {
      event.preventDefault();
      poly.ui.menu(event, [
        { label: 'Add tag…', run: () => editTags({ startAdding: true }) },
        { label: 'Manage tags…', run: () => editTags() },
      ]);
    },
  }, icon('plus'));
  const wanted = [...chips, overflowButton, matchChip, addChip].filter(Boolean);
  const plan = placement(tagBar, wanted);
  if (plan.how) place({ ...plan, how: 'some' });
  if (focusedEl) {
    if (focusedEl.isConnected && !focusedEl.hidden) {
      if (document.activeElement !== focusedEl) focusedEl.focus({ preventScroll: true });
    } else {
      (wanted.find(btn => btn.isConnected && !btn.hidden) || filterButton || filterField)?.focus({ preventScroll: true });
    }
  }
  tagBarState = { orderedTags, counts, chips, matchChip, overflowButton, addChip };
  fitTagsSoon();
}
let fitFrame = 0;
function fitTagsSoon() {
  if (fitFrame) return;
  fitFrame = requestAnimationFrame(() => { fitFrame = 0; if (fitTagBar()) drawActiveFilters(); });
}
// Honest Active Filter strip: renders removable pills for every active filter (skipping real tags already visibly shown
// in the tag strip right above, while always surfacing hidden/overflow tags, Untagged, states, agents, and scope); the
// text is shown, and cleared, in the filter field above it.
function drawActiveFilters() {
  if (!activeFilters) return;
  const tagsShown = (poly.state.settings?.tags || []).filter(tag => filters.tags.has(tag.id)).map(tag => [tag.id, tag.name, tag.color, overflowTagIds.has(tag.id)]);
  if (!headChanged('active', [filtering(), isActivityOn(), [...filters.states], [...filters.agents].map(id => [id, (poly.state.agents || []).find(agent => agent.id === id)?.name]),
    tagsShown, showTagBar, Boolean(tagBar?.hidden), filters.tags.has(NO_TAG), tagMatch, generalOnly])) return;
  if (!filtering()) { activeFilters.hidden = true; activeFilters.replaceChildren(); return; }
  const pills = [];
  if (isActivityOn()) {
    pills.push(el('button', {
      type: 'button', class: 'active-pill', title: 'Remove Active only filter',
      onclick: () => showActivity(),
    }, icon('activity'), el('span', { class: 'active-pill-words' }, 'Active only'), icon('close')));
  } else {
    for (const [value, label] of STATES) {
      if (!filters.states.has(value)) continue;
      pills.push(el('button', {
        type: 'button', class: 'active-pill', title: `Remove ${label} filter`,
        onclick: () => { filters.states.delete(value); render(); },
      }, el('span', { class: 'active-pill-words' }, label), icon('close')));
    }
  }
  const agents = poly.state.agents || [];
  for (const id of filters.agents) {
    const name = agents.find(agent => agent.id === id)?.name || id;
    pills.push(el('button', {
      type: 'button', class: 'active-pill', title: `Remove ${name} filter`,
      onclick: () => { filters.agents.delete(id); render(); },
    }, agentMark(id), el('span', { class: 'active-pill-words' }, name), icon('close')));
  }
  const tags = poly.state.settings?.tags || [];
  const realSelected = tags.filter(tag => filters.tags.has(tag.id));
  for (const tag of realSelected) {
    if (showTagBar && !tagBar?.hidden && !overflowTagIds.has(tag.id)) continue;
    pills.push(el('button', {
      type: 'button', class: 'active-pill', title: `Remove ${tag.name} filter`,
      onclick: () => toggleTagFilter(tag.id),
    }, tagDot(tag, { title: false }), el('span', { class: 'active-pill-words' }, tag.name), icon('close')));
  }
  if (tagBar?.hidden && realSelected.length >= 2) pills.push(tagMatchPill());
  if (filters.tags.has(NO_TAG)) {
    pills.push(el('button', {
      type: 'button', class: 'active-pill', title: 'Remove Untagged filter',
      onclick: () => toggleTagFilter(NO_TAG),
    }, el('span', { class: 'active-pill-words' }, 'Untagged'), icon('close')));
  }
  if (generalOnly) {
    pills.push(el('button', {
      type: 'button', class: 'active-pill', title: 'Remove General chats only filter',
      onclick: () => { generalOnly = false; render(); },
    }, el('span', { class: 'active-pill-words' }, 'General only'), icon('close')));
  }
  activeFilters.hidden = !pills.length;
  if (!pills.length) { activeFilters.replaceChildren(); return; }
  activeFilters.replaceChildren(...pills, el('button', {
    type: 'button', class: 'active-clear', onclick: () => clearFilters(),
  }, 'Clear all'));
}

let filterPop = null;
let filterPopBody = null;
let filterPopFoot = null;
let filterField = null;
let filterFieldClear = null;
let filterBox = null;
// Where the focus was before the filter field took it, given back by Esc on an empty field.
let fieldReturnFocus = null;
let filterButton = null;
let activityButton = null;
let filterReturnFocus = null;
function placeFilterPop() {
  if (!filterPop?.matches(':popover-open')) return;
  const headBox = (filterBox || heading).getBoundingClientRect();
  const sideBox = heading.closest('#sidebar')?.getBoundingClientRect() || headBox;
  const edge = 8;
  const width = Math.min(Math.max(Math.round(sideBox.width - 16), 248), Math.min(312, window.innerWidth - edge * 2));
  filterPop.style.setProperty('width', `${width}px`);
  const popBox = filterPop.getBoundingClientRect();
  const left = Math.max(edge, Math.min(sideBox.left + 8, window.innerWidth - width - edge));
  let top = headBox.bottom + 4;
  if (top + popBox.height > window.innerHeight - edge) top = Math.max(edge, window.innerHeight - popBox.height - edge);
  filterPop.style.setProperty('left', `${Math.round(left)}px`);
  filterPop.style.setProperty('top', `${Math.round(top)}px`);
}
function drawFilterPop() {
  if (!filterPop) return;
  if (filterFieldClear && filterFieldClear.hidden !== !filterField.value) filterFieldClear.hidden = !filterField.value;
  if (!filterPop.matches(':popover-open')) return;
  const activeKey = filterPop.contains(document.activeElement) ? document.activeElement?.dataset?.filterKey || null : null;
  const sections = [];
  // 1. State, with live counts
  const sCounts = stateCounts();
  sections.push(el('div', { class: 'filter-pop-section' },
    el('div', { class: 'filter-pop-head' }, el('span', { class: 'filter-pop-heading' }, 'State')),
    el('div', { class: 'filter-pop-pills' }, STATES.map(([value, label]) => el('button', {
      type: 'button', class: 'filter-pill', 'aria-pressed': String(filters.states.has(value)),
      dataset: { filterKey: `state:${value}` },
      onclick: () => { if (!filters.states.delete(value)) filters.states.add(value); render(); },
    }, el('span', { class: 'filter-pill-name' }, label), sCounts[value] ? el('span', { class: 'filter-pill-count' }, String(sCounts[value])) : null)))));
  // 2. Agent (installed agents, plus any currently selected agent)
  const agents = (poly.state.agents || []).filter(agent => agent.installed || filters.agents.has(agent.id));
  if (agents.length) {
    sections.push(el('div', { class: 'filter-pop-section' },
      el('div', { class: 'filter-pop-head' }, el('span', { class: 'filter-pop-heading' }, 'Agent')),
      el('div', { class: 'filter-pop-pills' }, agents.map(agent => el('button', {
        type: 'button', class: 'filter-pill', 'aria-pressed': String(filters.agents.has(agent.id)),
        dataset: { filterKey: `agent:${agent.id}` },
        onclick: () => { if (!filters.agents.delete(agent.id)) filters.agents.add(agent.id); render(); },
      }, agentMark(agent.id), el('span', { class: 'filter-pill-name' }, agent.name))))));
  }
  // 3. Tags (with right-aligned Manage tags… or + Create tag… when 0 tags exist; Untagged shown only when ≥1 tag exists)
  const tags = poly.state.settings?.tags || [];
  const tCounts = tagCounts();
  const realSelectedCount = tags.filter(tag => filters.tags.has(tag.id)).length;
  const tagAction = tags.length
    ? el('button', {
      type: 'button', class: 'filter-pop-action', dataset: { filterKey: 'tags:manage' },
      onclick: () => { filterPop.hidePopover(); editTags(); },
    }, 'Manage tags…')
    : el('button', {
      type: 'button', class: 'filter-pop-action', dataset: { filterKey: 'tags:create' },
      onclick: () => { filterPop.hidePopover(); editTags({ startAdding: true }); },
    }, '+ Create tag…');
  const tagPills = tags.length ? [
    ...tags.map(tag => {
      const count = tCounts.get(tag.id) || 0;
      return el('button', {
        type: 'button', class: 'filter-pill', 'aria-pressed': String(filters.tags.has(tag.id)),
        dataset: { filterKey: `tag:${tag.id}` },
        onclick: () => toggleTagFilter(tag.id),
      }, tagDot(tag, { title: false }), el('span', { class: 'filter-pill-name' }, tag.name), count ? el('span', { class: 'filter-pill-count' }, String(count)) : null);
    }),
    (() => {
      const none = untaggedCount();
      return el('button', {
        type: 'button', class: 'filter-pill', 'aria-pressed': String(filters.tags.has(NO_TAG)),
        dataset: { filterKey: 'tag:none' },
        onclick: () => toggleTagFilter(NO_TAG),
      }, el('span', { class: 'filter-pill-name' }, 'Untagged'), none ? el('span', { class: 'filter-pill-count' }, String(none)) : null);
    })(),
    ...(realSelectedCount >= 2 ? [el('button', {
      type: 'button', class: 'filter-pill', 'aria-pressed': String(tagMatch === 'all'),
      dataset: { filterKey: 'tag:match' },
      title: 'Match any selected tag or all selected tags',
      onclick: () => {
        tagMatch = tagMatch === 'all' ? 'any' : 'all';
        if (tagMatch === 'all') filters.tags.delete(NO_TAG);
        render();
      },
    }, `Match: ${tagMatch === 'all' ? 'All' : 'Any'}`)] : []),
  ] : [];
  sections.push(el('div', { class: 'filter-pop-section' },
    el('div', { class: 'filter-pop-head' }, el('span', { class: 'filter-pop-heading' }, 'Tags'), tagAction),
    tagPills.length ? el('div', { class: 'filter-pop-pills' }, tagPills) : null));
  // 4. Scope (opt-in General chats only)
  sections.push(el('div', { class: 'filter-pop-section' },
    el('div', { class: 'filter-pop-head' }, el('span', { class: 'filter-pop-heading' }, 'Scope')),
    el('div', { class: 'filter-pop-pills' }, el('button', {
      type: 'button', class: 'filter-pill', 'aria-pressed': String(generalOnly),
      dataset: { filterKey: 'scope:general' },
      onclick: () => { generalOnly = !generalOnly; render(); },
    }, el('span', { class: 'filter-pill-name' }, 'General chats only')))));
  // A pill stays the same button as counts come and go, so that a press under way on it reaches it.
  const old = [...filterPopBody.children];
  if (old.length !== sections.length || old.some((node, at) => node.children.length !== sections[at].children.length)) filterPopBody.replaceChildren(...sections);
  else old.forEach((node, at) => [...node.children].forEach((part, index) => {
    const pills = new Map([...part.children].map(pill => [pill.dataset.filterKey, pill]));
    keepSame(part, [...sections[at].children[index].children].map(fresh => {
      const pill = fresh.classList.contains('filter-pill') && fresh.children.length ? pills.get(fresh.dataset.filterKey) : null;
      if (!pill) return fresh;
      pill.setAttribute('aria-pressed', fresh.getAttribute('aria-pressed'));
      keepSame(pill, [...fresh.children]);
      return pill;
    }));
  }));
  const active = activeFilterCount();
  keepSame(filterPopFoot, [
    el('span', { class: 'filter-pop-summary' }, active ? `${active} active ${active === 1 ? 'filter' : 'filters'}` : 'No active filters'),
    el('button', {
      type: 'button', class: 'filter-pop-clear', disabled: active === 0, dataset: { filterKey: 'clear' },
      onclick: () => clearFilters(),
    }, 'Clear all')]);
  placeFilterPop();
  if (activeKey) {
    const refocus = filterPop.querySelector(`[data-filter-key="${CSS.escape(activeKey)}"]`);
    if (refocus && !refocus.disabled) refocus.focus({ preventScroll: true });
    else filterPop.querySelector('button:enabled')?.focus({ preventScroll: true });
  }
}
function drawActivity(refreshPop = true) {
  if (!activityButton) return;
  const on = isActivityOn();
  const count = attentionCounts().needs;
  if (refreshPop && filterPop?.matches(':popover-open')) drawFilterPop();
  if (!headChanged('activity', [on, count, keyOf('view.activity')])) return;
  activityButton.classList.toggle('filled', on);
  activityButton.setAttribute('aria-pressed', String(on));
  activityButton.replaceChildren(icon('activity'), ...(count ? [el('span', { class: 'activity-count' }, String(count))] : []));
  const key = keyOf('view.activity');
  const words = on ? 'Show every chat' : `Activity${count ? `: ${count} ${count === 1 ? 'needs' : 'need'} you` : ''}`;
  activityButton.title = `${words}${key ? ` ${key}` : ''}`;
  activityButton.setAttribute('aria-label', words);
}
function drawFilter() {
  if (!filterButton) return;
  const on = filterBadgeCount();
  if (headChanged('filter', on)) drawFilterButton(on);
  drawActivity(false);
  drawViewSwitch();
  drawSort();
  drawTags();
  drawActiveFilters();
  drawFilterPop();
}
function drawFilterButton(on) {
  filterButton.classList.toggle('filled', on > 0);
  filterButton.replaceChildren(icon('filter'), ...(on ? [el('span', { class: 'filter-count' }, String(on))] : []));
  const words = on ? `Filter chats (${on} on)` : 'Filter chats';
  filterButton.title = words;
  filterButton.setAttribute('aria-label', words);
}
// Filter's State, Agent, Tags and Scope, under the field (the funnel; the field itself is always shown).
function openFilter() {
  if (!filterPop) return;
  if (!filterPop.matches(':popover-open')) {
    filterReturnFocus = document.activeElement instanceof Element ? document.activeElement : filterButton;
    filterPop.showPopover();
  }
  drawFilterPop();
  filterPop.querySelector('button:enabled')?.focus({ preventScroll: true });
}
// The filter field takes the keys (⌥⌘F, the macOS "Go to the search field"), or a character typed on a row the keyboard
// reached, which starts the text afresh (type-select).
function focusFilter(text = null) {
  if (!filterField) return;
  if (text !== null) {
    filterField.value = text;
    setQuery(text);
  }
  filterField.focus({ preventScroll: true });
  if (text === null) filterField.select();
  else filterField.setSelectionRange(filterField.value.length, filterField.value.length);
}
function closeFilter(restoreFocus = true) {
  if (filterPop?.matches(':popover-open')) filterPop.hidePopover();
  if (restoreFocus) (filterReturnFocus?.isConnected ? filterReturnFocus : filterButton)?.focus({ preventScroll: true });
}
function setQuery(text) {
  const next = text.trim();
  if (filterFieldClear) filterFieldClear.hidden = !text;
  if (next === query) return;
  query = next;
  render();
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
  sidebarRoot = side;
  sidebarRoot?.classList.toggle('hide-agent-icons', agentMarks === 'none');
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
  // Anchored list header above `list`: view switcher, Sort & Display, 4 toolbar actions (Activity, Filter popover, Import, Add),
  // single-row Tag strip, and honest Active Filter strip.
  viewSwitch = el('div', { class: 'view-switch', role: 'radiogroup', 'aria-label': 'Group chats' });
  sortButton = el('button', { type: 'button', class: 'view-sort', title: 'Sort & Display', 'aria-haspopup': 'menu', onclick: event => sortMenu(event.currentTarget),
    oncontextmenu: event => { event.preventDefault(); sortMenu(event.currentTarget); } });
  activityButton = el('button', { type: 'button', class: 'icon-btn activity-button', 'aria-pressed': 'false', onclick: () => showActivity() }, icon('activity'));
  filterButton = el('button', {
    type: 'button', class: 'icon-btn filter-button', title: 'Filter chats', 'aria-label': 'Filter chats', 'aria-haspopup': 'dialog', 'aria-expanded': 'false',
    onclick: () => {
      if (poly.ui.wasToggleDismissed(filterButton)) return;
      if (filterPop?.matches(':popover-open')) closeFilter(true);
      else openFilter();
    },
  }, icon('filter'));
  const importButton = el('button', { type: 'button', class: 'icon-btn', title: 'Import projects…', 'aria-label': 'Import projects…', onclick: () => importProjects() }, icon('import'));
  // + opens the add menu (`projects.js` `addProjectItems`), its click and its right-click alike; ⌘O, the Open Folder…
  // of this Mac, is shown on that item, not on +.
  addButton = el('button', {
    type: 'button', class: 'icon-btn', title: 'Add project', 'aria-label': 'Add project', 'aria-haspopup': 'menu',
    onclick: event => addProjectMenu(event.currentTarget),
    oncontextmenu: event => { event.preventDefault(); addProjectMenu(event.currentTarget); },
  }, icon('plus'));
  heading = el('div', { class: 'projects-heading' }, sortButton,
    el('div', { class: 'heading-tools' }, activityButton, filterButton, importButton, addButton));
  tagBar = el('div', { class: 'tag-bar', role: 'group', 'aria-label': 'Tags', hidden: true });
  activeFilters = el('div', { class: 'active-filters', role: 'group', 'aria-label': 'Active filters', hidden: true });
  // The filter field, always shown above the list it narrows (T3 Code's sidebar "Search" field; Orca's and Codex's
  // sidebars show their search too): ⌥⌘F, the macOS "Go to the search field", puts the caret in it; Return opens the
  // first chat left, ↓ moves into the list, Esc clears it, then gives the focus back.
  filterField = el('input', {
    class: 'filter-input', type: 'search', placeholder: 'Filter chats', 'aria-label': 'Filter chats', autocomplete: 'off',
    oninput: () => setQuery(filterField.value),
    onfocus: event => { if (!filterBox.contains(event.relatedTarget)) fieldReturnFocus = event.relatedTarget; },
    onkeydown: event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (filterField.value) { filterField.value = ''; setQuery(''); return; }
        // A row drawn again while the list was filtered is found again by what it stands for.
        const back = fieldReturnFocus?.isConnected ? fieldReturnFocus : rowLike(fieldReturnFocus);
        if (back?.matches('[data-nav]')) takeRow(back);
        else if (back) back.focus({ preventScroll: true });
        else filterField.blur();
      } else if (event.key === 'Enter') {
        event.preventDefault();
        closeFilter(false);
        list.querySelector('.chat-row')?.click();
      } else if (event.key === 'ArrowDown' && !event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
        const first = list.querySelector('[data-nav]');
        if (!first) return;
        event.preventDefault();
        takeRow(first);
      }
    },
  });
  filterField.spellcheck = false;
  filterFieldClear = el('button', {
    type: 'button', class: 'icon-btn', title: 'Clear filter', 'aria-label': 'Clear filter', hidden: true,
    onclick: () => { filterField.value = ''; setQuery(''); filterField.focus({ preventScroll: true }); },
  }, icon('close'));
  // A label, so a click on its magnifier puts the caret in the field too.
  filterBox = el('label', { class: 'filter-box', title: 'Filter chats' }, icon('search'), filterField, filterFieldClear);
  keyed.set(filterBox, { label: 'Filter chats', id: 'sidebar.filter', kbd: null });
  filterPopBody = el('div', { class: 'filter-pop-body' });
  filterPopFoot = el('div', { class: 'filter-pop-foot' });
  filterPop = el('div', { class: 'filter-pop', popover: 'auto', role: 'dialog', 'aria-label': 'Filter chats' },
    filterPopBody,
    filterPopFoot);
  let disposeFilterOverlay = null;
  filterPop.addEventListener('toggle', event => {
    const open = event.newState === 'open';
    filterButton.setAttribute('aria-expanded', String(open));
    if (open) {
      disposeFilterOverlay?.();
      disposeFilterOverlay = poly.ui.bindOverlay(filterPop, filterButton, {
        onReposition: placeFilterPop,
        onClose: () => closeFilter(false),
        closeOnScroll: false,
      });
      drawFilterPop();
      placeFilterPop();
    } else {
      disposeFilterOverlay?.();
      disposeFilterOverlay = null;
    }
  });
  filterPop.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    closeFilter(true);
  });
  const sideObserver = new ResizeObserver(() => {
    if (fitTagBar()) drawActiveFilters();
    placeFilterPop();
  });
  sideObserver.observe(side);
  sideObserver.observe(tagBar);
  // Esc on a row or on the selection's bar clears the selection (VS Code's `list.clear`), before Esc reaches the chat,
  // where it would stop a running turn; the sort row comes back.
  clearsSelection = event => {
    if (event.key !== 'Escape' || !selection.size || event.defaultPrevented || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return false;
    event.preventDefault();
    selection.clear();
    render();
    return true;
  };
  heading.addEventListener('keydown', event => { if (event.target.closest?.('.sidebar-selection')) clearsSelection(event); });
  listHead = el('div', { class: 'list-head' }, viewSwitch, heading, filterBox, tagBar, activeFilters);
  list = el('div', { class: 'project-list', role: 'tree', 'aria-label': 'Chats', 'aria-multiselectable': 'true' });
  // The row under a stationary pointer changes even before WebKit sends another dragover.
  edgeScrolling = edgeScroll(list, at => showDrop(dropTarget({ ...at, target: document.elementFromPoint(at.clientX, at.clientY) })));
  let focusBeforeProjectClick = null;
  side.addEventListener('pointerdown', event => {
    if (event.button === 0 && event.target.closest?.('.project-row') && !event.target.closest?.('button, input')) {
      const active = document.activeElement;
      focusBeforeProjectClick = active && active !== document.body && !list.contains(active) ? active : null;
    } else {
      focusBeforeProjectClick = null;
    }
    if ((event.button !== 0 && event.button !== 2) || event.target === list || event.target.closest?.('.divider')) return;
    letGo();
    press = { redraw: false, timer: setTimeout(letGo, 1000) };
  }, true);
  for (const type of ['pointerup', 'pointercancel', 'dragend']) window.addEventListener(type, event => {
    // A mouse's click comes at once. A finger's comes later on iOS, the first one in a window by over half a second, and
    // not at all where what was touched has been drawn again meanwhile.
    if (press && type === 'pointerup' && event.pointerType === 'touch') { clearTimeout(press.timer); press.timer = setTimeout(letGo, 1000); } else setTimeout(letGo);
  }, true);
  window.addEventListener('click', letGo, true);
  window.addEventListener('blur', letGo);
  const historyHost = el('div', { class: 'history', hidden: true });
  const body = el('div', { class: 'side-body' }, listHead, list, historyHost);
  const lowerHost = el('div', { class: 'lower-scroll' });
  const lowerPart = el('div', { class: 'lower-part' }, lowerHost);
  lowerPart.prepend(lowerDivider(lowerPart, body));
  side.append(top, head, body, lowerPart, filterPop, speaker);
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
    if (shown) closeFilter(false);
    historyShown = shown;
    for (const node of [listHead, list, lowerPart]) node.classList.toggle('history-away', shown);
    historyHost.hidden = !shown;
    historyRow.classList.toggle('selected', shown);
    historyRow.setAttribute('aria-pressed', String(shown));
    lower?.hide(shown);
    drawFilter();
    shell.emit('history-view', shown);
  };
  history = mountHistory(historyHost, {
    mark: chatMark,
    state: stateNode,
    show() { giveWay(true); },
    hide() {
      giveWay(false);
      render();
    },
  });
  commands.register('view.history-leave', { run: () => { if (historyShown) history.leave(); return true; } });
  lower = mountLower(lowerHost);
  poly.on('summary', onSummary);
  poly.on('route', onRoute);
  poly.on('unread', data => {
    if (!Array.isArray(data?.ids)) return;
    const next = new Set(data.ids.filter(id => typeof id === 'string' && id));
    if (pendingUnread.size) {
      for (const id of pendingUnread) {
        if (next.has(id) || !unread.has(id)) finishImport(id);
        else next.add(id);
      }
      void importUnread();
    }
    if (markedOpen && !next.has(markedOpen)) markedOpen = null;
    const changed = next.size !== unread.size || [...next].some(id => !unread.has(id));
    if (!changed) return;
    unread.clear();
    for (const id of next) unread.add(id);
    keep('unread', unread);
    render();
  });
  poly.on('sidebar-view', shown => { if (!shown) closeFilter(false); });
  // A chat on screen (`poly.onScreen`: its tab in front of a shown pane) is read as the window comes back, every one of
  // them, and as its tab comes back to the front (core.js `on-screen`), but for one marked unread while open (`markedOpen`).
  const readShown = ids => {
    if (!inFront() || shell.chatsCovered()) return;
    const read = ids.filter(id => id !== markedOpen && unread.delete(id));
    if (!read.length) return;
    keep('unread', unread);
    for (const chatId of read) poly.post('/api/unread/read', { chatId }).catch(shell.fail);
    render();
  };
  const readVisibleUnreads = () => readShown([...unread].filter(id => poly.onScreen(id) || (sideOf(id) && sideShown(sideOf(id)))));
  document.addEventListener('visibilitychange', readVisibleUnreads);
  window.addEventListener('focus', readVisibleUnreads);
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
    } else if (row.dataset.project || row.dataset.pinnedFolder) {
      const project = shell.projectById(row.dataset.project || row.dataset.pinnedFolder);
      if (!project) return;
      const wasOpen = isOpen(project);
      const restore = focusBeforeProjectClick;
      focusBeforeProjectClick = null;
      setOpen(project.id, !wasOpen, !row.dataset.project);
      if (!wasOpen && event.target.closest('.project-label')) poly.openProject(project.id, { reveal: false, focus: true });
      else if (restore?.isConnected && document.activeElement !== restore) restore.focus({ preventScroll: true });
    }
  });
  list.addEventListener('contextmenu', event => {
    const row = event.target.closest('.side-row');
    if (row && 'pinnedHead' in row.dataset) { event.preventDefault(); poly.ui.menu(event, pinnedItems()); return; }
    // Project heading inside grouped Pinned opens the standard project menu.
    if (row?.dataset.pinnedProjectHead && row.dataset.projectLabel) { event.preventDefault(); projectMenu(event, row.dataset.projectLabel); return; }
    // A tag's heading by tag: Manage tags…, where the tags (and so its groups) are ordered, renamed and coloured.
    if (row && 'pinnedTagHead' in row.dataset) { event.preventDefault(); poly.ui.menu(event, [{ label: 'Manage tags…', run: () => poly.commands.run('tags.edit') }]); return; }
    if (row?.dataset.pinnedFolder) { event.preventDefault(); projectMenu(event, row.dataset.pinnedFolder); return; }
    const tree = row?.dataset.tree ? treeAt(row) : null;
    if (tree) { event.preventDefault(); treeMenu(event, tree.project, tree.folder); return; }
    if (!row?.dataset.project) return;
    event.preventDefault();
    projectMenu(event, row.dataset.project);
  });
  // Whether the focus came into the list by a key that moves it (arrows, Tab, ↓ from the filter field) or otherwise, kept
  // here: `:focus-visible` cannot tell, since a clicked row matches it too, in Chromium and in WebKit. A focus given back to
  // a row as a menu or dialog closes (on Return, Esc or a click) is not the keyboard's moving it, so it starts no filter.
  const MOVES = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Tab']);
  let byKey = false;
  let rowByKey = false;
  document.addEventListener('pointerdown', () => { byKey = false; }, true);
  document.addEventListener('keydown', event => { byKey = MOVES.has(event.key); }, true);
  list.addEventListener('focusin', () => { rowByKey = byKey; });
  list.addEventListener('keydown', event => {
    const row = event.target;
    if (!row.matches?.('[data-nav]') || modifiedArrow(event)) return;
    if (picked) {
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') moveBy(event.key === 'ArrowDown' ? 1 : -1);
      else if (event.key === ' ' || event.key === 'Enter') drop(true);
      else if (event.key === 'Escape') drop(false);
      else return;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (treeKeys(event)) return;
    if (clearsSelection(event)) return;
    // Pinned's header folds as a machine's row does (→, ←), and on Return or Space, as the button it was.
    if ('pinnedHead' in row.dataset) {
      const folded = !filtering() && pinnedFolded;
      if (event.key === 'Enter' || event.key === ' ' || (!filtering() && ((event.key === 'ArrowRight' && folded) || (event.key === 'ArrowLeft' && !folded)))) {
        event.preventDefault();
        togglePinnedFold();
        return;
      }
    }
    const project = row.dataset.project && shell.projectById(row.dataset.project);
    const pinnedFolder = row.dataset.pinnedFolder && shell.projectById(row.dataset.pinnedFolder);
    const machineFolded = row.dataset.machine ? foldedMachines.has(row.dataset.machine) : null;
    if (machineFolded !== null && (event.key === 'ArrowRight' ? machineFolded : event.key === 'ArrowLeft' && !machineFolded)) toggleMachine(row.dataset.machine);
    else if (event.key === 'ArrowRight' && project && sortedChats(project).length && !isOpen(project)) setOpen(project.id, true, false, { focus: true });
    else if (event.key === 'ArrowLeft' && project && isOpen(project)) setOpen(project.id, false, false, { focus: true });
    else if (event.key === 'ArrowRight' && pinnedFolder && sortedChats(pinnedFolder).length && !isOpen(pinnedFolder)) setOpen(pinnedFolder.id, true, true, { focus: true });
    else if (event.key === 'ArrowLeft' && pinnedFolder && isOpen(pinnedFolder)) setOpen(pinnedFolder.id, false, true, { focus: true });
    else if (event.key === 'ArrowLeft' && row.dataset.subagent) {
      const container = row.closest('.pinned-project-group, .pinned-tag-group, .pinned-folder, .pinned-group, .worktree-group, .project, .one-list') || list;
      (container.querySelector(`.chat-row[data-chat="${CSS.escape(row.dataset.parent || '')}"]:not(.side-chat-row)`)
        || row.closest('.project')?.querySelector('.project-row')
        || row.closest('.pinned-folder')?.querySelector(':scope > .project-row')
        || row.closest('.pinned-project-group, .pinned-tag-group')?.querySelector('.pinned-project-label')
        || row.closest('.pinned-group')?.querySelector('.pinned-heading'))?.focus();
    } else if (event.key === 'ArrowLeft' && row.dataset.chat) {
      (row.closest('.project')?.querySelector('.project-row')
        || row.closest('.pinned-folder')?.querySelector(':scope > .project-row')
        || row.closest('.pinned-project-group, .pinned-tag-group')?.querySelector('.pinned-project-label')
        || row.closest('.pinned-group')?.querySelector('.pinned-heading'))?.focus();
    } else if (event.key === ' ' && movable(row)) pickUp(row);
    // A printable character typed on a row the keyboard reached starts the filter with it (type-select). A row a click
    // left the focus on takes none, as a clicked header in T3 Code or Codex takes none (`rowByKey`); the key is kept from
    // WebKit too, which would write it into the message box where the page's selection was left.
    else if (event.key.length === 1 && /\S/.test(event.key) && !event.metaKey && !event.ctrlKey && !event.altKey) { if (rowByKey) focusFilter(event.key); }
    else return;
    event.preventDefault();
  });
  // Row drag-and-drop (the whole row acts as the drag handle; `dropTarget` resolves drop destinations).
  list.addEventListener('dragstart', event => {
    const row = event.target.closest?.('.chat-row, .project-row, .pinned-project-label');
    if (!row || picked || (!movable(row) && !worktreeDraggable(row))) { if (row) event.preventDefault(); return; }
    endDrag();
    // Use the peers on screen until release, then check the two rows against the latest list in dropOn.
    drag = { row, peers: peers(row), line: null, lineShown: false, redraw: false };
    const kind = row.dataset.pinnedProjectHead ? 'pinned-projects' : row.dataset.pinnedFolder ? 'pinned-folders' : row.dataset.project ? 'projects' : 'chats';
    const id = row.dataset.pinnedProjectHead || row.dataset.pinnedFolder || row.dataset.project || row.dataset.chat;
    event.dataTransfer.setData(SIDEBAR_TYPE, JSON.stringify({ kind, id }));
    if (row.dataset.chat && !row.dataset.parent) {
      event.dataTransfer.setData(CHAT_TYPE, id);
      event.dataTransfer.setData('text/plain', row.title || id);
    }
    event.dataTransfer.effectAllowed = 'copyMove';
    // The drag image is the row as it stands; the row (or grouped pinned project) then dims in its place.
    requestAnimationFrame(() => {
      if (drag?.row !== row) return;
      if (row.dataset.pinnedProjectHead || row.dataset.pinnedFolder) unitOf(row)?.classList.add('dragging');
      else row.classList.add('dragging');
    });
  });
  // Handle both `dragenter` and `dragover`: WebKit checks `dragenter` when entering a child element to decide drop validity.
  for (const type of ['dragenter', 'dragover']) list.addEventListener(type, event => {
    if (!drag || !event.dataTransfer.types.includes(SIDEBAR_TYPE)) return;
    cancelDragLeave();
    edgeScrolling.follow(event);
    const target = dropTarget(event);
    showDrop(target);
    if (!target) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
  });
  list.addEventListener('dragleave', event => {
    if (!drag) return;
    if (event.relatedTarget && list.contains(event.relatedTarget)) return;
    cancelDragLeave();
    dragLeaveTimer = setTimeout(() => {
      dragLeaveTimer = 0;
      if (!drag) return;
      edgeScrolling.stop();
      showDrop(null);
    }, 60);
  });
  list.addEventListener('drop', event => {
    if (!drag || !event.dataTransfer.types.includes(SIDEBAR_TYPE)) return;
    const row = drag.row;
    const { clientX, clientY } = event;
    const target = dropTarget({ clientX, clientY, target: document.elementFromPoint(clientX, clientY) });
    event.preventDefault();
    event.stopPropagation();
    // Clean up drag chrome immediately on release instead of freezing during async persistence.
    endDrag();
    if (target && !target.noop) dropOn(row, target).catch(shell.fail);
  });
  list.addEventListener('dragend', () => endDrag());

  let folderLineShown = false;
  for (const type of ['dragenter', 'dragover']) side.addEventListener(type, event => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    side.classList.add('dropping');
    folderLine ||= list.appendChild(el('div', { class: 'drop-line' }));
    const groups = [...list.querySelectorAll('.project[data-id]')];
    const at = folderIndex(event.clientY);
    const edge = groups[at] ? groups[at].getBoundingClientRect().top : (groups.at(-1)?.getBoundingClientRect().bottom ?? list.getBoundingClientRect().top);
    positionDropLine(folderLine, edge - list.getBoundingClientRect().top + list.scrollTop - 1, folderLineShown);
    folderLineShown = true;
  });
  const clearDrop = () => { side.classList.remove('dropping'); folderLine?.remove(); folderLine = null; folderLineShown = false; };
  side.addEventListener('dragleave', event => { if (!side.contains(event.relatedTarget)) clearDrop(); });
  side.addEventListener('drop', async event => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    const at = orderAt(folderIndex(event.clientY));
    clearDrop();
    const paths = await poly.app.droppedPaths().catch(error => { shell.fail(error); return []; });
    if (paths.length) await addFolders(paths, { at });
  });

  // Mark cached working trees stale on `index` so Worktrees view refreshes them lazily on next draw.
  if (poly.state.projects.length) readPins();
  poly.on('index', () => { for (const entry of trees.values()) entry.fresh = false; readPins(); render(); badge(attentionCounts().needs); });
  poly.on('alerts-off', render);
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
  // Sync every persisted sidebar preference when modified from another window/tab.
  window.addEventListener('storage', event => {
    if (event.key !== null && !event.key.startsWith('poly:')) return;
    syncPref(event.key === null ? null : event.key.slice(5));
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
  // Prune any deleted tag UUIDs from active tag filters (preventing ghost-filter wipeouts) and redraw on settings changes.
  poly.on('settings', () => {
    const valid = new Set((poly.state.settings?.tags || []).map(tag => tag.id));
    for (const id of [...filters.tags]) {
      if (id !== NO_TAG && !valid.has(id)) filters.tags.delete(id);
    }
    if (!valid.size) filters.tags.delete(NO_TAG);
    normalizeTagMatch();
    render();
  });
  poly.on('prefs', event => {
    if (event?.key) syncPref(event.key);
  });
  // On the phone the field stands with its filters, in the sheet they open in (`viewItems`).
  const placeField = () => { if (shell.phone) filterPop.prepend(filterBox); else heading.after(filterBox); };
  poly.on('phone', () => { placeField(); applyPref('chat-group'); render(); });
  if (shell.phone) placeField();
  poly.on('connection', render);
  // The rows' agent marks are drawn from the agents read beside the list (`sharedInputs`): drawn again as they come.
  poly.on('agents', render);
  poly.on('connection', refreshConnectionColors);
  // Refresh displayed shortcut labels once the initial index loads and whenever shortcuts change.
  const firstIndex = poly.on('index', () => { firstIndex(); drawKeys(); });
  poly.on('keys', drawKeys);

  commands.register('chat.new', { title: 'New Chat', key: '⌘N, ⇧⌘O', run: () => newChat() });
  commands.register('chat.open', { run: id => (typeof id === 'string' && id ? shell.ready.then(() => poly.openThread(id, { reveal: true, focus: true })) : false) });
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
  commands.register('sidebar.filter', { title: 'Filter Chats', key: '⌥⌘F', run: () => { if (!poly.state.sidebarShown) commands.run('view.sidebar'); if (historyShown) history.leave(); focusFilter(); return true; } });
  commands.register('sidebar.clear-filters', { title: 'Clear Sidebar Filters', run: () => { if (!filtering()) return false; clearFilters(); return true; } });
  // ⌘1–⌘9: jump to the 1st–9th visible chat in the sidebar (or tab, per `number-target` preference).
  for (let number = 1; number <= 9; number += 1) {
    bind(`⌘${number}`, () => {
      if (poly.store.get('number-target', 'chats') === 'tabs') {
        const tab = poly.tabs.list()[number - 1];
        return tab ? poly.tabs.front(tab.id) : false;
      }
      const id = shownChats()[number - 1];
      if (!id) return false;
      poly.openChat(id, { reveal: true });
      return true;
    });
  }
  // Refresh relative chat ages (including pinned side chats) on window focus rather than running a periodic timer.
  window.addEventListener('focus', () => refreshAges(list));
  render();
}
