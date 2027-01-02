// Command menu / search dialog (⌘K or ⇧⌘P), modeled on Orca's search window. When empty, shows recent chats ranked
// by attention needed (with ⌘1–⌘6 shortcuts), then pinned chats and quick actions. When typed into, searches Open tabs,
// Chats, Messages, Files, Archived chats, Projects, and Actions & Settings in order using token scoring (`>` filters to
// actions alone). Tab switches scopes, F6 filters by project, and shortcuts appear in the footer. Searches Poly chats
// only (including archived chats and by held CLI session IDs); standalone CLI sessions live in History. `#123` / `!123`
// look up GitHub issues/PRs or GitLab MRs via `gh`/`glab`. Loaded lazily by `palette.js` on first opening.
import { poly, shell } from '../core.js';
import { age, agentMark, machineName, projectMark, tagDots, tagNames } from '../projects.js';
import { activityRank, chatMark, placeOf, planCountMark, stateNode } from '../sidebar.js';
import { connectionMark } from './shared.js';

const { el, icon } = poly.ui;
const enc = encodeURIComponent;
// Search input placeholder.
const PLACEHOLDER = 'Search chats, terminals, projects, settings, and actions';
// Caps for empty-query recents, multi-section leading/trailing results, single-section results, and "more" pagination.
const RECENT = 6;
const LEADING = 6;
const TRAILING = 3;
const CAP = 50;
const STEP = 20;
// Maximum file search results requested per project (matching T3 Code's composer path search limit).
const FILE_LIMIT = 80;

// ---- Token matching (modeled on Orca's `cmdJPaletteTokenScore`) ------------------------------------------------------
const FILLER = new Set(['a', 'an', 'and', 'change', 'edit', 'for', 'from', 'go', 'goto', 'in', 'into', 'jump', 'me', 'my', 'of', 'on', 'open', 'please', 'set', 'show', 'the', 'to', 'view', 'with']);
const UNSEGMENTED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const words = text => String(text ?? '').normalize('NFC').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const queryOf = text => [...new Set(words(text))];
// Each word of the query scores against each word of the row: the same word 3, a word it begins 2, a word it is inside 1
// (and, in a script written without spaces, a word inside it). A row needs more than half the words that are not filler.
function score(query, values) {
  const candidates = values.flatMap(words);
  if (!candidates.length) return 0;
  let total = 0;
  let meaningful = 0;
  let covered = 0;
  for (const word of query) {
    let best = 0;
    for (const candidate of candidates) {
      if (candidate === word) best = 3;
      else if (candidate.startsWith(word)) best = Math.max(best, 2);
      else if (candidate.includes(word) || (candidate.length >= 2 && word.includes(candidate) && UNSEGMENTED.test(candidate))) best = Math.max(best, 1);
    }
    total += best;
    if (FILLER.has(word)) continue;
    meaningful += 1;
    if (best > 0) covered += 1;
  }
  return meaningful > 0 && covered * 2 <= meaningful ? 0 : total;
}
// Actions & Settings: an action whose title is what was typed comes first, as VS Code's command palette and Codex's ⌘K put
// the command: Return on "New Chat" starts a chat, never opens Settings at the Keyboard Shortcuts row of the same name.
// The rest by score, in their order (`ranked`).
function rankedActions(query, entries, values) {
  const typed = query.join(' ');
  const exact = entry => Boolean(entry.command) && words(entry.command.title).join(' ') === typed;
  const found = ranked(query, entries, values);
  return [...found.filter(exact), ...found.filter(entry => !exact(entry))];
}
// Matching rows sorted by score, then by last updated; rows without timestamps keep their original order.
function ranked(query, items, values, updated = () => '') {
  return items.map(item => ({ item, score: score(query, values(item)) })).filter(entry => entry.score > 0)
    .sort((a, b) => (b.score - a.score) || String(updated(b.item) || '').localeCompare(String(updated(a.item) || '')))
    .map(entry => entry.item);
}

// ---- Row helpers (matching sidebar chat rows: mark, status or age) ---------------------------------------------------
// Tab icon and searchable kind keyword per tab type.
const KINDS = { terminal: ['terminal', 'terminal'], file: ['file', 'file'], diff: ['review', 'diff'], output: ['code', 'output'], agent: ['agent', 'sub-agent'] };
// Remote project and folder labels: "{project} {name}" and "{name}:{path}".
const projectLabel = project => (project ? (project.connection ? `${project.name} ${machineName(project.connection)}`.trim() : project.name) : '');
const onMachine = (machine, path) => (machine ? `${machineName(machine)}:${path}` : path);
const connected = id => (poly.state.connections || []).some(connection => connection.id === id && connection.state === 'connected');

