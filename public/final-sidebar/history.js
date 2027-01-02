// Unified History view (modeled on Orca's Agent Session History): shows both Poly chats and external CLI sessions
// (Claude Code, Codex, Antigravity) across local and connected remote hosts.
// - Each Poly chat appears once with Poly's icon and the logos of the CLI sessions it used (those sessions nest inside
//   its details rather than duplicating as top-level rows); unattached CLI sessions show their CLI logo with Import
//   and Resume in New Tab actions.
// - Scopes (This folder, Project, All), source filter (All, In Poly, Not in Poly), full-text search (title, ID, path,
//   branch, model, held session IDs), View options (agents, kinds, tags, grouping, hide empty), and a full-page table
//   dialog with sortable columns (Title, Kind, Path, Worktree, Last used, Size, ID).
// - Uniform interaction: click or Space toggles inline details; double-click or Enter runs the primary action (Open for
//   a chat, Import for a session); right-click or ⋯ opens the context menu.
// Loaded lazily by `history.js` on first open. Each machine's CLI sessions come a page at a time from its own index
// (`/api/history/list`, `src/session-index.ts`), filtered, scoped and sorted there as here; asked again every 5 s while
// History is open, an answer that would be the same is a few bytes (Orca's `session-list-fingerprint.ts`).
import { asRead, keepSame, poly, shell } from '../core.js';
import {
  age, agentMark, agentName, baseName, chatMenu, connectionOf, copyText, deleteMany, deleteWords, historySummaries, machineName, plural, summaryOf, tagChips, tagDot, tagNames,
} from '../projects.js';
import { connectionMark, copyResult } from './shared.js';

const { el, icon, menu, toast } = poly.ui;
const PAGE = 250;
// How often an open History asks each machine again: every 5 s, every half second while a machine is still indexing or
// bringing its index up to date.
const ASK_EVERY = 5000;
const ASK_INDEXING = 500;
// Source filter: all entries, Poly chats only, or standalone CLI sessions not held by a Poly chat.
const SHOWS = [['all', 'All'], ['poly', 'In Poly'], ['cli', 'Not in Poly']];
const SORTS = [['updated', 'Last updated'], ['created', 'Created'], ['name', 'Name'], ['size', 'Size']];
const GROUPS = [['date', 'Date'], ['project', 'Project'], ['folder', 'Folder'], ['agent', 'Agent'], ['none', 'None']];
const SCOPES = [['folder', 'This folder'], ['project', 'Project'], ['all', 'All']];
// Session origin kinds reported by the engine (Claude `terminal`/`script`; Codex `terminal`/`ide`/`exec`/`app`/
// `subagent`/`script`/`other`). Ordinary terminal sessions omit a badge on compact rows; the full view lists every kind.
const KINDS = { terminal: 'Terminal', script: 'Script', exec: 'Exec', app: 'Codex app', ide: 'IDE', subagent: 'Sub-agent', other: 'Other' };
const kindLabel = session => (session?.kind === 'app' && session.agent === 'antigravity' ? 'Antigravity app' : KINDS[session?.kind] || '');
// Agents prioritized in History ordering; any other installed ACP agent advertising `session/list` is also queried in parallel.
const HISTORY_AGENTS = ['claude', 'codex', 'antigravity'];
const RESUMABLE_CLI = new Set(['claude', 'codex', 'antigravity', 'opencode', 'kilo']);
const DELETABLE_CLI = new Set(['claude', 'codex', 'antigravity']);
// An agent's entry (`AgentInfo`) on a session's machine: any other agent resumes by the command it names (`resume`) and
// deletes where its last `initialize` offered `session/delete` (`session.delete`).
const agentOnMachine = (machine, agent) => (machine ? poly.state.remoteAgents?.[machine] : poly.state.agents)?.find(item => item.id === agent) || null;
const resumes = (machine, agent) => RESUMABLE_CLI.has(agent) || Boolean(agentOnMachine(machine, agent)?.resume);
const deletes = (machine, agent) => DELETABLE_CLI.has(agent) || agentOnMachine(machine, agent)?.session?.delete === true;
const CLI_NAMES = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' };
const cliName = agent => CLI_NAMES[agent] || agentName(agent);
// Zed's buckets, a week being the ISO week (`threads_archive_view.rs:68-100`).
const BUCKETS = ['Today', 'Yesterday', 'This Week', 'Past Week', 'Older'];