let node = null;

export function open() {
  // Text selected in a Trace View card, read before the field takes the focus and the selection with it: its actions act
  // on this copy (`conversation.js` `page.trace.selection`); none outside Trace View.
  const picked = node ? null : poly.trace?.selection?.() || null;
  if (node) { node.querySelector('.palette-field').focus(); return true; }
  const field = el('input', { class: 'palette-field', type: 'text', placeholder: PLACEHOLDER, autocomplete: 'off', 'aria-label': PLACEHOLDER, role: 'combobox', 'aria-expanded': 'true', 'aria-controls': 'palette-list' });
  field.spellcheck = false;
  const chipsHost = el('span', { class: 'palette-chips' });
  const fieldBox = el('div', { class: 'palette-search' }, icon('search'), chipsHost, field);
  // Scope tabs (cycled with Tab / ⇧Tab) and the project filter button (selected projects render as chips in the field).
  const scopes = ['All', 'Chats', 'Actions', 'Files', 'Text'];
  let scope = 'All';
  const scopeTabs = el('div', { class: 'palette-tabs', role: 'tablist', 'aria-label': 'Search scope' });
  const setScope = name => { scope = name; drawScopes(); search(); field.focus(); };
  const drawScopes = () => scopeTabs.replaceChildren(...scopes.map(name => el('button', {
    type: 'button', class: 'palette-tab', role: 'tab', tabIndex: -1, 'aria-selected': String(scope === name),
    onmousedown: event => event.preventDefault(), onclick: () => setScope(name),
  }, name)));
  drawScopes();
  const projectControl = el('button', {
    type: 'button', class: 'palette-tab palette-projects', tabIndex: -1, 'aria-haspopup': 'menu',
    onmousedown: event => event.preventDefault(), onclick: () => openFilter(),
  }, icon('folder'), 'Projects');
  const scopeBar = el('div', { class: 'palette-scopes' }, scopeTabs, projectControl);
  const list = el('div', { class: 'palette-list', id: 'palette-list', role: 'listbox', 'aria-label': 'Results' });
  // Keyboard hint footer.
  const foot = el('div', { class: 'palette-foot' }, ...[['Enter', 'Open'], ['Esc', 'Close'], ['↑↓', 'Move'], ['Tab', 'Scope'], ['F6', 'Projects']]
    .flatMap(([key, word]) => [el('kbd', null, key), el('span', null, word)]));
  const dialog = el('dialog', { class: 'dialog palette', 'aria-label': 'Command menu' }, fieldBox, scopeBar, list, foot);
  // Capture pre-open focus without registering `dialog` in `focusHomes`, so nested menus (`openFilter`) return focus
  // to `field` inside the modal dialog while dismissing the dialog itself restores `home`.
  const home = shell.focusBefore();
  node = dialog;
  const isOpen = () => node === dialog;
  const digits = Array.from({ length: RECENT }, (_, at) => shell.parseKey(`⌘${at + 1}`)[0]);
  let rows = [];
  let recentRows = [];
  let active = 0;
  let hits = [];
  let fileHits = [];
  let searchError = null;
  let ticket = 0;
  let timer = null;
  let searching = null;
  let more = {};
  let settingsRows = null;
  let closeFilterMenu = null;
  // Hold async redraws while a pointer press is in flight on the results list so late search/history/issue responses
  // cannot swap the row between pointerdown and click.
  let pointerLocked = false;
  let deferredDraw = false;
  let deferredKeep = null;
  let releaseTimer = null;
  const releasePointer = () => {
    if (!pointerLocked) return;
    clearTimeout(releaseTimer);
    releaseTimer = setTimeout(() => {
      releaseTimer = null;
      pointerLocked = false;
      if (deferredDraw && isOpen()) {
        const keep = deferredKeep;
        deferredDraw = false;
        deferredKeep = null;
        draw(keep);
      } else {
        deferredDraw = false;
        deferredKeep = null;
      }
    }, 0);
  };
  list.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    clearTimeout(releaseTimer);
    releaseTimer = null;
    pointerLocked = true;
  });
  window.addEventListener('pointerup', releasePointer);
  window.addEventListener('pointercancel', releasePointer);
  window.addEventListener('blur', releasePointer);
  // Selected project filter chips for this dialog session (cleared on close).
  const chips = new Set();
  const inFilter = projectId => !chips.size || chips.has(projectId);
  // Archived chats and held session IDs fetched from each connected engine's cached History listing (once per open).
  const history = { asked: false, chats: [], sessions: [], errors: new Set() };
  // GitHub/GitLab issue or PR/MR lookup for `#123` / `!123` via `gh` or `glab` in the active chat/project folder.
  let issue = null;
  const ISSUE = /^([#!])(\d{1,9})$/;

  // Empty-query ordering: chats needing attention, then unread, then running, then most recently updated (up to 6);
  // the currently open chat appears only if waiting, running, or unread. Remaining pinned chats follow below. Empty
  // chats with no messages are excluded.
  const chatsOf = () => poly.state.projects.flatMap(project => (project.chats || []).filter(chat => !chat.empty).map(chat => ({ chat, project })));
  const unread = new Set(poly.store.get('unread', []) || []);
  const listed = chatsOf();
  const rank = chat => activityRank(chat, unread, true);
  const newest = (a, b) => String(b.chat.updatedAt).localeCompare(String(a.chat.updatedAt));
  const waitMs = parent => {
    const chat = placeOf(parent, unread).of;
    const since = typeof chat?.waitingSince === 'string' ? Date.parse(chat.waitingSince) : NaN;
    if (Number.isFinite(since)) return since;
    const updated = Date.parse(chat?.updatedAt || '');
    return Number.isFinite(updated) ? updated : Infinity;
  };
  const recent = listed.filter(entry => entry.chat.id !== poly.state.chatId || rank(entry.chat) < 3)
    .sort((a, b) => {
      const diff = rank(a.chat) - rank(b.chat);
      if (diff) return diff;
      return rank(a.chat) === 0 ? (waitMs(a.chat) - waitMs(b.chat)) || String(a.chat.updatedAt || '').localeCompare(String(b.chat.updatedAt || '')) : newest(a, b);
    }).slice(0, RECENT);
  const pinned = listed.filter(entry => entry.chat.pinned && !recent.includes(entry)).sort(newest);

  function close(restore = true) {
    if (!isOpen()) return;
    clearTimeout(timer);
    clearTimeout(releaseTimer);
    releaseTimer = null;
    pointerLocked = false;
    deferredDraw = false;
    deferredKeep = null;
    window.removeEventListener('pointerup', releasePointer);
    window.removeEventListener('pointercancel', releasePointer);
    window.removeEventListener('blur', releasePointer);
    closeFilterMenu?.();
    closeFilterMenu = null;
    dialog.close();
    dialog.remove();
    node = null;
    if (restore) shell.returnFocus(home);
  }
  function choose(row) {
    if (row.stay) { row.run(); field.focus(); return; }
    close(true);
    try { Promise.resolve(row.run()).catch(shell.fail); } catch (error) { shell.fail(error); }
  }
  function highlight(at, { scroll = true } = {}) {
    rows[active]?.node.classList.remove('active');
    active = Math.max(0, Math.min(at, rows.length - 1));
    const row = rows[active];
    if (!row) { field.removeAttribute('aria-activedescendant'); return; }
    row.node.classList.add('active');
    field.setAttribute('aria-activedescendant', row.node.id);
    if (scroll) row.node.scrollIntoView({ block: 'nearest' });
  }
  function item({ key = '', mark = null, label, detail = '', end = [], title = '', className = '', stay = false, disabled = false, run }) {
    const at = rows.length;
    const button = el('button', {
      type: 'button', class: `palette-row${className ? ` ${className}` : ''}`, role: 'option', id: `palette-row-${at}`, tabIndex: -1, title: title || null,
      'aria-disabled': disabled ? 'true' : null,
      onclick: () => choose(rows[at]), onmousemove: () => { if (active !== at) highlight(at); },
    }, el('span', { class: 'palette-mark' }, mark), el('span', { class: 'side-label' }, label),
    detail ? el('span', { class: 'palette-detail' }, detail) : null, el('span', { class: 'palette-end' }, ...[end].flat()));
    const identity = key || `${className}:${label}:${typeof detail === 'string' ? detail : ''}`;
    rows.push({ key: identity, node: button, run, stay });
    return button;
  }
  const pickedItem = action => item({
    key: `picked:${action.label}`,
    mark: icon(action.icon), label: action.label, detail: action.reason || '', className: action.reason ? 'is-reason' : '',
    title: action.reason ? `${action.label}: ${action.reason}` : '', stay: Boolean(action.reason), disabled: Boolean(action.reason),
    run: action.reason ? () => {} : action.run,
  });
  const ageOf = iso => el('span', { class: 'palette-age' }, age(iso));
  // Chat row matching the sidebar: agent logo, title, and state or age.
  function chatItem({ chat, project }, { key = '', detail = projectLabel(project), identity = `chat:${chat.id}` } = {}) {
    const state = stateNode(chat, unread, true);
    const time = state.classList.contains('age') ? state : state.querySelector('.age');
    if (time) time.className = 'palette-age';
    return item({
      key: identity,
      mark: chatMark(chat, true), label: chat.title || 'New chat', detail: [connectionMark(project?.connection), detail],
      end: [tagDots(chat.tags, 3), planCountMark(chat), state, key ? el('kbd', { class: 'menu-key' }, key) : null],
      run: () => poly.openChat(chat.id, { reveal: true, focus: true }),
    });
  }
  const tabItem = tab => item({ key: `tab:${tab.id}`, mark: icon((KINDS[tab.kind] || ['file'])[0]), label: tab.title, title: tab.tooltip, run: () => poly.tabs.front(tab.id) });
  // Message search hit: agent mark (or search icon if unspecified), matched snippet, chat title, and " · Archived" when
  // archived. Clicking opens the chat and reveals the matched message via `poly.conversation.reveal`.
  const hitItem = hit => item({
    key: `hit:${hit.chat}:${hit.seq}`,
    mark: hit.agent ? agentMark(hit.agent) : icon('search'), label: hit.snippet, className: 'palette-hit',
    detail: `${hit.title || 'New chat'}${hit.archived ? ' · Archived' : ''}`, end: ageOf(hit.at),
    run: async () => { await poly.openChat(hit.chat, { reveal: true, focus: true }); poly.conversation?.reveal?.(hit.chat, hit.seq, hit.query); },
  });
  const archivedItem = ({ chat }) => {
    const project = shell.projectById(chat.project);
    return chatItem({ chat, project }, { identity: `archived:${chat.id}`, detail: [projectLabel(project), 'Archived'].filter(Boolean).join(' · ') });
  };
  const projectItem = project => item({ key: `project:${project.id}`, mark: project.standalone ? icon('chat') : projectMark(project), label: project.name, detail: [connectionMark(project.connection), onMachine(project.connection, project.path)], run: () => poly.openProject(project.id, { reveal: true, focus: true }) });
  const keyOf = spec => String(spec || '').split(/,\s+/).map(shell.keyLabel).filter(Boolean)[0] || '';
  const actionItem = command => item({ key: `action:${command.id}`, mark: icon('keyboard'), label: command.title, end: keyOf(command.key) ? el('kbd', { class: 'menu-key' }, keyOf(command.key)) : null, run: () => poly.commands.run(command.id) });
  // Settings row with "Settings › {page}" context label, opening directly to that setting.
  const settingItem = setting => item({ key: `setting:${setting.page}:${setting.row || ''}:${setting.title}`, mark: icon('settings'), label: setting.title, end: el('span', { class: 'palette-place' }, `Settings › ${setting.pageTitle}`), run: () => poly.settings.open(setting.page, setting.row) });
  const fileItem = hit => item({ key: `file:${hit.project?.id || ''}:${hit.folder || ''}:${hit.path}`, mark: icon('file'), label: hit.path, detail: hit.project.name, run: async () => {
    if (hit.chatId) await poly.openChat(hit.chatId, { reveal: true });
    else await poly.newChat(hit.project.id, { reveal: true });
    poly.workbench.openFile(hit.path, { folder: hit.folder });
  } });
  // What divides or widens a window does nothing on a phone, which has one page at a time.
  const WIDE = /^(?:view\.(?:sidebar|full|right|layout|chat-tabs|status-bar)|terminal\.split|chat\.width-.*|tab\.(?:split|move)-.*)$/;
  const actions = () => poly.commands.list().filter(command => command.title && !(shell.phone && WIDE.test(command.id))).sort((a, b) => a.title.localeCompare(b.title));
  // Issue/PR/MR lookup results: any chat linked to that PR, an "Add to message" insertion row, and an external browser link.
  const HOSTS = { github: 'GitHub', gitlab: 'GitLab' };
  const KIND_WORDS = { issue: 'Issue', pull: 'Pull request', merge: 'Merge request' };
  function issueRows(typed) {
    const [, sign, digits] = ISSUE.exec(typed);
    const number = Number(digits);
    const rows = [];
    for (const entry of chatsOf().filter(entry => entry.chat.pr?.number === number && inFilter(entry.project.id))) rows.push(chatItem(entry, { detail: [projectLabel(entry.project), `${sign}${number}`].join(' · ') }));
    if (!issue || issue.ref !== typed) return rows;
    if (issue.state === 'reading') return [...rows, el('p', { class: 'palette-note' }, el('span', { class: 'spinner' }), ` Reading ${typed}…`)];
    if (issue.state === 'failed') return [...rows, el('p', { class: 'palette-note' }, issue.error)];
    const { answer } = issue;
    const what = `${KIND_WORDS[answer.kind] || 'Issue'} ${sign}${answer.number}`;
    const canInsert = Boolean(poly.state.project && poly.composer?.insert);
    rows.push(item({ mark: icon('compose'), label: `${sign}${answer.number} ${answer.title || ''}`.trim(), detail: [what, answer.state].filter(Boolean).join(' · '),
      end: el('span', { class: 'palette-place' }, canInsert ? 'Add to message' : 'Open a chat to add it'),
      run: () => { if (!canInsert) return; poly.composer.insert(answer.text || `${what}: ${answer.title}\n${answer.url}`); poly.composer.focus?.(); } }));
    if (answer.url) rows.push(item({ mark: icon('external'), label: `Open ${sign}${answer.number} on ${HOSTS[answer.host] || 'the web'}`, title: answer.url, run: () => poly.open('browser', { url: answer.url }) }));
    return rows;
  }
  function readIssue(typed) {
    if (issue?.ref === typed) return;
    const where = poly.state.chatId ? `chatId=${enc(poly.state.chatId)}` : poly.state.project ? `projectId=${enc(poly.state.project.id)}` : null;
    if (!where) { issue = { ref: typed, state: 'failed', error: `Open a project to look up ${typed}.` }; return; }
    const mine = issue = { ref: typed, state: 'reading' };
    poly.get(`/api/issue?${where}&ref=${enc(typed)}`).then(answer => {
      if (issue !== mine || !isOpen()) return;
      // Plain message when the project has no GitHub or GitLab remote.
      if (answer?.error === 'no-remote') Object.assign(mine, { state: 'failed', error: 'This project has no GitHub or GitLab remote.' });
      else if (answer?.error) Object.assign(mine, { state: 'failed', error: String(answer.error) });
      else Object.assign(mine, { state: 'done', answer });
      draw();
    }, error => {
      if (issue !== mine || !isOpen()) return;
      Object.assign(mine, { state: 'failed', error: error.message });
      draw();
    });
  }
  const group = (title, children) => (children.length ? [el('div', { class: 'palette-group', role: 'presentation' }, title), ...children] : []);

  // Build matching sections for a typed query in display order; when project filter chips are active, all sections except
  // Actions & Settings restrict to those projects. Includes held CLI session IDs so pasting a session ID finds its chat.
  const heldIds = chatId => history.sessions.filter(session => session.chat === chatId).map(session => session.id);
  function sections(query) {
    const chats = ranked(query, chatsOf().filter(entry => inFilter(entry.project.id)), entry => [entry.chat.title, projectLabel(entry.project), ...tagNames(entry.chat.tags), entry.chat.id, ...heldIds(entry.chat.id)], entry => entry.chat.updatedAt);
    // Archived chats matched by title, project, tags, chat id, or held session ids.
    const past = ranked(query, history.chats.filter(entry => inFilter(entry.chat.project)),
      entry => [entry.chat.title, projectLabel(shell.projectById(entry.chat.project)), ...tagNames(entry.chat.tags), entry.chat.id, ...heldIds(entry.chat.id)], entry => entry.chat.updatedAt);
    // A chat found by its title is not repeated under Messages.
    const titled = new Set([...chats, ...past].map(entry => entry.chat.id));
    const tabs = inFilter(poly.state.project?.id) ? poly.tabs.list().filter(tab => tab.kind !== 'chat') : [];
    settingsRows ||= poly.settings.rows();
    const keywords = setting => (Array.isArray(setting.keywords) ? setting.keywords : [setting.keywords]);
    // Avoid listing the same action twice when Settings › Keyboard shortcuts has a row with the same title.
    const commands = actions();
    const named = new Set(commands.map(command => command.title));
    const middle = [...settingsRows.filter(setting => !(setting.shortcut && named.has(setting.title))).map(setting => ({ setting })),
      ...commands.map(command => ({ command }))];
    return [
      { id: 'selected', title: 'Selected text', items: picked ? ranked(query, picked, action => [action.label, action.reason || '']) : [], row: pickedItem },
      { id: 'tabs', title: 'Open tabs', items: ranked(query, tabs, tab => [tab.title, (KINDS[tab.kind] || [])[1]]), row: tabItem },
      { id: 'chats', title: 'Chats', items: chats, row: entry => chatItem(entry) },
      { id: 'messages', title: 'Messages', items: hits.filter(hit => (scope === 'Text' || !titled.has(hit.chat)) && inFilter(hit.project)), row: hitItem },
      // Engine-ranked file search hits (preserve server order).
      { id: 'files', title: 'Files', items: fileHits, row: fileItem },
      { id: 'archived', title: 'Archived chats', items: past, row: archivedItem },
      { id: 'projects', title: 'Projects', items: ranked(query, shell.ordered(poly.state.projects).filter(project => inFilter(project.id)), project => [project.name]), row: projectItem },
      { id: 'middle', title: 'Actions & Settings', items: rankedActions(query, middle, entry => (entry.setting ? [entry.setting.title, ...keywords(entry.setting)] : [entry.command.title])), row: entry => (entry.setting ? settingItem(entry.setting) : actionItem(entry.command)) },
    ].filter(section => section.items.length && (scope === 'All'
      || (scope === 'Chats' && ['chats', 'archived'].includes(section.id))
      || (scope === 'Actions' && ['selected', 'middle'].includes(section.id))
      || (scope === 'Files' && section.id === 'files')
      || (scope === 'Text' && section.id === 'messages')));
  }
  // Remote hosts that are not connected (filtered to selected project chips when any are active).
  function unsearched() {
    const wanted = chips.size ? new Set([...chips].map(id => shell.projectById(id)?.connection).filter(Boolean)) : null;
    return (poly.state.connections || []).filter(connection => connection.state !== 'connected' && (!wanted || wanted.has(connection.id)));
  }

  function draw(keep = null, { force = false } = {}) {
    if (pointerLocked && !force) {
      deferredDraw = true;
      if (keep !== null) deferredKeep = keep;
      return;
    }
    if (force) {
      clearTimeout(releaseTimer);
      releaseTimer = null;
      pointerLocked = false;
      deferredDraw = false;
      deferredKeep = null;
    }
    const prevKey = keep === null ? (rows[active]?.key ?? null) : null;
    const prevScroll = keep === null ? list.scrollTop : 0;
    const prevActive = active;
    rows = [];
    recentRows = [];
    const typed = field.value.trim();
    const parts = [];
    if (typed.startsWith('>') || scope === 'Actions' && !typed) {
      // Leading `>` filters directly to actions.
      const query = queryOf(typed.slice(1));
      if (picked?.length) parts.push(...group('Selected text', (query.length ? ranked(query, picked, action => [action.label, action.reason || '']) : picked).map(pickedItem)));
      parts.push(...group('Actions', (query.length ? ranked(query, actions(), command => [command.title]) : actions()).map(actionItem)));
    } else if (!typed && (scope === 'Files' || scope === 'Text')) {
      // No explanatory filler when the search box already has focus.
    } else if (!typed) {
      parts.push(...group('Selected text', (picked || []).map(pickedItem)));
      parts.push(...group('Recent chats', recent.filter(entry => inFilter(entry.project.id)).map((entry, at) => {
        const button = chatItem(entry, { key: shell.keyLabel(`⌘${at + 1}`) });
        recentRows.push(rows.at(-1));
        return button;
      })));
      parts.push(...group('Pinned chats', pinned.filter(entry => inFilter(entry.project.id)).map(entry => chatItem(entry))));
      // Compact "This chat" section when a chat is open, showing only actions available for the current chat.
      if (poly.state.chatId) {
        const activeChat = shell.chatSummary(poly.state.chatId);
        const side = Boolean(activeChat?.sideParent);
        const allCommands = actions();
        const currentActions = [];
        const addCurrent = (id, label = null) => {
          const command = allCommands.find(entry => entry.id === id);
          if (!command || command.enabled === false) return;
          currentActions.push(label ? item({
            mark: icon('keyboard'), label,
            end: keyOf(command.key) ? el('kbd', { class: 'menu-key' }, keyOf(command.key)) : null,
            run: () => poly.commands.run(command.id),
          }) : actionItem(command));
        };
        addCurrent('chat.rename');
        addCurrent('chat.pin', activeChat?.pinned ? 'Unpin Chat' : 'Pin Chat');
        if (!activeChat?.empty) {
          addCurrent('copyConversationMarkdown');
          addCurrent('downloadConversationMarkdown');
        }
        if (!activeChat?.empty && !side) addCurrent('chat.fork');
        addCurrent('openSideChat');
        parts.push(...group('This chat', currentActions));
      }
      parts.push(...group('Quick actions', ['chat.new', 'project.add', 'view.history', 'settings.open']
        .map(id => actions().find(command => command.id === id)).filter(Boolean).map(actionItem)));
    } else if (ISSUE.test(typed)) {
      // `#N` and `!N` look up issue/PR/MR references exclusively rather than matching arbitrary chat/session IDs.
      const refs = issueRows(typed);
      parts.push(...(refs.length ? group('Issues and pull requests', refs) : [el('p', { class: 'palette-empty' }, 'No matches')]));
    } else {
      const found = sections(queryOf(typed));
      found.forEach((section, index) => {
        const shown = (found.length > 1 ? (index ? TRAILING : LEADING) : CAP) + (more[section.id] || 0);
        parts.push(el('div', { class: 'palette-group', role: 'presentation' }, section.title), ...section.items.slice(0, shown).map(section.row));
        const left = section.items.length - shown;
        if (left > 0) {
          const at = rows.length;
          parts.push(item({ key: `more:${section.id}`, label: `${left} more`, className: 'palette-more', stay: true, run: () => { more[section.id] = (more[section.id] || 0) + STEP; draw(at, { force: true }); } }));
        }
      });
      if (!found.length) parts.push(el('p', { class: 'palette-empty' }, 'No matches'));
      for (const line of new Set([searchError, ...history.errors].filter(Boolean))) parts.push(el('p', { class: 'palette-empty' }, line));
      for (const connection of unsearched()) parts.push(el('p', { class: 'palette-note' }, connectionMark(connection.id), `Not searched: ${connection.name} is not connected.`));
    }
    list.replaceChildren(...parts);
    if (keep === null) {
      list.scrollTop = prevScroll;
      const keptAt = prevKey ? rows.findIndex(row => row.key === prevKey) : -1;
      highlight(keptAt >= 0 ? keptAt : Math.min(prevActive, Math.max(0, rows.length - 1)), { scroll: false });
    } else {
      if (keep === 0) list.scrollTop = 0;
      highlight(keep);
    }
  }

  // Asks this Mac's and each connected machine's engine; a session ID is found among the sessions its chats hold
  // (`/api/history/sessions`).
  function take(path, keep) {
    poly.get(path).then(answer => { if (isOpen() && Array.isArray(answer)) { keep(answer); draw(); } })
      .catch(error => { if (isOpen()) { history.errors.add(error.message); draw(); } });
  }
  function readHistory() {
    if (history.asked) return;
    history.asked = true;
    const machines = [null, ...(poly.state.connections || []).filter(connection => connection.state === 'connected').map(connection => connection.id)];
    for (const machine of machines) {
      const on = machine ? `connection=${enc(machine)}` : '';
      take(`/api/history/chats${on ? `?${on}` : ''}`, chats => history.chats.push(...chats.filter(chat => chat.archived).map(chat => ({ chat, machine }))));
      // The sessions each chat holds, for every agent installed on the machine, Claude Code and Codex first.
      const installed = ((machine ? poly.state.remoteAgents?.[machine] : poly.state.agents) || []).filter(agent => agent.installed).map(agent => agent.id);
      for (const agent of new Set(['claude', 'codex', ...installed])) {
        take(`/api/history/sessions?agent=${enc(agent)}${on ? `&${on}` : ''}`, sessions => history.sessions.push(...sessions.filter(session => session.chat).map(session => ({ id: session.id, chat: session.chat }))));
      }
    }
  }
  // Debounced message search (150 ms, stale responses ignored). With project chips, queries each connected project and merges top 50.
  function searchPaths(typed) {
    const q = `q=${enc(typed)}`;
    if (!chips.size) return [`/api/search?${q}`];
    return [...chips].map(id => shell.projectById(id)).filter(project => project && (!project.connection || connected(project.connection)))
      .map(project => `/api/search?${q}&projectId=${enc(project.id)}`);
  }
  function search() {
    clearTimeout(timer);
    ticket += 1;
    hits = [];
    fileHits = [];
    searchError = null;
    more = {};
    const typed = field.value.trim();
    if (ISSUE.test(typed)) { readIssue(typed); draw(0, { force: true }); return; }
    if (typed && !typed.startsWith('>') && ['All', 'Chats'].includes(scope)) readHistory();
    draw(0, { force: true });
    if (!typed || typed.startsWith('>')) return;
    const mine = ++ticket;
    timer = setTimeout(() => oneAtATime(mine, async () => {
      const paths = ['All', 'Text'].includes(scope) ? searchPaths(typed) : [];
      try {
        const answers = await Promise.all(paths.map(path => poly.get(path)));
        if (mine !== ticket || !isOpen()) return;
        // Preserve the query string on each hit so `reveal` can highlight the matching text in the chat.
        const found = answers.flatMap(answer => (Array.isArray(answer) ? answer : [])).map(hit => ({ ...hit, query: typed }));
        hits = paths.length > 1 ? found.sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, CAP) : found;
        if (['All', 'Files'].includes(scope)) {
          // Search files in each selected project's folders on the engine, returning top matches plus any folder errors.
          const projects = chips.size ? [...chips].map(id => shell.projectById(id)).filter(Boolean) : [poly.state.project].filter(Boolean);
          const files = await Promise.all(projects.map(async project => {
            const chatId = project.id === poly.state.project?.id ? poly.state.chatId : null;
            const key = chatId ? `chatId=${enc(chatId)}` : `projectId=${enc(project.id)}`;
            const answer = await poly.get(`/api/files/search?${key}&query=${enc(typed)}&kind=file&limit=${FILE_LIMIT}`);
            const sets = [{ ...answer, folder: chatId ? null : project.path }, ...(answer.others || [])];
            return {
              notes: sets.filter(set => set.error).map(set => set.error),
              more: sets.some(set => set.truncated),
              items: sets.flatMap(set => (set.entries || []).map(entry => ({ path: entry.path, project, chatId, folder: set.folder }))),
            };
          }));
          if (mine !== ticket || !isOpen()) return;
          fileHits = files.flatMap(result => result.items);
          searchError = files.flatMap(result => result.notes).join('; ') || null;
        }
      } catch (error) {
        if (mine !== ticket || !isOpen()) return;
        searchError = error.message;
      }
      draw();
    }), 150);
  }
  // One message search under way at a time, so typing never stacks searches up on the engines: one typed meanwhile waits
  // for it, and is dropped where more was typed since.
  async function oneAtATime(mine, work) {
    while (searching) {
      await searching;
      if (mine !== ticket || !isOpen()) return;
    }
    searching = work().finally(() => { searching = null; });
  }

  // ---- Project filter menu and chips -----------------------------------------------------------------------------------
  // Rendered inside the modal `<dialog>` so pointer events and focus stay within the top layer.
  function changed() {
    for (const id of [...chips]) if (!shell.projectById(id)) chips.delete(id);
    chipsHost.replaceChildren(...[...chips].map(id => {
      const name = projectLabel(shell.projectById(id));
      return el('button', {
        type: 'button', class: 'palette-chip', tabIndex: -1, 'aria-label': `Remove filter ${name}`,
        onmousedown: event => event.preventDefault(), onclick: () => { chips.delete(id); changed(); field.focus(); },
      }, el('span', { class: 'palette-chip-name' }, connectionMark(shell.projectById(id)?.connection), name), icon('close'));
    }));
    search();
  }
  function openFilter() {
    const projects = shell.ordered(poly.state.projects);
    // A choice of one narrows nothing, so Orca offers none (`cmd-j/PaletteFilterMenu.tsx:87-104`).
    if (projects.length < 2) return;
    const focusField = () => { if (isOpen()) field.focus(); };
    const entries = projects.map(project => ({
      mark: connectionMark(project.connection),
      label: projectLabel(project),
      checked: chips.has(project.id),
      focus: focusField,
      run: () => { if (!chips.delete(project.id)) chips.add(project.id); changed(); },
    }));
    if (chips.size) entries.push('-', { label: 'Clear all', focus: focusField, run: () => { chips.clear(); changed(); } });
    closeFilterMenu = poly.ui.menu(projectControl, entries);
  }

  field.addEventListener('input', search);
  field.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); highlight(active + (event.key === 'ArrowDown' ? 1 : -1)); }
    else if (event.key === 'Enter') { event.preventDefault(); if (rows[active]) choose(rows[active]); }
    else if (event.key === 'Tab' && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault(); scope = scopes[(scopes.indexOf(scope) + (event.shiftKey ? scopes.length - 1 : 1)) % scopes.length];
      drawScopes(); search();
    }
    else if (event.key === 'F6') { event.preventDefault(); openFilter(); }
    else if (!field.value) {
      // ⌘1–⌘6 jump directly to recent chats while the search field is empty.
      const at = digits.findIndex(key => shell.matchesKey(key, event));
      if (at >= 0 && recentRows[at]) { event.preventDefault(); choose(recentRows[at]); }
    }
  });
  // Esc clears the search input, then resets a non-All scope, then closes the dialog without bubbling (an open project
  // filter menu handles its own Esc in capture phase via `poly.ui.menu`).
  const escape = () => {
    if (field.value) { field.value = ''; search(); }
    else if (scope !== 'All') setScope('All');
    else close();
  };
  dialog.addEventListener('cancel', event => { event.preventDefault(); escape(); });
  dialog.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    event.preventDefault();
    escape();
  });
  dialog.addEventListener('click', event => { if (event.target === dialog) close(); });
  document.body.append(dialog);
  dialog.showModal();
  draw(0, { force: true });
  field.focus();
  return true;
}