const query = (machine, params) => {
  const search = new URLSearchParams(params);
  if (machine) search.set('connection', machine);
  const text = search.toString();
  return text ? `?${text}` : '';
};
const sessionKey = (machine, agent, id) => `session:${machine || ''}:${agent}:${id}`;
const startOfDay = date => new Date(date.getFullYear(), date.getMonth(), date.getDate());
const mondayOf = date => { const day = startOfDay(date); day.setDate(day.getDate() - ((day.getDay() + 6) % 7)); return day.getTime(); };
function bucketOf(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'Older';
  const today = startOfDay(new Date());
  const day = startOfDay(date).getTime();
  if (day >= today.getTime()) return 'Today';
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  if (day === yesterday.getTime()) return 'Yesterday';
  const thisWeek = mondayOf(today);
  if (mondayOf(date) === thisWeek) return 'This Week';
  const lastWeek = new Date(thisWeek);
  lastWeek.setDate(lastWeek.getDate() - 7);
  if (mondayOf(date) === lastWeek.getTime()) return 'Past Week';
  return 'Older';
}
// Human-readable file size (Finder decimal units) from Claude `fileSize`, Codex rollout `stat`, or chat log size.
function sizeWords(of) {
  if (typeof of?.size !== 'number') return '';
  const units = ['bytes', 'KB', 'MB', 'GB'];
  let value = of.size;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) { value /= 1000; unit += 1; }
  return unit ? `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}` : `${value} bytes`;
}
const when = iso => { const date = new Date(iso); return Number.isNaN(date.getTime()) ? '' : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }); };
const shortId = id => String(id || '').slice(0, 8);
const bare = path => String(path || '').replace(/\/+$/, '');
const inside = (path, folder) => { const a = bare(path); const b = bare(folder); return Boolean(b) && (a === b || a.startsWith(`${b}/`)); };
const SVG = 'http://www.w3.org/2000/svg';
// The "maximize" mark of the full view's button, drawn here: the page's set has none.
function expandIcon() {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', 'M9.5 2.5h4v4M13.5 2.5 9 7M6.5 13.5h-4v-4M2.5 13.5 7 9');
  for (const [name, value] of [['fill', 'none'], ['stroke', 'currentColor'], ['stroke-width', '1.4'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round']]) path.setAttribute(name, value);
  svg.append(path);
  return svg;
}
// Poly's own mark, the app's icon (`icon.svg`), on every row History draws of a chat of Poly's: one mark for each kind.
const polyMark = () => el('span', { class: 'agent-mark poly-mark', title: 'Poly chat', 'aria-hidden': 'true' }, el('img', { src: 'icon.svg', alt: '', width: 14, height: 14, draggable: false }));
// A two-, three- or four-way switch of the page's segmented look (Orca's `VaultScopeSwitch`, a radio group).
function segmented(label, entries, value, set, disabled = () => false, title = () => null) {
  return el('div', { class: 'history-scopes', role: 'radiogroup', 'aria-label': label }, entries.map(([key, words]) => el('button', {
    type: 'button', class: 'history-scope', role: 'radio', 'aria-checked': String(value === key), disabled: disabled(key), title: title(key),
    onclick: () => set(key),
  }, words)));
}

// `ctx`: `state(chat)`, the sidebar's end for a chat's row; `show()` and `hide()`, which give the list's place to History
// and back. Answers `{ leave({ focus }) }`: with `focus` (Esc, Back, History's row again), the focus goes back where it was
// before History opened (`core.js` `returnFocus`), the message box if the person was typing there.
export function mount(host, ctx) {
  let shown = false;
  let focusBack = null;
  let projectScope = null;
  let show = 'all';
  let scope = poly.store.get('history-scope', 'folder');
  let sort = poly.store.get('history-sort', 'updated');
  let groupBy = poly.store.get('history-group', 'date');
  let hideEmpty = poly.store.get('history-hide-empty', false) === true;
  const hiddenKinds = new Set(poly.store.get('history-hidden-kinds', []) || []);
  const hiddenAgents = new Set(poly.store.get('history-hidden-agents', []) || []);
  // Chat tag filter (session-only, not persisted); external CLI sessions carry no tags and are hidden when a tag is active.
  const tagFilter = new Set();
  let limit = PAGE;
  // The rows whose details are open, any number (Orca's `expandedSessionIds`), top rows and nested ones alike.
  const opened = new Set();
  let scrollTo = null;
  let ticket = 0;
  let full = null;
  let asking = null;
  let polling = null;
  const previews = new Map();
  // One entry for each machine: '' is the Mac, else a connection's id. Each listing is a slot: { state, list, error }.
  const machines = new Map();

  const back = el('button', { type: 'button', class: 'icon-btn', title: 'Back to sidebar', 'aria-label': 'Back to sidebar', onclick: () => leave({ focus: true }) }, icon('chevron-left'));
  const field = el('input', { class: 'input history-field', type: 'search', placeholder: 'Search History', 'aria-label': 'Search History by title, ID, path, branch or model', autocomplete: 'off' });
  field.spellcheck = false;
  const viewButton = () => el('button', { type: 'button', class: 'icon-btn history-view', title: 'View options', 'aria-label': 'View options', 'aria-haspopup': 'menu', onclick: event => viewMenu(event.currentTarget) }, icon('filter'));
  const refreshButton = () => el('button', { type: 'button', class: 'icon-btn', title: 'Refresh', 'aria-label': 'Refresh History', onclick: () => readAll({ fresh: true }) }, icon('refresh'));
  const refresh = refreshButton();
  const optionsButton = viewButton();
  const fullButton = el('button', { type: 'button', class: 'icon-btn', title: 'Open full view', 'aria-label': 'Open full view', onclick: () => openFull() }, expandIcon());
  const scopeHost = el('div', { class: 'history-bar' });
  const showHost = el('div', { class: 'history-bar' });
  const count = el('span', { class: 'history-count', role: 'status' });
  const sortButton = () => el('button', { type: 'button', class: 'history-sort', 'aria-haspopup': 'menu', title: 'Sort', onclick: event => sortMenu(event.currentTarget) });
  const sorter = sortButton();
  const listBar = el('div', { class: 'history-list-bar' }, count, sorter);
  const notes = el('div', { class: 'history-notes' });
  const list = el('div', { class: 'history-list', role: 'listbox', 'aria-label': 'History' });
  host.append(el('div', { class: 'history-head' }, back, field, refresh, optionsButton, fullButton), scopeHost, showHost, listBar, notes, list);

  // ---- Reading ---------------------------------------------------------------------------------------------------------
  // Query installed native CLIs, Antigravity, and installed ACP agents in parallel slots; ACP agents without
  // `sessionCapabilities.list` return [] silently and never block other listings.
  function cliAgents(machine) {
    const agents = machine ? poly.state.remoteAgents?.[machine] : poly.state.agents;
    if (!agents?.length) return [...HISTORY_AGENTS];
    const installed = agents.filter(agent => agent.installed).map(agent => agent.id);
    const core = HISTORY_AGENTS.filter(id => installed.includes(id));
    const extra = installed.filter(id => !HISTORY_AGENTS.includes(id));
    return [...core, ...extra];
  }
  // A listing asked again replaces the one before it: an older answer that lands later is dropped.
  function readSlot(entry, name, path, apply) {
    // A listing read again keeps showing what it last gave until its answer comes.
    const slot = { state: 'reading', list: entry[name]?.list || [], error: null };
    entry[name] = slot;
    const run = ticket;
    poly.get(path).then(answer => {
      if (run !== ticket || entry[name] !== slot) return;
      Object.assign(slot, { state: 'done', list: apply(Array.isArray(answer) ? answer : []) });
      draw();
    }, error => {
      if (run !== ticket || entry[name] !== slot) return;
      Object.assign(slot, { state: 'failed', error });
      draw();
    });
  }
  const readChats = entry => readSlot(entry, 'chats', `/api/history/chats${query(entry.id, {})}`, chats => {
    for (const chat of chats) historySummaries.set(chat.id, chat);
    return chats;
  });
  // What a machine's sessions are asked for, from what History shows: the search words (on another machine, less those
  // its name holds, which every row there answers to, `placeOf`), the scope (this folder only on its own machine), Show,
  // the sort and the View options.
  function listParams(entry) {
    const named = entry.id ? machineName(entry.id).toLowerCase() : '';
    const words = field.value.trim().toLowerCase().split(/\s+/).filter(word => word && !(named && named.includes(word)));
    const now = scopeIn();
    const place = now === 'folder' ? ((entry.id || '') === (poly.state.project?.connection || '') ? { scope: 'folder', folder: scopeFolder() } : { scope: 'none' })
      : now === 'project' ? { scope: 'project', project: scopeProject() } : { scope: 'all' };
    return {
      q: words.join(' '), ...place, sessions: show !== 'poly' && !tagFilter.size ? '1' : '0', sort,
      hideAgents: [...hiddenAgents].join(','), hideKinds: [...hiddenKinds].join(','), hideEmpty: hideEmpty ? '1' : '',
    };
  }
  const listKey = entry => JSON.stringify(listParams(entry));
  // One machine's sessions: its first page (`fresh`: each agent read again first); the next page (`more`); or, `quiet`,
  // the pages held asked again with the version they gave, changed only where the machine's sessions did.
  function readList(entry, { more = false, fresh = false, quiet = false } = {}) {
    if (entry.away) return;
    const slot = entry.list || (entry.list = { state: 'reading', answered: false, rows: [], held: [], children: [], next: null, count: 0, more: 0, total: 0, kinds: [], indexing: [], failed: [], version: null, key: null, error: null, busy: false, ask: 0 });
    const params = listParams(entry);
    const key = JSON.stringify(params);
    if (more && (slot.next === null || slot.key !== key)) return;
    const same = quiet && slot.key === key && slot.answered;
    const size = more ? PAGE : same ? Math.max(PAGE, slot.rows.length) : PAGE;
    // History opened, Refresh, and the asking again while open bring the index up to date first; a search typed does not.
    const wait = !more && (quiet || fresh || !slot.answered);
    const asked = { ...params, offset: String(more ? slot.next : 0), limit: String(size), ...(fresh ? { fresh: '1' } : {}), ...(wait ? { wait: '1' } : {}), ...(same && slot.version ? { version: slot.version } : {}) };
    const ask = ++slot.ask;
    const run = ticket;
    slot.key = key;
    slot.busy = true;
    if (!more && !same) slot.state = 'reading';
    poly.get(`/api/history/list${query(entry.id, asked)}`).then(answer => {
      if (run !== ticket || entry.list !== slot || slot.ask !== ask) return;
      slot.busy = false;
      slot.state = 'done';
      slot.error = null;
      slot.syncing = answer?.syncing || [];
      if (answer?.unchanged) { slot.version = answer.version; keepAsking(); return; }
      const fields = { next: answer.next, count: answer.count, more: answer.more, total: answer.total, indexing: answer.indexing || [], failed: answer.failed || [] };
      if (more) {
        const known = new Set(slot.rows.map(row => `${row.agent}:${row.id}`));
        Object.assign(slot, fields, { rows: [...slot.rows, ...answer.rows.filter(row => !known.has(`${row.agent}:${row.id}`))], children: [...slot.children, ...answer.children], version: null });
      } else {
        Object.assign(slot, fields, { answered: true, rows: answer.rows, held: answer.held, children: answer.children, kinds: answer.kinds, version: answer.version });
      }
      draw();
      keepAsking();
    }, error => {
      if (run !== ticket || entry.list !== slot || slot.ask !== ask) return;
      Object.assign(slot, { busy: false, state: 'failed', error });
      draw();
      keepAsking();
    });
  }
  function readMachine(entry, { fresh = false } = {}) {
    if (entry.away) return;
    readChats(entry);
    readList(entry, { fresh });
  }
  function readAll({ fresh = false } = {}) {
    ticket += 1;
    machines.clear();
    for (const id of ['', ...(poly.state.connections || []).map(connection => connection.id)]) {
      const entry = { id, away: Boolean(id) && connectionOf(id)?.state !== 'connected' };
      machines.set(id, entry);
      readMachine(entry, { fresh });
    }
    draw();
  }
  // What History shows changed (words, scope, Show, sort, View options, the chat in front): each machine is asked
  // again, a moment after the last change, so typing asks once.
  function askAgain() {
    clearTimeout(asking);
    asking = setTimeout(() => {
      asking = null;
      if (!shown) return;
      for (const entry of machines.values()) if (!entry.away && listKey(entry) !== entry.list?.key) readList(entry);
    }, 120);
  }
  // While History is open each machine is asked again, sooner while one is still indexing.
  function keepAsking() {
    clearTimeout(polling);
    if (!shown) return;
    const indexing = [...machines.values()].some(entry => entry.list?.indexing?.length || entry.list?.syncing?.length || entry.list?.state === 'reading');
    polling = setTimeout(() => {
      polling = null;
      if (!shown) return;
      for (const entry of machines.values()) if (!entry.away && entry.list && !entry.list.busy) readList(entry, { quiet: true });
      keepAsking();
    }, indexing ? ASK_INDEXING : ASK_EVERY);
  }

  // ---- What is listed ----------------------------------------------------------------------------------------------
  const chatListed = (machine, chatId) => Boolean(machines.get(machine)?.chats?.list.some(chat => chat.id === chatId));
  // Resolve whether a CLI session is still held by a listed Poly chat. Uses live chat state rather than the initial scan
  // alone so deleting a chat immediately releases its sessions without requiring a reload.
  const holderOf = item => (item.session.chat && chatListed(item.machine, item.session.chat) ? item.session.chat : null);
  // Every session of every machine read, sub-agents among them.
  function allSessions() {
    const items = [];
    const seen = new Set();
    for (const entry of machines.values()) {
      if (entry.away || !entry.list) continue;
      for (const session of [...entry.list.rows, ...entry.list.held, ...entry.list.children]) {
        const key = sessionKey(entry.id, session.agent, session.id);
        if (seen.has(key)) continue;
        seen.add(key);
        items.push({ kind: 'session', machine: entry.id, session, key });
      }
    }
    return items;
  }
  // Build the unfiltered row list: Poly chats (nesting their held CLI sessions newest-first) and unattached CLI sessions
  // (nesting any sub-agent sessions under their parent), as the Show switch (`showing`) has them.
  function collect(showing = show) {
    const items = [];
    const sessions = allSessions();
    const held = new Map();
    const children = new Map();
    for (const item of sessions) {
      if (holderOf(item)) {
        const key = `${item.machine}\u0000${item.session.chat}`;
        if (!held.has(key)) held.set(key, []);
        held.get(key).push(item);
      }
      if (item.session.parent) {
        const key = sessionKey(item.machine, item.session.agent, item.session.parent);
        if (!children.has(key)) children.set(key, []);
        children.get(key).push(item);
      }
    }
    const withChildren = item => ({ ...item, children: children.get(item.key) || [] });
    const parents = new Set(sessions.map(item => item.key));
    if (showing !== 'cli') {
      for (const entry of machines.values()) {
        if (entry.away) continue;
        for (const chat of entry.chats?.list || []) {
          const mine = (held.get(`${entry.id}\u0000${chat.id}`) || []).map(withChildren)
            .sort((a, b) => String(b.session.updatedAt).localeCompare(String(a.session.updatedAt)));
          items.push({ kind: 'chat', machine: entry.id, chat, key: `chat:${chat.id}`, held: mine });
        }
      }
    }
    if (showing !== 'poly') {
      for (const item of sessions) {
        if (holderOf(item)) continue;
        // A sub-agent stands under its parent where its parent is listed; alone where it is not, or where it is searched.
        const child = Boolean(item.session.parent) && parents.has(sessionKey(item.machine, item.session.agent, item.session.parent));
        items.push({ ...withChildren(item), child });
      }
    }
    return items;
  }
  const projectOf = item => (item.kind === 'chat' ? item.chat.project : item.session.project);
  // The agents a row stands for: a session's CLI; a chat's own agent and each agent of the sessions it went through.
  const agentsOf = item => (item.kind === 'chat' ? [...new Set([item.chat.agent, ...item.held.map(entry => entry.session.agent)].filter(Boolean))] : [item.session.agent]);
  const folderOf = item => (item.kind === 'chat' ? item.chat.checkout?.folder || shell.projectById(item.chat.project)?.path || '' : item.session.folder || '');
  // A Claude session whose file names no folder Poly could find (`importer.ts` `listAllSessions`): listed with its ID and
  // log; nothing that needs its folder (Import, Resume) can act on it.
  const unplaced = item => item.kind === 'session' && item.session.folder === null;
  const UNPLACED = 'Folder unknown';
  const UNPLACED_WHY = "Folder unknown: this session's file names no folder to resume it in";
  const folderName = item => baseName(folderOf(item)) || (unplaced(item) ? UNPLACED : '');
  const projectWords = id => { const project = shell.projectById(id); return project ? (project.connection ? `${project.name} ${machineName(project.connection)}` : project.name) : ''; };
  // Display path prefixed with "{machine}:" on remote hosts.
  const placeOf = item => (unplaced(item) ? UNPLACED : item.machine ? `${machineName(item.machine)}:${folderOf(item)}` : folderOf(item));
  const timeOf = item => { const of = item.kind === 'chat' ? item.chat : item.session; return sort === 'created' ? of.createdAt || of.updatedAt : of.updatedAt; };
  const titleOf = item => (item.kind === 'chat' ? item.chat.title || 'New chat' : item.session.title || 'Untitled');
  // Name sorts as each machine sorts its sessions (`session-index.ts` `nameKey`), so their pages join in place: the title
  // as shown, its accents dropped, lowercased, compared code point by code point (as SQLite compares text).
  const nameKey = item => titleOf(item).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
  const byCodePoint = (a, b) => {
    for (let at = 0; at < a.length && at < b.length; at++) {
      const x = a.codePointAt(at);
      const y = b.codePointAt(at);
      if (x !== y) return x - y;
      if (x > 0xffff) at++;
    }
    return a.length - b.length;
  };
  const archivedOf = item => Boolean(item.kind === 'chat' ? item.chat.archived : item.session.archived);
  const treeWords = item => (item.kind === 'chat' ? item.chat.checkout?.tree?.name || item.chat.checkout?.branch || '' : item.session.worktree?.name || item.session.branch || '');
  // Linked worktree name only (empty for primary checkouts), used in the Worktree column and chat details.
  const worktreeWords = item => (item.kind === 'chat' ? (item.chat.checkout?.tree && !item.chat.checkout.tree.primary ? item.chat.checkout.tree.name : '') : item.session.worktree?.name || '');
  // Searchable text per row (title, ID, agent, branch, model, folder, log path). Caches each object's static fields in a
  // WeakMap while appending held session fields dynamically as session scans arrive.
  const searchText = new WeakMap();
  function searched(item) {
    const owner = item.chat || item.session;
    let text = searchText.get(owner);
    if (text === undefined) {
      const parts = item.kind === 'chat'
        ? [item.chat.title, item.chat.id, projectWords(item.chat.project), item.chat.checkout?.branch, item.chat.checkout?.tree?.name, folderOf(item), 'poly', item.chat.agent, cliName(item.chat.agent), item.chat.agent === 'antigravity' ? 'agy' : '']
        : [item.session.title, item.session.id, item.session.agent, cliName(item.session.agent), item.session.agent === 'antigravity' ? 'agy' : '', item.session.branch, item.session.model, item.session.worktree?.name, placeOf(item), item.session.log,
          kindLabel(item.session), projectWords(item.session.project)];
      text = parts.filter(Boolean).join(' ').toLowerCase();
      searchText.set(owner, text);
    }
    if (item.kind !== 'chat') return text;
    const extra = [
      ...tagNames(item.chat.tags),
      ...item.held.flatMap(entry => [entry.session.id, entry.session.title, entry.session.log, entry.session.model, cliName(entry.session.agent)]),
    ];
    return extra.length ? `${text} ${extra.filter(Boolean).join(' ').toLowerCase()}` : text;
  }
  // Scope matching: "This folder" matches the active chat/project folder; "Project" matches any worktree or subfolder
  // belonging to the selected project.
  const scopeFolder = () => bare(poly.state.chat?.cwd || shell.chatSummary(poly.state.chatId)?.checkout?.folder || poly.state.project?.path || '');
  const scopeProject = () => projectScope || poly.state.project?.id || null;
  const scopeIn = () => (scope === 'folder' && !scopeFolder() ? (scopeProject() ? 'project' : 'all') : scope === 'project' && !scopeProject() ? 'all' : scope);
  function inScope(item) {
    const now = scopeIn();
    if (now === 'project') return projectOf(item) === scopeProject();
    if (now === 'folder') return (item.machine || '') === (poly.state.project?.connection || '') && inside(folderOf(item), scopeFolder());
    return true;
  }
  // Hide empty sessions, off unless chosen (Orca's `DEFAULT_AI_VAULT_HIDE_EMPTY_SESSIONS`): a session with no message in
  // it (Orca's `isAiVaultSessionResumableContent`), read here as one whose CLI gives it no first prompt, Codex's empty
  // `preview` (Claude Code's own listing leaves such sessions out), or an empty file; one with sub-agents is kept, as Orca
  // keeps a session with sub-agent transcripts (`isAiVaultSessionRecoverableEmpty`).
  const empty = item => item.kind === 'session' && !item.children?.length && (!item.session.title || item.session.size === 0);
  // Filter by session origin kind and archived status (Poly vs CLI filtering is handled by the top Show switch).
  const kindShown = item => (archivedOf(item) ? !hiddenKinds.has('archived') : item.kind === 'chat' || !hiddenKinds.has(item.session.kind || 'other'));
  // The IDs a row answers to when one is typed whole: a session's own; a chat's own and those of the sessions it holds.
  const idsOf = item => (item.kind === 'chat' ? [item.chat.id, ...item.held.map(entry => entry.session.id)] : [item.session.id]);
  // The rows shown and, while searching in a narrower scope, how many more All would show (`more`).
  function filtered() {
    const words = field.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const all = collect();
    const hit = item => words.every(word => searched(item).includes(word));
    const viewed = item => agentsOf(item).some(agent => !hiddenAgents.has(agent))
      && kindShown(item)
      && (!tagFilter.size || (item.kind === 'chat' && (item.chat.tags || []).some(id => tagFilter.has(id))))
      && (!hideEmpty || !empty(item));
    // A word that is a session's or a chat's whole ID finds it on every machine, whatever the scope, Show and View options.
    const named = item => words.some(word => idsOf(item).some(id => String(id).toLowerCase() === word)) && hit(item);
    const exact = words.length ? (show === 'all' ? all : collect('all')).filter(named) : [];
    const found = new Set(exact.map(item => item.key));
    // Searching, a sub-agent that matches stands on its own (as Orca's search lists hits as given).
    const items = [...exact, ...all.filter(item => !found.has(item.key) && (words.length || !item.child) && inScope(item) && viewed(item) && (!words.length || hit(item)))];
    // What All would add to a search here: the chats here, and each machine's sessions as it counts them.
    const lists = [...machines.values()].filter(entry => !entry.away && entry.list?.answered).map(entry => entry.list);
    const more = (words.length && scopeIn() !== 'all' ? all.filter(item => item.kind === 'chat' && !found.has(item.key) && !inScope(item) && viewed(item) && hit(item)).length : 0)
      + lists.reduce((sum, list) => sum + list.more, 0);
    const size = item => (item.kind === 'session' ? item.session.size : item.chat.size) ?? -1;
    const names = new Map();
    const nameOf = item => { if (!names.has(item)) names.set(item, nameKey(item)); return names.get(item); };
    const order = (a, b) => (sort === 'name'
      ? byCodePoint(nameOf(a), nameOf(b))
      : sort === 'size' ? size(b) - size(a)
        : String(timeOf(b)).localeCompare(String(timeOf(a))));
    items.sort(order);
    // A machine with more pages to give holds back the rows that sort after the last one it gave, until it gives them.
    const ends = [...machines.values()].filter(entry => !entry.away && entry.list?.next != null && entry.list.rows.length)
      .map(entry => ({ kind: 'session', machine: entry.id, session: entry.list.rows[entry.list.rows.length - 1] }));
    const cut = ends.length ? items.findIndex(item => ends.some(end => order(item, end) > 0)) : -1;
    const chats = all.filter(item => item.kind === 'chat').length;
    const sessions = show === 'poly' ? 0 : lists.reduce((sum, list) => sum + list.total, 0);
    const counted = ends.length ? items.filter(item => item.kind === 'chat').length + lists.reduce((sum, list) => sum + list.count, 0) : items.length;
    return { total: (show === 'cli' ? 0 : chats) + sessions, more, counted, pending: ends.length > 0, items: cut < 0 ? items : items.slice(0, cut) };
  }
  // Group sorted items by Date, Project, Folder, Agent, or None.
  function grouped(items) {
    if (groupBy === 'none') return [{ key: 'none', heading: null, items }];
    const groups = new Map();
    const add = (key, heading, item, title = null) => { if (!groups.has(key)) groups.set(key, { heading, title, items: [] }); groups.get(key).items.push(item); };
    for (const item of items) {
      if (groupBy === 'project') {
        const id = projectOf(item);
        if (id) add(`project:${id}`, projectWords(id) || baseName(id), item);
        else add(`folder:${placeOf(item)}`, folderName(item), item, placeOf(item));
      } else if (groupBy === 'folder') add(`folder:${placeOf(item)}`, folderName(item) || 'No folder', item, placeOf(item));
      // The heading named by the agent alone, as Orca's `getGroupIdentity` names it; a Poly chat is told by its own mark.
      else if (groupBy === 'agent') { const agent = agentsOf(item)[0]; add(`agent:${agent}`, cliName(agent), item); }
      else add(bucketOf(timeOf(item)), bucketOf(timeOf(item)), item);
    }
    const rank = key => {
      if (groupBy === 'date') return BUCKETS.indexOf(key);
      if (groupBy === 'agent') { const at = [...HISTORY_AGENTS, ...(poly.state.agents || []).map(agent => agent.id)].findIndex(id => `agent:${id}` === key); return at < 0 ? Infinity : at; }
      if (groupBy === 'folder') return 0;
      const at = shell.ordered(poly.state.projects).findIndex(project => `project:${project.id}` === key);
      return at < 0 ? Infinity : at;
    };
    return [...groups.entries()].sort(([a], [b]) => (rank(a) - rank(b)) || (groupBy === 'folder' ? 0 : a.localeCompare(b))).map(([key, value]) => ({ key, ...value }));
  }

  // ---- Drawing ---------------------------------------------------------------------------------------------------------
  // What View options changed from its defaults, for the button's filled look and for Reset view (Orca's
  // `countAiVaultViewAdjustments`).
  const differs = () => Boolean(hiddenAgents.size || hiddenKinds.size || tagFilter.size || groupBy !== 'date' || hideEmpty);
  // A row's mark: Poly's for a chat of Poly's, the CLI's own logo for a session.
  const markOf = item => el('span', { class: 'chat-mark' }, item.kind === 'chat' ? polyMark() : agentMark(item.session.agent));
  // Session agent logos for a Poly chat (oldest first), falling back to chat agents when session listings have not loaded.
  const logosOf = item => {
    const held = [...item.held].reverse();
    const agents = held.length ? held.map(entry => entry.session.agent) : agentsOf(item);
    const title = held.length ? item.held.map(entry => `${cliName(entry.session.agent)} · ${shortId(entry.session.id)}`).join('\n') : agents.map(cliName).join(', ');
    return el('span', { class: 'hist-logos', title: title || null }, agents.map(agent => agentMark(agent)));
  };
  function placeNode(item) {
    const gone = item.kind === 'session' && item.session.gone;
    const name = (item.kind === 'chat' ? projectWords(item.chat.project) || baseName(folderOf(item)) : folderName(item)) || 'No folder';
    return el('span', { class: `hist-place${gone ? ' gone' : ''}`, title: placeOf(item) }, item.machine ? connectionMark(item.machine) : null, gone ? `${name} · Folder gone` : name);
  }
  // Compact row subtitle tailored to sidebar width (size and full ID live in details and the full-view columns): for a
  // Poly chat, session logos, tags, project, and tree; for a CLI session, CLI name, non-terminal kind, folder, tree, and sub-agents.
  const isSideChat = chat => Boolean(chat?.sideParent && !String(chat.sideParent).startsWith('session:'));
  function lineOf(item) {
    const parts = [];
    if (item.kind === 'chat') {
      parts.push(logosOf(item));
      if (isSideChat(item.chat)) {
        parts.push(el('span', { class: 'hist-kind hist-side-badge', title: item.chat.sideParentTitle ? `Side chat of ${item.chat.sideParentTitle}` : 'Side chat' }, 'Side chat'));
      }
      // Its tags by name, as the sidebar's row has them (`projects.js` `tagChips`).
      const tags = tagChips(item.chat.tags);
      if (tags) parts.push(tags);
    } else {
      parts.push(el('span', { class: 'hist-kind' }, cliName(item.session.agent)));
      const kind = item.session.kind && item.session.kind !== 'terminal' ? kindLabel(item.session) : '';
      if (kind) parts.push(el('span', { class: 'hist-kind' }, kind));
    }
    if (archivedOf(item)) parts.push(el('span', { class: 'hist-kind' }, 'Archived'));
    parts.push(placeNode(item));
    const tree = treeWords(item);
    if (tree) parts.push(el('span', { class: 'hist-tree', title: tree }, icon('branch'), el('span', { class: 'hist-tree-words' }, tree)));
    if (item.kind === 'session' && item.children?.length) parts.push(el('span', { class: 'hist-size' }, plural(item.children.length, 'sub-agent', 'sub-agents')));
    return el('span', { class: 'hist-line' }, parts);
  }
  const endOf = item => (item.kind === 'chat' ? ctx.state(item.chat) : el('span', { class: 'age' }, age(item.session.updatedAt)));
  // The full view's Kind: "Side chat", "Poly chat", or the CLI's name and its kind where it is not a terminal's.
  const kindWords = item => [
    item.kind === 'chat' ? (isSideChat(item.chat) ? 'Side chat' : 'Poly chat') : cliName(item.session.agent),
    item.kind === 'session' && item.session.kind !== 'terminal' ? kindLabel(item.session) : '',
    archivedOf(item) ? 'Archived' : '',
  ].filter(Boolean).join(' · ');
  const idWords = item => (item.kind === 'session' ? shortId(item.session.id) : item.held.length ? `${shortId(item.held[0].session.id)}${item.held.length > 1 ? ` +${item.held.length - 1}` : ''}` : '');
  // The item of a row by its key as last drawn, for its clicks: a row kept because it reads the same (`keepSame`) was
  // drawn from the item as it was then.
  const drawnItems = new Map();
  const latest = item => drawnItems.get(item.key) || item;
  // Uniform row bindings: click/Space toggles details, double-click/Enter runs the primary action, right-click/⋯ opens menu.
  function bindRow(row, item, top) {
    drawnItems.set(item.key, item);
    row.addEventListener('click', event => { if (!event.target.closest('button, a')) toggle(latest(item)); });
    row.addEventListener('dblclick', event => { if (!event.target.closest('button, a')) mainAction(latest(item)); });
    row.addEventListener('contextmenu', event => { event.preventDefault(); itemMenu(event, latest(item)); });
    row.addEventListener('keydown', event => {
      if (event.target !== row || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === 'Enter' && !event.repeat) { event.preventDefault(); mainAction(latest(item)); }
      else if (event.key === ' ') { event.preventDefault(); toggle(latest(item)); }
    });
    if (top) row.dataset.top = '';
  }
  function moreButton(item) {
    return el('button', { type: 'button', class: 'icon-btn', title: 'More', 'aria-label': `${titleOf(item)} options`, 'aria-haspopup': 'menu', 'aria-expanded': 'false', onclick: event => { event.stopPropagation(); itemMenu(event.currentTarget, latest(item)); } }, icon('more'));
  }
  function rowOf(item, wide) {
    const open = opened.has(item.key);
    const title = titleOf(item);
    const kindClass = item.kind === 'chat' ? ' is-poly' : '';
    const row = wide
      ? el('div', { class: `hist-cells${kindClass}${open ? ' selected' : ''}`, role: 'option', tabIndex: -1, 'aria-selected': String(open), 'aria-expanded': String(open), dataset: { key: item.key } },
        el('span', { class: 'hist-cell hist-name', title }, markOf(item), el('span', { class: 'chat-title' }, title), item.kind === 'chat' ? tagChips(item.chat.tags) : null),
        el('span', { class: 'hist-cell hist-kind-cell' }, item.kind === 'chat' ? logosOf(item) : null, kindWords(item)),
        el('span', { class: 'hist-cell hist-path', title: placeOf(item) }, el('bdi', null, placeOf(item))),
        el('span', { class: 'hist-cell' }, worktreeWords(item)),
        el('span', { class: 'hist-cell hist-time', title: when(timeOf(item)) }, endOf(item)),
        el('span', { class: 'hist-cell hist-num' }, sizeWords(item.kind === 'session' ? item.session : item.chat)),
        el('span', { class: 'hist-cell hist-id', title: item.kind === 'session' ? item.session.id : item.held.map(entry => entry.session.id).join('\n') || null }, idWords(item)),
        el('span', { class: 'hist-cell hist-tools' }, moreButton(item)))
      : el('div', { class: `side-row hist-row${kindClass}${open ? ' selected' : ''}`, role: 'option', tabIndex: -1, 'aria-selected': String(open), 'aria-expanded': String(open), title, dataset: { key: item.key } },
        markOf(item), el('span', { class: 'hist-title' }, el('span', { class: 'chat-title' }, title)), el('span', { class: 'row-gap' }),
        el('span', { class: 'row-end' }, endOf(item)), el('span', { class: 'row-tools' }, moreButton(item)), lineOf(item));
    bindRow(row, item, true);
    if (!open) return row;
    return el('div', { class: 'hist-item', dataset: { key: item.key } }, row, detailOf(item));
  }
  // A session nested under the chat that holds it, or under its parent (Orca's sub-agent line): its CLI's logo, its
  // title, its id's head, its size and age; the same rule as every row (a click opens its facts in place). Its logo names
  // its CLI, so the line does not again; where the line is short of room its id gives way and its size stays whole, as
  // Orca's line truncates its label and keeps its count (`AiVaultSessionSubagents.tsx`).
  function nestedRow(item) {
    const open = opened.has(item.key);
    const { session } = item;
    const row = el('div', { class: `side-row hist-sub${open ? ' selected' : ''}`, role: 'option', tabIndex: -1, 'aria-expanded': String(open), title: session.title || cliName(session.agent), dataset: { key: item.key } },
      el('span', { class: 'chat-mark' }, agentMark(session.agent)),
      el('span', { class: 'chat-title' }, session.title || cliName(session.agent)), el('span', { class: 'row-gap' }),
      el('span', { class: 'row-end' }, el('span', { class: 'age' }, age(session.updatedAt))), el('span', { class: 'row-tools' }, moreButton(item)),
      el('span', { class: 'hist-line' }, [el('span', { class: 'hist-id-words', title: session.id }, shortId(session.id)),
        sizeWords(session) ? el('span', { class: 'hist-size' }, sizeWords(session)) : null, archivedOf(item) ? el('span', { class: 'hist-kind' }, 'Archived') : null]));
    bindRow(row, item, false);
    if (!open) return row;
    return el('div', { class: 'hist-item nested', dataset: { key: item.key } }, row,
      el('div', { class: 'hist-open' }, factsOf(item), item.children?.length ? subsOf(plural(item.children.length, 'sub-agent', 'sub-agents'), item.children) : null));
  }
  const subsOf = (heading, items) => el('div', { class: 'hist-subs' }, el('h3', { class: 'group-title' }, heading), items.map(nestedRow));
  // Expanded metadata table (path, worktree, branch, model/agents, timestamps, size, session ID, log path).
  function factsOf(item) {
    let facts;
    if (item.kind === 'chat') {
      const { chat } = item;
      facts = [
        ...(isSideChat(chat) ? [['Type', chat.sideParentTitle ? `Side chat of ${chat.sideParentTitle}` : 'Side chat']] : []),
        ['Project', projectWords(chat.project)],
        ['Path', placeOf(item)],
        ['Worktree', worktreeWords(item)],
        ['Branch', chat.checkout?.branch || ''],
        ['Agents', agentsOf(item).map(cliName).join(', ')],
        ['Last used', when(chat.updatedAt)],
        ['Created', when(chat.createdAt)],
        ['Size', sizeWords(chat)],
      ];
    } else {
      const { session } = item;
      facts = [
        ['Path', placeOf(item) + (session.gone ? ' (folder gone)' : '')],
        ['Worktree', session.worktree ? `${session.worktree.name} · worktree of ${baseName(session.worktree.main) || session.worktree.main}` : ''],
        ['Branch', session.branch || ''],
        ['Model', session.model || ''],
        ['Last used', when(session.updatedAt)],
        ['Created', when(session.createdAt)],
        ['Size', sizeWords(session)],
        ['Session ID', session.id],
        ['Log', session.log || ''],
      ];
    }
    return el('dl', { class: 'hist-facts' }, facts.filter(([, value]) => value).flatMap(([name, value]) => [el('dt', null, name), el('dd', { title: value }, el('bdi', null, value))]));
  }
  // A row's details in place (Orca's `AiVaultSessionDetails`): its actions first, its main one primary and named for what
  // it does; then its facts; for a session its last turn and its sub-agents; for a chat the CLI sessions it went through.
  function detailOf(item) {
    if (item.kind === 'chat') {
      const { chat } = item;
      const side = isSideChat(chat);
      return el('div', { class: 'hist-open' },
        el('div', { class: 'row hist-actions' },
          el('button', { type: 'button', class: 'btn btn-primary', onclick: () => openChat(latest(item).chat) }, side ? 'Open side chat' : 'Open'),
          side && chat.sideParent ? el('button', { type: 'button', class: 'btn', onclick: () => openChat(latest(item).chat.sideParent) }, 'Open parent chat') : null),
        factsOf(item),
        item.held.length ? subsOf(plural(item.held.length, 'CLI session', 'CLI sessions'), item.held) : null);
    }
    const { session } = item;
    const preview = previews.get(item.key);
    const previewParts = !preview ? ['Loading…'] : preview.error ? [preview.error]
      : [preview.lastMessage && [el('strong', null, 'You: '), asRead(preview.lastMessage), '\n\n'], preview.lastReply && [el('strong', null, `${agentName(session.agent)}: `), preview.lastReply]].flat().filter(Boolean);
    const words = previewParts.length ? previewParts : ['No message preview available.'];
    const gone = session.gone ? `There is no folder at ${session.folder}` : unplaced(item) ? UNPLACED_WHY : null;
    // Import first, the row's main action (today's Continue in Poly, named for what it does): a Poly chat that continues
    // the session. Resume in New Tab beside it (Orca's "Resume in New Chat"): the session itself in an agent-session tab.
    return el('div', { class: 'hist-open' },
      el('div', { class: 'row hist-actions' },
        el('button', { type: 'button', class: 'btn btn-primary', disabled: Boolean(gone), title: gone || 'Bring this session into a Poly chat', onclick: () => importSession(latest(item)) }, 'Import'),
        el('button', { type: 'button', class: 'btn', disabled: Boolean(gone), title: gone, onclick: () => openTab(latest(item)) }, 'Resume in New Tab')),
      factsOf(item),
      el('pre', { class: 'preview' }, ...words),
      item.children?.length ? subsOf(plural(item.children.length, 'sub-agent', 'sub-agents'), item.children) : null);
  }
  function failure(words, cliWords, retry) {
    return el('div', { class: 'pick-state failed' },
      el('span', { class: 'spacer' }, words, cliWords ? el('span', { class: 'hist-cli-words' }, cliWords) : null),
      el('button', { type: 'button', class: 'btn', onclick: retry }, 'Retry'));
  }
  // Status banners at the top of the list: disconnected remote hosts and failed listings with Retry buttons.
  function noteNodes() {
    const top = [];
    for (const entry of machines.values()) {
      const on = entry.id ? ` on ${machineName(entry.id)}` : '';
      if (entry.away) { top.push(el('p', { class: 'pick-state' }, connectionMark(entry.id), `${machineName(entry.id)} is not connected.`)); continue; }
      if (entry.chats?.state === 'failed') top.push(failure(entry.chats.error.message, null, () => { readChats(entry); draw(); }));
      const list = entry.list;
      if (list?.state === 'failed') top.push(failure([connectionMark(entry.id), `Couldn't read the sessions${on}.`], list.error.message, () => { readList(entry, { fresh: true }); draw(); }));
      for (const { agent, message } of list?.failed || []) {
        top.push(failure([connectionMark(entry.id), `Couldn't read ${cliName(agent)}'s sessions${on}.`], message, () => { readList(entry, { fresh: true }); draw(); }));
      }
    }
    return top;
  }
  function readingNodes() {
    const reading = [];
    for (const entry of machines.values()) {
      if (entry.away) continue;
      const on = entry.id ? ` on ${machineName(entry.id)}` : '';
      // Before a machine's first answer, each of its agents; then those it is still indexing.
      const agents = !entry.list?.answered ? (entry.list?.state === 'failed' ? [] : cliAgents(entry.id)) : entry.list.indexing;
      for (const agent of agents) reading.push(el('p', { class: 'pick-state' }, connectionMark(entry.id), el('span', { class: 'spinner' }), `Reading ${cliName(agent)}'s sessions${on}…`));
    }
    return reading;
  }
  // The rows, grouped, the first `limit` of them; Show more; the empty words.
  function listNodes(items, wide, pending = false) {
    const nodes = [];
    for (const groupEntry of grouped(items.slice(0, limit))) {
      if (groupEntry.heading !== null) nodes.push(el('h3', { class: 'group-title hist-group', title: groupEntry.title || null }, groupEntry.heading, el('span', { class: 'hist-group-count' }, String(groupEntry.items.length))));
      for (const item of groupEntry.items) nodes.push(rowOf(item, wide));
    }
    if (items.length > limit || pending) nodes.push(el('button', { type: 'button', class: 'side-row show-more', onclick: () => { limit += PAGE; draw(); } }, 'Show more'));
    return nodes;
  }
  function emptyNodes(total, reading, more) {
    if (reading.length) return [];
    if (!total) return [el('p', { class: 'side-empty' }, show === 'poly' ? 'No Poly chats yet' : show === 'cli' ? 'Every session is in Poly' : 'No chats or sessions yet')];
    const widen = scopeIn() !== 'all' && !more ? el('button', { type: 'button', class: 'btn', onclick: () => setScope('all') }, 'Search all') : null;
    return [el('p', { class: 'side-empty' }, field.value.trim() ? 'No matches' : 'Nothing here'), widen ? el('p', { class: 'side-empty' }, widen) : null].filter(Boolean);
  }
  // Search hits the scope leaves out, after the rows, a click from showing them all (Orca scopes its search and says
  // nothing of the rest), while listings still come in too.
  const widenNodes = more => (more ? [el('button', { type: 'button', class: 'side-row show-more', title: 'Show the matches in every folder and machine', onclick: () => setScope('all') },
    `${more.toLocaleString()} more in All`)] : []);
  const scopeSwitch = () => segmented('Scope', SCOPES, scopeIn(), setScope,
    value => (value === 'folder' && !scopeFolder()) || (value === 'project' && !scopeProject()),
    value => (value === 'folder' ? scopeFolder() || null : value === 'project' ? projectWords(scopeProject()) || null : null));
  const showSwitch = () => segmented('Show', SHOWS, show, value => { show = value; limit = PAGE; draw(); });
  function setScope(value) {
    scope = value;
    if (value !== 'project') projectScope = null;
    poly.store.set('history-scope', value);
    limit = PAGE;
    draw();
  }
  // "{shown} of {count}" (Orca's `aiVaultSessionCountLabel`), its noun what the filter lists; under All, where the noun
  // would be cut at the sidebar's width beside the sort, the numbers alone once a filter narrows them.
  function countWords(shownCount, total) {
    const noun = show === 'poly' ? ['chat', 'chats'] : show === 'cli' ? ['session', 'sessions'] : ['chat or session', 'chats and sessions'];
    const number = value => value.toLocaleString();
    if (shownCount === total) return `${number(total)} ${total === 1 ? noun[0] : noun[1]}`;
    return show === 'all' ? `${number(shownCount)} of ${number(total)}` : `${number(shownCount)} of ${number(total)} ${noun[1]}`;
  }
  const sortWords = () => SORTS.find(([key]) => key === sort)?.[1] || 'Last updated';
  function drawSorter(button) { button.replaceChildren(el('span', null, sortWords()), icon('chevron-down')); }
  // Draws the list again where it was: the rows that read the same stay in the page (`keepSame`), and with them a press
  // under way; the row in focus keeps the focus, and a row asked for is scrolled to. The row Tab stops at is chosen among
  // the new rows before they go in, so that a row drawn again reads as the one on screen.
  function fill(box, nodes, rowSelector) {
    const focused = box.contains(document.activeElement) ? document.activeElement.closest('[data-key]')?.dataset.key : null;
    const fresh = nodes.flatMap(node => [...(node.matches(rowSelector) ? [node] : []), ...node.querySelectorAll(rowSelector)]);
    const pick = fresh.find(row => row.dataset.key === focused) || fresh.find(row => row.classList.contains('selected')) || fresh[0];
    if (pick) pick.tabIndex = 0;
    // A row's age, and a working chat's time, are worded as it is drawn: the row on screen takes the new words in place,
    // its text node kept (WebKit keeps a press on a text node whose words change, not on one put in its place), so that
    // a row whose age alone moved on still reads the same.
    const onScreen = new Map([...box.querySelectorAll(rowSelector)].map(row => [row.dataset.key, row]));
    for (const row of fresh) {
      const was = onScreen.get(row.dataset.key)?.querySelector('.age, .state-time'), now = row.querySelector('.age, .state-time');
      if (was?.firstChild?.nodeType === Node.TEXT_NODE && now?.className === was.className && now.textContent !== was.textContent) was.firstChild.data = now.textContent;
    }
    keepSame(box, nodes);
    const rows = [...box.querySelectorAll(rowSelector)];
    const shown = pick && rows.find(row => row.dataset.key === pick.dataset.key && row.tabIndex === 0);
    if (focused && shown && pick.dataset.key === focused && document.activeElement !== shown) shown.focus({ preventScroll: true });
    return rows;
  }
  function draw() {
    if (!shown) return;
    drawnItems.clear();
    optionsButton.classList.toggle('filled', differs());
    scopeHost.replaceChildren(scopeSwitch());
    showHost.replaceChildren(showSwitch());
    notes.replaceChildren(...noteNodes());
    if ([...machines.values()].some(entry => !entry.away && listKey(entry) !== entry.list?.key)) askAgain();
    const { total, items, more, counted, pending } = filtered();
    count.textContent = countWords(counted, total);
    drawSorter(sorter);
    const reading = readingNodes();
    refresh.setAttribute('aria-busy', String(reading.length > 0));
    fill(list, [...listNodes(items, false, pending), ...(items.length || pending ? [] : emptyNodes(total, reading, more)), ...widenNodes(more), ...reading], '.hist-row, .hist-sub');
    full?.draw(items, total, reading, more, pending);
    // Fewer rows to show than room for, while a machine has more: its next page.
    if (items.length < limit) for (const entry of machines.values()) if (!entry.away && entry.list?.next != null && !entry.list.busy) readList(entry, { more: true });
    // Scroll a newly expanded or deep-linked row (with its details) into view in whichever list is active.
    if (scrollTo) {
      const node = [...(full ? full.body : list).querySelectorAll('.hist-item, .hist-row, .hist-sub, .hist-cells')].find(each => each.dataset.key === scrollTo);
      if (node) { node.scrollIntoView({ block: 'nearest' }); scrollTo = null; }
    }
  }

  // ---- Full-page table dialog ------------------------------------------------------------------------------------------
  // Shares live filter/sort/selection state with the sidebar History view, adding sortable columns (Title, Kind, Path,
  // Worktree, Last used, Size, ID). Closing returns focus to the sidebar view unchanged.
  const COLUMNS = [['Title', 'name'], ['Kind', null], ['Path', null], ['Worktree', null], ['Last used', 'updated'], ['Size', 'size'], ['ID', null], ['', null]];
  function openFull() {
    if (full) { full.node.querySelector('.history-field')?.focus(); return; }
    const fullField = el('input', { class: 'input history-field', type: 'search', placeholder: 'Search title, ID, path, branch, model', 'aria-label': 'Search History', autocomplete: 'off', value: field.value });
    fullField.spellcheck = false;
    fullField.addEventListener('input', () => { field.value = fullField.value; limit = PAGE; draw(); });
    const fullScopes = el('span', { class: 'history-full-switch' });
    const fullShows = el('span', { class: 'history-full-switch' });
    const fullCount = el('span', { class: 'history-count', role: 'status' });
    const fullRefresh = refreshButton();
    const options = viewButton();
    const close = el('button', { type: 'button', class: 'icon-btn', title: 'Close', 'aria-label': 'Close full view', onclick: () => shut() }, icon('close'));
    const head = el('div', { class: 'hist-cells hist-columns', role: 'row' });
    const drawHead = () => head.replaceChildren(...COLUMNS.map(([name, key]) => (key
      ? el('button', { type: 'button', class: `hist-cell hist-column${sort === key ? ' sorted' : ''}`, 'aria-sort': sort === key ? 'descending' : 'none', onclick: () => { sort = key; poly.store.set('history-sort', key); draw(); } },
        name, sort === key ? icon('chevron-down') : null)
      : el('span', { class: 'hist-cell' }, name))));
    const body = el('div', { class: 'history-list', role: 'listbox', 'aria-label': 'History' });
    const fullNotes = el('div', { class: 'history-notes' });
    const node = el('dialog', { class: 'dialog history-full', 'aria-label': 'History' },
      el('div', { class: 'history-full-head' }, el('h2', { class: 'dialog-title' }, 'History'), fullField, fullRefresh, options, close),
      el('div', { class: 'history-full-bar' }, fullScopes, fullShows, fullCount),
      // Scrollable table wrapper with sticky column headers so wide tables remain reachable at narrow window widths.
      fullNotes, el('div', { class: 'history-table' }, head, body));
    function shut() {
      if (!full) return;
      full = null;
      node.close();
      node.remove();
      draw();
      field.focus();
    }
    node.addEventListener('cancel', event => { event.preventDefault(); if (fullField.value) { fullField.value = ''; field.value = ''; draw(); } else shut(); });
    node.addEventListener('click', event => { if (event.target === node) shut(); });
    node.addEventListener('keydown', event => arrows(event, body, '.hist-cells[data-top], .hist-sub', fullField));
    full = {
      node,
      body,
      shut,
      draw(items, total, reading, more, pending) {
        fullRefresh.setAttribute('aria-busy', String(reading.length > 0));
        fullScopes.replaceChildren(scopeSwitch());
        fullShows.replaceChildren(showSwitch());
        options.classList.toggle('filled', differs());
        fullCount.textContent = count.textContent;
        drawHead();
        fullNotes.replaceChildren(...noteNodes());
        fill(body, [...listNodes(items, true, pending), ...(items.length || pending ? [] : emptyNodes(total, reading, more)), ...widenNodes(more), ...reading], '.hist-cells[data-top], .hist-sub');
      },
    };
    document.body.append(node);
    node.showModal();
    draw();
    fullField.focus();
  }
  // Plain ↑/↓ navigate between rows (and from the search input into the list); modified arrows fall through.
  function arrows(event, box, selector, from) {
    if ((event.key !== 'ArrowDown' && event.key !== 'ArrowUp') || event.metaKey || event.altKey || event.ctrlKey || event.shiftKey) return;
    const rows = [...box.querySelectorAll(selector)];
    if (!rows.length) return;
    const at = rows.indexOf(document.activeElement);
    if (at < 0 && document.activeElement !== from) return;
    event.preventDefault();
    const next = at < 0 ? rows[0] : rows[Math.max(0, Math.min(rows.length - 1, at + (event.key === 'ArrowDown' ? 1 : -1)))];
    for (const row of rows) row.tabIndex = row === next ? 0 : -1;
    next.focus();
  }

  // ---- Acting ----------------------------------------------------------------------------------------------------------
  function toggle(item) {
    if (opened.has(item.key)) opened.delete(item.key);
    else {
      opened.add(item.key);
      scrollTo = item.key;
      if (item.kind === 'session') readPreview(item);
    }
    draw();
  }
  // Primary action for Enter/double-click: open a Poly chat, jump to the holding chat of a held session, or import an unattached session.
  function mainAction(item) {
    if (item.kind === 'chat') { openChat(item.chat); return; }
    const held = holderOf(item);
    if (held) openChat(held);
    else if (!item.session.gone && !unplaced(item)) void importSession(item);
  }
  function findChatSummary(id) {
    for (const entry of machines.values()) {
      const found = entry.chats?.list?.find(chat => chat.id === id);
      if (found) return found;
    }
    return historySummaries.get(id) || summaryOf(id) || null;
  }
  // Open a chat (or reopen a side chat inside its parent chat) and exit History.
  function openChat(chatOrId) {
    const chat = typeof chatOrId === 'object' && chatOrId ? chatOrId : findChatSummary(chatOrId);
    const id = typeof chatOrId === 'string' ? chatOrId : chat?.id;
    if (!id) return;
    full?.shut();
    // On the phone the chat slides over History, and Back is back in it.
    if (!shell.phone) leave();
    if (isSideChat(chat)) {
      import('../final-conversation/side.js')
        .then(side => side.reopenSideChat(poly, { parentId: chat.sideParent, sideId: chat.id, agent: chat.agent || null, title: chat.title || null }))
        .catch(shell.fail);
      return;
    }
    poly.openChat(id, { reveal: true });
  }
  function readPreview(item) {
    if (previews.get(item.key)?.lastMessage !== undefined) return;
    const { session, machine } = item;
    poly.get(`/api/history/preview${query(machine, { agent: session.agent, id: session.id, folder: session.folder ?? '' })}`).then(
      answer => previews.set(item.key, { lastMessage: answer?.lastMessage || '', lastReply: answer?.lastReply || '' }),
      error => previews.set(item.key, { error: error.message }),
    ).then(() => { if (opened.has(item.key)) scrollTo = item.key; draw(); });
  }
  // Resume in New Tab: opens the external CLI session directly in an agent-session tab via `openHistorySession`
  // (`/api/history/open`) using the CLI's native resume without importing it into Poly. Leaves History open.
  async function openTab(item) {
    const held = holderOf(item);
    if (held) { openChat(held); return; }
    const { session, machine } = item;
    // Close the full-view dialog first so the newly opened tab is immediately visible.
    full?.shut();
    try {
      const side = await import('../final-conversation/side.js');
      await side.openHistorySession(poly, { agent: session.agent, id: session.id, folder: session.folder, connection: machine || null, title: session.title || null });
    } catch (error) { shell.fail(error); }
  }
  // Import a standalone CLI session into a Poly chat (`/api/history/continue`), creating its project if needed, then open
  // it and leave History. Uses `importingSession` so any open tab for that session pauses polling and closes cleanly.
  async function importSession(item) {
    const { session, machine } = item;
    if (holderOf(item)) { openChat(holderOf(item)); return; }
    try {
      const side = await import('../final-conversation/side.js');
      const summary = await side.importingSession(session, () => poly.post('/api/history/continue', { agent: session.agent, id: session.id, folder: session.folder, ...(machine ? { connection: machine } : {}) }));
      if (!shell.projectById(summary.project)) await shell.readProjects();
      shell.applySummary(summary);
      openChat(summary.id);
    } catch (error) {
      toast(error.message, { error: true });
    }
  }
  // A session whose folder is unknown names none (''), which only its preview, log and deletion take.
  const sessionBody = ({ session, machine }) => ({ agent: session.agent, id: session.id, folder: session.folder ?? '', ...(machine ? { connection: machine } : {}) });
  const copyResume = ({ session, machine }) => copyResult(poly.get(`/api/history/resume-command${query(machine, { agent: session.agent, id: session.id, folder: session.folder })}`)
    .then(answer => answer.command));
  // Reveal the session's folder in Finder via `/api/open`.
  const reveal = folder => poly.post(`/api/open?folder=${encodeURIComponent(folder)}`, { target: 'finder', path: '' }).catch(shell.fail);
  // Open a session's log file in an editor tab or reveal it in Finder via the engine.
  function openLog({ session }) {
    const log = String(session.log || '');
    const at = log.lastIndexOf('/');
    if (at < 0 || !poly.workbench?.openFile) return;
    full?.shut();
    Promise.resolve(poly.workbench.openFile(log.slice(at + 1), { folder: log.slice(0, at) })).catch(shell.fail);
  }
  const revealLog = item => poly.post('/api/history/reveal-log', sessionBody(item)).catch(shell.fail);
  // Archive/unarchive a session through its CLI (Claude `archiveSession`/`unarchiveSession`, Codex `thread/archive`).
  async function archive(item, archived) {
    try {
      await poly.post('/api/history/archive', { ...sessionBody(item), archived });
      item.session.archived = archived;
      toast(archived ? 'Session archived' : 'Session unarchived');
      draw();
    } catch (error) { shell.fail(error); }
  }
  // Permanently delete a session through its CLI (Claude `deleteSession`, Codex `thread/delete`) after confirmation;
  // cannot be undone. Sessions held by a Poly chat can also be deleted (the chat keeps its Poly log; only rejected while
  // that session is actively running a turn).
  async function deleteSession(item) {
    const { session } = item;
    const held = holderOf(item);
    const chat = held ? summaryOf(held) || machines.get(item.machine)?.chats?.list.find(other => other.id === held) : null;
    const yes = await poly.ui.confirm({ title: 'Delete session?', danger: true, confirm: 'Delete',
      body: `“${session.title || 'Untitled'}” will be deleted. Once deleted, it can no longer be resumed from ${cliName(session.agent)}'s own command line either.${session.agent === 'codex' ? ' Its sub-agents go with it.' : ''}${held ? ` The chat “${chat?.title || 'New chat'}” keeps its conversation.` : ''}` });
    if (!yes) return;
    try {
      await poly.post('/api/history/delete', sessionBody(item));
      const kept = other => !(other.id === session.id && other.agent === session.agent) && !(session.agent === 'codex' && other.parent === session.id);
      for (const entry of machines.values()) if (entry.list) for (const name of ['rows', 'held', 'children']) entry.list[name] = entry.list[name].filter(kept);
      opened.delete(item.key);
      toast('Session deleted');
      draw();
    } catch (error) { shell.fail(error); }
  }
  function sessionMenu(anchor, item) {
    const { session, machine } = item;
    const away = machine ? `On ${machineName(machine)}` : null;
    const compressed = /\.zst$/.test(String(session.log || '')) ? 'The log is compressed' : null;
    const held = holderOf(item);
    const gone = session.gone ? `There is no folder at ${session.folder}` : unplaced(item) ? UNPLACED_WHY : null;
    const canResume = resumes(machine, session.agent) && !unplaced(item);
    const canDelete = deletes(machine, session.agent);
    menu(anchor, [
      ...(held ? [{ label: 'Open chat', run: () => openChat(held) }]
        : [{ label: 'Import', disabled: Boolean(gone), title: gone, run: () => importSession(item) },
          { label: 'Resume in New Tab', disabled: Boolean(gone), title: gone, run: () => openTab(item) }]),
      '-',
      { label: 'Copy resume command', disabled: !canResume, title: canResume ? null : unplaced(item) ? UNPLACED_WHY : `${cliName(session.agent)} has no command-line resume command`, run: () => copyResume(item) },
      { label: 'Copy session ID', run: () => copyText(session.id) },
      '-',
      { label: 'Open log', disabled: !session.log || Boolean(away || compressed), title: away || compressed, run: () => openLog(item) },
      ...(poly.offers('open') ? [
        { label: 'Reveal log in Finder', disabled: !session.log || Boolean(away), title: away, run: () => revealLog(item) },
        { label: 'Reveal folder in Finder', disabled: Boolean(away || session.gone || !session.folder), title: away || (session.gone ? 'The folder is gone' : !session.folder ? 'No folder recorded' : null), run: () => reveal(session.folder) },
      ] : []),
      ...((session.agent === 'codex' || session.agent === 'claude') && !held ? ['-', { label: session.archived ? 'Unarchive session' : 'Archive session', run: () => archive(item, !session.archived) }] : ['-']),
      { label: 'Delete session…', danger: true, disabled: !canDelete, title: canDelete ? null : `Delete from ${cliName(session.agent)} directly`, run: () => deleteSession(item) },
    ]);
  }
  // Chat context menu: uses the standard chat menu plus per-session Copy session ID and Delete session submenus directly
  // on the chat row.
  function itemMenu(anchor, item) {
    if (item.kind !== 'chat') { sessionMenu(anchor, item); return; }
    const named = entry => `${cliName(entry.session.agent)} · ${shortId(entry.session.id)}`;
    const deletable = item.held.filter(entry => deletes(entry.machine, entry.session.agent));
    const sessionItems = item.held.length ? [
      { label: 'Copy session ID', items: item.held.map(entry => ({ label: named(entry), run: () => copyText(entry.session.id) })) },
      ...(deletable.length ? [{ label: 'Delete session', items: deletable.map(entry => ({ label: `${named(entry)}…`, danger: true, run: () => deleteSession(entry) })) }] : []),
    ] : [];
    // A side chat's is a chat's menu too (`projects.js` `chatMenuItems`), with its opening and its parent's first.
    const opening = isSideChat(item.chat) ? [
      { label: 'Open side chat', run: () => openChat(item.chat) },
      ...(item.chat.sideParent ? [{ label: 'Open parent chat', run: () => openChat(item.chat.sideParent) }] : []),
    ] : [];
    chatMenu(anchor, item.chat.id, [...opening, ...(opening.length && sessionItems.length ? ['-'] : []), ...sessionItems]);
  }

  // ---- View options (Orca's `VaultViewMenu`) and the sort (Orca's list bar) --------------------------------------------
  async function deleteArchived(project = null) {
    const relevant = [...machines.values()].filter(entry => !project || entry.id === (shell.projectById(project)?.connection || ''));
    if (relevant.some(entry => entry.away || entry.chats?.state !== 'done')) {
      toast('Connect and load the selected machines before deleting all archived chats.', { error: true });
      return;
    }
    const chats = relevant.flatMap(entry => entry.chats.list).filter(chat => chat.archived && (!project || chat.project === project));
    if (!chats.length) { toast('No archived chats'); return; }
    if (!await poly.ui.confirm({ title: project ? 'Delete all archived chats in project?' : 'Delete all archived chats?',
      body: `${plural(chats.length, 'archived chat', 'archived chats')} will be deleted. ${deleteWords(chats.length)} This can't be undone.`, confirm: 'Delete', danger: true })) return;
    await deleteMany(chats.map(chat => chat.id));
    readAll({ fresh: true });
  }
  const keepSet = (key, set) => poly.store.set(key, [...set]);
  const flip = (set, value, key) => () => { if (!set.delete(value)) set.add(value); keepSet(key, set); draw(); };
  // Each set's words in the menu: "All", the one shown, or how many of how many.
  const shownWords = (entries, hidden) => { const on = entries.filter(([key]) => !hidden.has(key)); return on.length === entries.length ? 'All' : on.length === 1 ? on[0][1] : on.length ? `${on.length} of ${entries.length}` : 'None'; };
  function viewMenu(anchor) {
    const acp = (poly.state.agents || []).filter(agent => agent.kind === 'acp' && agent.installed && !HISTORY_AGENTS.includes(agent.id));
    const agents = [...HISTORY_AGENTS.map(id => [id, cliName(id)]), ...acp.map(agent => [agent.id, agent.name])];
    const present = new Set([...allSessions().map(item => item.session.kind || 'other'), ...[...machines.values()].flatMap(entry => entry.list?.kinds || [])]);
    const kinds = [...Object.entries(KINDS).filter(([kind]) => present.has(kind)), ['archived', 'Archived']];
    const tags = poly.state.settings?.tags || [];
    menu(anchor, [
      ...(tags.length ? [{ label: 'Tag', detail: tagFilter.size ? tags.filter(tag => tagFilter.has(tag.id)).map(tag => tag.name).join(', ') : 'Any',
        items: tags.map(tag => ({ label: tag.name, mark: tagDot(tag), checked: tagFilter.has(tag.id), keepOpen: true, run: () => { if (!tagFilter.delete(tag.id)) tagFilter.add(tag.id); draw(); } })) }] : []),
      { label: 'Agents', detail: shownWords(agents, hiddenAgents), items: agents.map(([id, label]) => ({ label, mark: agentMark(id), checked: !hiddenAgents.has(id), run: flip(hiddenAgents, id, 'history-hidden-agents') })) },
      { label: 'Kind', detail: shownWords(kinds, hiddenKinds), items: kinds.map(([kind, label]) => ({ label, checked: !hiddenKinds.has(kind), run: flip(hiddenKinds, kind, 'history-hidden-kinds') })) },
      '-',
      { heading: 'Group by' },
      ...GROUPS.map(([key, label]) => ({ label, checked: groupBy === key, run: () => { groupBy = key; poly.store.set('history-group', key); draw(); } })),
      '-',
      { label: 'Hide empty sessions', checked: hideEmpty, run: () => { hideEmpty = !hideEmpty; poly.store.set('history-hide-empty', hideEmpty); draw(); } },
      '-',
      { label: 'Delete all archived chats…', danger: true, run: () => deleteArchived().catch(shell.fail) },
      { label: 'Delete all archived chats in project…', danger: true, disabled: !scopeProject(), run: () => deleteArchived(scopeProject()).catch(shell.fail) },
      ...(differs() ? ['-', { label: 'Reset view', run: () => {
        hiddenAgents.clear();
        hiddenKinds.clear();
        tagFilter.clear();
        groupBy = 'date';
        hideEmpty = false;
        for (const [key, value] of [['history-group', groupBy], ['history-hide-empty', false], ['history-hidden-kinds', []], ['history-hidden-agents', []]]) poly.store.set(key, value);
        draw();
      } }] : []),
    ]);
  }
  function sortMenu(anchor) {
    menu(anchor, SORTS.map(([key, label]) => ({ label, checked: sort === key, run: () => { sort = key; poly.store.set('history-sort', key); draw(); } })));
  }

  // ---- Entering and leaving History ------------------------------------------------------------------------------------
  function leave({ focus = false } = {}) {
    if (!shown) return;
    full?.shut();
    shown = false;
    ticket += 1;
    clearTimeout(asking);
    clearTimeout(polling);
    field.value = '';
    opened.clear();
    machines.clear();
    previews.clear();
    historySummaries.clear();
    list.replaceChildren();
    notes.replaceChildren();
    ctx.hide();
    if (focus) shell.returnFocus(focusBack);
    focusBack = null;
  }
  field.addEventListener('input', () => { limit = PAGE; draw(); });
  // Esc clears the search field first, then closes History without bubbling to approval/turn handlers.
  host.addEventListener('keydown', event => {
    if (event.defaultPrevented) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (field.value) { field.value = ''; draw(); field.focus(); } else leave({ focus: true });
      return;
    }
    arrows(event, list, '.hist-row, .hist-sub', field);
  });
  // Keep visible History rows in sync with live chat summaries and index changes.
  poly.on('summary', summary => {
    if (!shown || !summary?.id) return;
    let changed = false;
    for (const entry of machines.values()) {
      const at = entry.chats?.list.findIndex(chat => chat.id === summary.id) ?? -1;
      if (at < 0) continue;
      entry.chats.list[at] = { ...summary, size: entry.chats.list[at].size };
      historySummaries.set(summary.id, summary);
      changed = true;
    }
    if (changed) draw();
  });
  poly.on('index', () => {
    if (!shown) return;
    for (const entry of machines.values()) if (!entry.away) { readChats(entry); if (entry.list && !entry.list.busy) readList(entry, { quiet: true }); }
  });
  // A chat deleted, from History, the sidebar or its own menu (`projects.js` `deleteOne`), leaves History's list of chats
  // the moment its delete is answered, so the sessions it held are no longer its (`holderOf`); Undo brings it back with
  // the next reading of the chats (`index`).
  poly.on('chat-deleted', event => {
    let changed = false;
    for (const entry of machines.values()) {
      const chats = entry.chats?.list;
      if (!chats?.some(chat => chat.id === event?.id)) continue;
      entry.chats.list = chats.filter(chat => chat.id !== event.id);
      changed = true;
    }
    if (changed && shown) draw();
  });
  poly.on('settings', () => {
    const valid = new Set((poly.state.settings?.tags || []).map(tag => tag.id));
    for (const id of [...tagFilter]) if (!valid.has(id)) tagFilter.delete(id);
    if (shown) draw();
  });
  poly.on('route', () => { if (shown) draw(); });

  Object.assign(poly.history, {
    // `project`: open scoped to that project; `show: 'archived'` with `chat`: open all Poly chats with that chat expanded.
    open({ project = null, show: showing = 'all', chat = null } = {}) {
      // Reveal the sidebar first if hidden so History opens in view.
      if (!poly.state.sidebarShown) poly.commands.run('view.sidebar');
      show = showing === 'archived' ? 'poly' : SHOWS.some(([value]) => value === showing) ? showing : 'all';
      projectScope = project && shell.projectById(project) ? project : null;
      if (projectScope) scope = 'project';
      else if (chat || showing === 'archived') scope = 'all';
      else scope = poly.store.get('history-scope', 'folder');
      limit = PAGE;
      opened.clear();
      if (chat) { opened.add(`chat:${chat}`); scrollTo = `chat:${chat}`; }
      if (!shown) { focusBack = shell.focusBefore(); shown = true; ctx.show(); }
      readAll();
      if (!shell.phone) field.focus();
    },
  });
  return { leave };
}
