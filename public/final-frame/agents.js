// The right panel's Agents tab: the open chat's sub-agents, background commands, and side chats live (a row per item
// with its task, status indicator, elapsed time, and latest tool; Enter opens its transcript, x stops it). Each row
// opens its tab (`poly.background.open`: a sub-agent's or side chat's session, or a command's output), where it can be
// read and messaged; Stop sits on the row where its CLI can stop it individually, and Stop all where the CLI stops them
// together (Codex's commands and sub-agents, Claude's sub-agents). Running items list first; completed ones fold under "Done".
// Under them, the chat's CLI sessions: each agent session the chat holds (including side chats), with its ID, folder,
// and timestamp, marking the one its agent resumes next (`ChatState.sessions`, sent with every state of the chat so new
// side-chat sessions show immediately); and when SITREP is enabled, each session's and sub-agent's dashboard link,
// opened in the user's browser with their own sign-in (`GET /api/chats/:id/sitrep`).
import { keepSame } from '../core.js';
import { agentLogo } from '../marks.js';
import { age, agentName } from '../projects.js';
import { onMinute } from '../usage.js';

const enc = encodeURIComponent;
const LIVE = new Set(['running', 'waiting']);

// "12s", "4m 03s", "1h 05m".
function elapsed(from, to = Date.now()) {
  const start = Date.parse(from || '');
  if (!Number.isFinite(start)) return '';
  const seconds = Math.max(0, Math.round((to - start) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, '0')}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}
const tokens = count => (count >= 1000 ? `${(count / 1000).toFixed(count >= 10000 ? 0 : 1)}k tokens` : `${count} tokens`);
// A sub-agent's display name: "{type}: {task}", matching Claude Code and the engine's live naming (`src/claude.ts`
// `taskName`). A title that already includes more than the type is kept as-is (a live row); a finished row whose title
// is its type alone is formatted the same way from its task. Shared by panel rows and sub-agent tab headers (`item.js`).
// Generic agent types (Antigravity's `self`, Claude Code's `general-purpose`) carry no useful distinction and are
// omitted; named or user-defined types (Explore, Plan, custom agents) are kept.
const GENERIC_TYPES = new Set(['self', 'general-purpose', 'default', 'agent', 'subagent']);
const meaningfulType = type => {
  const text = String(type || '').trim();
  return text && !GENERIC_TYPES.has(text.toLowerCase()) ? text : '';
};
export function subagentName(task) {
  const raw = String(task?.type || '').trim();
  const type = meaningfulType(raw);
  const title = String(task?.title || task?.name || '').trim();
  const job = String(task?.task || '').trim().split('\n')[0].trim();
  if (title && title !== raw && !GENERIC_TYPES.has(title.toLowerCase())) return title;
  if (job) return type ? `${type}: ${job}` : job;
  return type || (title && !GENERIC_TYPES.has(title.toLowerCase()) ? title : '') || 'Sub-agent';
}
// A finished sub-agent from chat state (`EndedSubagent`) in the shape of a running item of its kind.
export const asTask = task => (task?.kind ? task : { ...task, kind: 'agent', title: task?.title ?? task?.name ?? '', stoppable: false, output: false });

// A sub-agent is archived with its chat, or a day after it finished; used again, it is running and so no longer listed as ended.
const SUBAGENT_KEPT_MS = 24 * 60 * 60_000;
export const subagentArchived = (chat, task) => (task.kind ?? 'agent') === 'agent'
  && (chat?.archived === true || Date.now() - Date.parse(task.endedAt || '') >= SUBAGENT_KEPT_MS);

export function agents(poly, host) {
  const { el, icon } = poly.ui;
  const root = el('div', { class: 'wb-agents' });
  const list = el('div', { class: 'wb-scroll wb-agents-list', role: 'list', 'aria-label': 'Agents' });
  const head = el('div', { class: 'wb-agents-head' });
  root.append(head, list);
  host.append(root);
  let showDone = poly.store.get('agents-done-open', false) === true;
  let showArchived = poly.store.get('agents-archived-open', false) === true;
  let showSessions = poly.store.get('agents-sessions-open', true) !== false;
  let showSides = poly.store.get('agents-sides-open', true) !== false;
  // SITREP's pages and traces, read when the place comes into view, another chat is on screen, or a turn ends; never on a
  // timer. The sessions themselves are the chat's state's.
  let sessions = { chatId: null, sitrep: null, reading: false, status: null };
  async function readSessions() {
    const chatId = poly.state.chatId;
    if (!chatId || sessions.reading) return;
    sessions = { ...sessions, chatId, reading: true, ...(sessions.chatId === chatId ? {} : { sitrep: null }) };
    const sitrep = await poly.get(`/api/chats/${enc(chatId)}/sitrep`).then(answer => answer, () => null);
    if (poly.state.chatId !== chatId) { sessions.reading = false; return; }
    sessions = { chatId, reading: false, status: poly.state.chat?.status || null, sitrep: sitrep?.state === 'connected' ? sitrep : null };
    draw();
  }
  const sitrepOf = id => sessions.sitrep?.sessions?.find(item => item.session === id) || null;
  // A sub-agent's page in SITREP, for its tab (`final-frame/item.js`).
  poly.agents = { ...(poly.agents || {}), sitrepFor: id => sessions.sitrep?.sessions?.flatMap(item => item.trace?.agents || []).find(item => item.id === id)?.url || null };
  const external = url => poly.open('browser', { url }).catch(error => poly.ui.toast(error.message, { error: true }));
  // A link button's page, in its markup (`data-url`), so that a button kept as it reads the same opens the page it shows.
  const openUrl = event => external(event.currentTarget.dataset.url);
  const stopped = new Set();

  const chat = () => (poly.state.chat && poly.state.chat.id === poly.state.chatId ? poly.state.chat : null);
  function items() {
    const now = chat();
    if (!now) return { live: [], sides: [], done: [], archived: [] };
    const background = (now.background || []).map(asTask);
    const listed = new Set(background.map(task => task.id));
    const ended = (now.subagents || []).filter(task => !listed.has(task.id)).map(task => ({ ...asTask(task), state: ['failed', 'stopped'].includes(task.state) ? task.state : 'done' }));
    // Side chats use their own `status` and agent: running, waiting or idle, never done; listed under their own heading so rows
    // do not need to repeat "Side chat".
    const sides = (now.sides || []).map(side => ({ ...side, kind: 'side', state: side.status, startedAt: side.at }));
    const all = [...background, ...ended];
    const over = all.filter(task => !LIVE.has(task.state));
    return { live: all.filter(task => LIVE.has(task.state)), sides, done: over.filter(task => !subagentArchived(now, task)), archived: over.filter(task => subagentArchived(now, task)) };
  }
  // An item as the chat's state holds it now, for a row's click: a row kept because it reads the same (`keepSame`) was
  // drawn from the item as it was then.
  const current = task => { const { live, sides, done, archived } = items(); return [...live, ...sides, ...done, ...archived].find(item => item.kind === task.kind && item.id === task.id) || task; };
  const nameOf = task => String((task.kind === 'command' ? task.title : task.kind === 'agent' ? subagentName(task) : task.title || task.name) || (task.kind === 'side' ? 'Side chat' : 'Background task')).trim();
  const tasksPath = rest => `/api/chats/${enc(poly.state.chatId)}/tasks/${rest}`;
  async function stop(task) {
    stopped.add(task.id);
    draw();
    try { await poly.post(tasksPath(`${enc(task.id)}/stop`), {}); }
    catch (error) { stopped.delete(task.id); poly.ui.toast(error.message, { error: true }); draw(); }
  }
  async function stopAll(options, tasks) {
    for (const task of tasks) stopped.add(task.id);
    draw();
    try { await poly.post(tasksPath('stop-all'), options); }
    catch (error) { for (const task of tasks) stopped.delete(task.id); poly.ui.toast(error.message, { error: true }); draw(); }
  }
  // What stops together: Codex's background terminals (of the chat, or of one sub-agent) and Codex's sub-agents, its
  // `/stop` and its app's "Stop all subagents in this chat"; Claude's sub-agents, as Claude Code's Ctrl+X Ctrl+K stops
  // its running sub-agents; and Antigravity's, OpenCode's, and Kilo's running sub-agents.
  function together(live) {
    const groups = [];
    const commands = live.filter(task => task.kind === 'command' && !task.stoppable && !stopped.has(task.id));
    for (const sub of [...new Set(commands.map(task => task.sub || null))]) {
      const members = commands.filter(task => (task.sub || null) === sub);
      groups.push({ key: `terminals:${sub || ''}`, label: sub ? `Stop background terminals of ${nameOf(live.find(task => task.id === sub) || { title: 'the sub-agent' })}` : 'Stop background terminals', run: () => stopAll(sub ? { sub } : {}, members), members });
    }
    for (const agent of ['codex', 'claude', 'antigravity', 'opencode', 'kilo']) {
      const agents = live.filter(task => task.kind === 'agent' && task.agent === agent && !String(task.id).startsWith('cli:') && !stopped.has(task.id));
      if (agents.length > 1) groups.push({ key: `agents:${agent}`, label: 'Stop all sub-agents', run: () => stopAll({ agents: true, agent }, agents), members: agents });
    }
    return groups;
  }

  function mark(task) {
    const node = el('span', { class: 'wb-agent-mark', 'aria-hidden': 'true' });
    if (task.state === 'idle') return node;
    const live = LIVE.has(task.state) && !stopped.has(task.id);
    if (live) node.append(el('span', { class: 'spinner' }));
    else node.append(icon(task.state === 'failed' ? 'failed' : task.state === 'stopped' ? 'stop' : 'check'));
    node.dataset.state = stopped.has(task.id) ? 'stopped' : task.state;
    return node;
  }
  // Its agent's logo drawn with the row, so that a row drawn again reads the same as the one on screen (`keepSame`).
  const kindMark = task => el('span', { class: 'wb-agent-kind', 'aria-hidden': 'true' },
    task.kind !== 'command' && task.agent ? agentLogo(task.agent, 16) : icon(task.kind === 'command' ? 'terminal' : task.kind === 'side' ? 'chat' : 'agent'));
  // Live times (`data-since`, `data-ago`) updated in place on each 1 s tick so DOM, keyboard focus, and open menus stay
  // undisturbed.
  function row(task) {
    const live = LIVE.has(task.state) && !stopped.has(task.id);
    const ticking = LIVE.has(task.state);
    // Show state text only when attention is needed or an action is in progress ("Needs you", "Stopping…"). Working,
    // done, failed, and stopped are conveyed by the trailing icon (spinner, check, cross, stop) with the label in the
    // row tooltip.
    const word = stopped.has(task.id) ? 'Stopping…' : task.state === 'waiting' ? 'Needs you' : '';
    const over = task.state === 'idle' ? task.at : subagentArchived(chat(), task) && !live ? task.endedAt : null;
    const time = over ? age(over) : elapsed(task.startedAt, live ? Date.now() : Date.parse(task.endedAt || '') || Date.now());
    const timeEl = time ? el('span', { class: 'wb-agent-time', dataset: ticking ? { since: task.startedAt } : over ? { ago: over } : {} }, time) : null;
    // Subtitle under a sub-agent: its latest tool while working, "N tool uses · N tokens" once done. Its type is not
    // repeated here: meaningful types are in the name (`subagentName`), generic ones ("self") are omitted.
    const facts = [];
    if (live && task.latest) facts.push(task.latest);
    else if (!live && task.kind === 'command' && task.latest) facts.push(task.latest);
    if (!live && Number.isFinite(task.tools)) facts.push(task.tools === 1 ? '1 tool use' : `${task.tools} tool uses`);
    if (Number.isFinite(task.tokens) && task.tokens > 0) facts.push(tokens(task.tokens));
    const sideOpen = task.kind === 'side' && Boolean(poly.tabs?.has?.(`side:${poly.state.chatId}:${task.id}`));
    // The tooltip: its name, its state in words, whether a side chat's tab is open, the task its agent was given where
    // the CLI says it, and its folder.
    const stateWords = { running: 'Working', waiting: 'Needs you', done: 'Done', failed: 'Failed', stopped: 'Stopped' }[task.state] || '';
    const tip = [
      nameOf(task),
      [task.kind === 'side' ? (task.state === 'running' ? 'Working' : '') : stateWords, sideOpen ? 'Open in a tab' : ''].filter(Boolean).join(' · '),
      typeof task.task === 'string' && task.task.trim() && task.task.trim() !== nameOf(task) ? task.task.trim().slice(0, 400) : '',
      task.cwd || '',
    ].filter(Boolean).join('\n');
    const openKey = `open:${task.kind}:${task.id}`;
    const open = el('button', { type: 'button', class: 'wb-agent-open', title: tip, dataset: { focusKey: openKey }, onclick: () => poly.background.open(current(task)) },
      kindMark(task),
      el('span', { class: 'wb-agent-text' },
        el('span', { class: 'wb-agent-name' }, nameOf(task)),
        facts.length ? el('span', { class: 'wb-agent-facts' }, facts.join(' · ')) : null),
      el('span', { class: 'wb-agent-state', dataset: { state: stopped.has(task.id) ? 'stopped' : task.state || '' } },
        word ? el('span', { class: 'wb-agent-word' }, word) : null, timeEl),
      mark(task));
    // A side chat whose tab is open carries the open mark at its row's left edge, as an open item is marked in a list of
    // places (the Dock's dot, VS Code's active bar): one glance tells which are open, and a click on either kind goes to it.
    const node = el('div', { class: 'wb-agent', role: 'listitem', dataset: { live: String(live), ...(sideOpen ? { open: 'true' } : {}) } }, open);
    if (live && task.stoppable) node.append(el('button', { type: 'button', class: 'icon-btn wb-agent-stop', title: 'Stop', 'aria-label': `Stop ${nameOf(task)}`, dataset: { focusKey: `stop:${task.id}`, fallbackFocus: openKey }, onclick: () => stop(current(task)) }, icon('stop')));
    // A side chat's menu is a chat's (`projects.js` `sideChatMenu`): on its ⋯, as a session's row has one, and on a
    // right-click, as a chat's row in the sidebar has it.
    if (task.kind === 'side') {
      const parent = poly.state.chatId;
      const sideMenu = at => import('../projects.js').then(({ sideChatMenu }) => sideChatMenu(at, task.id, parent)).catch(error => poly.ui.toast(error.message, { error: true }));
      open.addEventListener('contextmenu', event => { event.preventDefault(); sideMenu({ x: event.clientX, y: event.clientY }); });
      node.append(el('button', { type: 'button', class: 'icon-btn wb-agent-stop', title: 'More', 'aria-label': `${nameOf(task)} options`, 'aria-haspopup': 'menu', 'aria-expanded': 'false', dataset: { focusKey: `menu:side:${task.id}`, fallbackFocus: openKey }, onclick: event => sideMenu(event.currentTarget) }, icon('more')));
    }
    return node;
  }

  // A session's trace from SITREP (`ChatSitrep`, `SitrepTrace`): status and totals, sub-agents with dashboard links,
  // and newest spans (turns, model requests, tool calls), rendered beneath the row when expanded.
  const opened = new Set();
  const span = ms => {
    if (!Number.isFinite(ms) || ms < 0) return '';
    if (ms < 1000) return `${Math.round(ms)}ms`;
    const seconds = Math.round(ms / 1000);
    return seconds < 60 ? `${(ms / 1000).toFixed(seconds < 10 ? 1 : 0)}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
  };
  function traceOf(trace, page) {
    const box = el('div', { class: 'wb-trace' });
    const totals = [trace.status, trace.model, Number.isFinite(trace.costUsd) ? `$${trace.costUsd.toFixed(2)}` : null,
      Number.isFinite(trace.tokensTotal) ? tokens(trace.tokensTotal) : null, trace.toolFailures ? `${trace.toolFailures} failed ${trace.toolFailures === 1 ? 'tool' : 'tools'}` : null,
      trace.stuck ? 'Stuck' : null].filter(Boolean);
    box.append(el('p', { class: 'wb-trace-facts' }, totals.join(' · ')));
    const names = new Map((trace.agents || []).map(agent => [agent.id, agent.name || agent.description || agent.type || 'Sub-agent']));
    for (const agent of trace.agents || []) {
      box.append(el('div', { class: 'wb-trace-agent' },
        icon('agent'),
        el('span', { class: 'wb-agent-text' },
          el('span', { class: 'wb-agent-name' }, names.get(agent.id)),
          el('span', { class: 'wb-agent-facts' }, [agent.type !== names.get(agent.id) ? agent.type : null, agent.status, agent.model, agent.endedAt ? span(agent.endedAt - agent.startedAt) : null].filter(Boolean).join(' · '))),
        agent.url ? el('button', { type: 'button', class: 'icon-btn', title: 'Open in SITREP', 'aria-label': `Open ${names.get(agent.id)} in SITREP`, dataset: { url: agent.url }, onclick: openUrl }, icon('external')) : null));
    }
    const rows = (trace.rows || []).slice(-60);
    const linked = Boolean(poly.trace?.isOn?.(poly.state.chatId));
    if (rows.length) {
      const list = el('ol', { class: 'wb-trace-rows' });
      for (const row of rows) {
        const what = row.tool || (/model/i.test(row.kind) ? row.model || 'Model request' : row.kind) || 'Step';
        const how = row.t1 === null || row.t1 === undefined ? 'running' : span(row.t1 - row.t0);
        const end = row.outcome || (Number.isFinite(row.exit) ? `exit ${row.exit}` : '');
        const failed = /fail|error|denied|interrupted/i.test(end) || (Number.isFinite(row.exit) && row.exit !== 0);
        // Trace View on for the chat: a turn's, tool call's or failure's row opens that step in SITREP.
        const notable = linked && (failed || Boolean(row.tool) || /turn/i.test(String(row.kind || '')));
        const stepUrl = page && row.id && notable ? `${page}${page.split('#').pop().includes('?') ? '&' : '?'}step=${enc(row.id)}` : null;
        const cells = [
          el('span', { class: 'wb-trace-what' }, what),
          row.agentId && names.has(row.agentId) ? el('span', { class: 'wb-trace-who' }, names.get(row.agentId)) : null,
          el('span', { class: 'wb-trace-how' }, [end, how].filter(Boolean).join(' · ')),
          stepUrl ? el('span', { class: 'wb-trace-jump', 'aria-hidden': 'true' }, icon('external')) : null,
        ];
        if (stepUrl) {
          const trigger = el('button', {
            type: 'button',
            class: 'wb-trace-link',
            title: `Open ${what} in SITREP`,
            'aria-label': `Open ${what}${end ? ` (${end})` : ''} in SITREP`,
            dataset: { url: stepUrl },
            onclick: openUrl,
          }, ...cells);
          list.append(el('li', { class: `wb-trace-row is-linked${failed ? ' is-failed' : ''}` }, trigger));
        } else {
          list.append(el('li', { class: `wb-trace-row${failed ? ' is-failed' : ''}` }, ...cells));
        }
      }
      box.append(list);
    }
    if (trace.more || (trace.rows || []).length > rows.length) box.append(el('p', { class: 'wb-line' }, 'Older steps are in SITREP'));
    if (page) box.append(el('button', { type: 'button', class: 'btn btn-small', dataset: { url: page }, onclick: openUrl }, icon('external'), 'Open in SITREP'));
    return box;
  }
  function sessionRow(session) {
    const found = sitrepOf(session.id);
    const page = found?.url || null;
    const trace = found?.trace || null;
    const facts = [session.kind === 'side' ? 'Side chat' : null, session.current ? 'Resumed next' : null,
      String(session.folder || '').replace(/\/+$/, '').split('/').pop() || null, session.at ? poly.ui.time(session.at) : null].filter(Boolean);
    // Its SITREP page as read when the menu opens: the row, kept while it reads the same, may have been drawn before it.
    const menu = event => { const url = sitrepOf(session.id)?.url || null; poly.ui.menu(event.currentTarget, [
      { label: 'Copy session ID', run: () => navigator.clipboard.writeText(session.id).then(() => poly.ui.toast('Copied'), error => poly.ui.toast(error.message, { error: true })) },
      ...(url ? [{ label: 'Open in SITREP', run: () => external(url) }] : []),
    ]); };
    const kind = el('span', { class: 'wb-agent-kind', 'aria-hidden': 'true' }, session.agent ? agentLogo(session.agent, 16) : icon('agent'));
    const open = opened.has(session.id);
    // A session row is informational: with a trace, clicking toggles the disclosure to show spans beneath it; without
    // one, the row is read-only. Row actions live in its ⋯ menu.
    const parts = [
      ...(trace ? [icon(open ? 'chevron-down' : 'chevron-right')] : []),
      kind,
      el('span', { class: 'wb-agent-text' },
        el('span', { class: 'wb-agent-name' }, `${agentName(session.agent)} · ${String(session.id).slice(0, 8)}`),
        facts.length ? el('span', { class: 'wb-agent-facts' }, facts.join(' · ')) : null),
      trace ? el('span', { class: 'wb-agent-state' }, trace.status || '') : null,
      // The end slot a task row's mark has: its ⋯, shown on hover and focus, covers this and never the status.
      el('span', { class: 'wb-agent-mark', 'aria-hidden': 'true' }),
    ];
    const title = `${agentName(session.agent)} session ${session.id}\n${session.folder || ''}`;
    const row = trace
      ? el('button', { type: 'button', class: 'wb-agent-open wb-session', title, 'aria-expanded': String(open), dataset: { focusKey: `session:${session.id}` }, onclick: () => { if (!opened.delete(session.id)) opened.add(session.id); draw(); } }, parts)
      : el('div', { class: 'wb-agent-open wb-session', title }, parts);
    const node = el('div', { class: 'wb-agent', role: 'listitem' }, row,
      el('button', { type: 'button', class: 'icon-btn wb-agent-stop', title: 'More', 'aria-label': 'Session options', 'aria-haspopup': 'menu', 'aria-expanded': 'false', dataset: { focusKey: `menu:session:${session.id}` }, onclick: menu }, icon('more')));
    return open && trace ? [node, traceOf(trace, page)] : [node];
  }
  function sessionsPart() {
    const list = Array.isArray(chat()?.sessions) ? chat().sessions : [];
    if (!list.length) return [];
    if (sessions.chatId !== poly.state.chatId) sessions = { chatId: null, sitrep: null, reading: false, status: null };
    const parts = [fold('Sessions', list.length, showSessions, 'agents-sessions-open', value => { showSessions = value; })];
    if (!showSessions) return parts;
    // SITREP keeps its sessions behind a sign-in; note it once alongside the dashboard link.
    if (sessions.sitrep?.gated) parts.push(el('div', { class: 'wb-trace-gated' }, el('span', {}, 'SITREP asks for a sign-in to show these sessions.'),
      sessions.sitrep.dashboard ? el('button', { type: 'button', class: 'btn btn-small', dataset: { url: sessions.sitrep.dashboard }, onclick: openUrl }, icon('external'), 'Open in SITREP') : null));
    parts.push(...list.slice().sort((a, b) => Number(b.current) - Number(a.current) || String(b.at || '').localeCompare(String(a.at || ''))).flatMap(sessionRow));
    return parts;
  }
  function fold(label, count, open, key, set) {
    return el('button', { type: 'button', class: 'wb-agents-fold', 'aria-expanded': String(open), dataset: { focusKey: `fold:${key}` }, onclick: () => {
      set(!open);
      poly.store.set(key, !open);
      draw();
    } }, icon(open ? 'chevron-down' : 'chevron-right'), el('span', null, label), el('span', { class: 'wb-agents-count' }, String(count)));
  }
  function draw() {
    // The times on screen brought up to now first, so that a row drawn again reads the same as the row on screen.
    retime();
    const { live, sides, done, archived } = items();
    const groups = together(live);
    // A group's Stop stops the group as it is when pressed (`data-group`): kept while it reads the same, its button was
    // drawn with the members of its time.
    keepSame(head, groups.length ? [el('span', { class: 'spacer' }), ...groups.map(group => el('button', { type: 'button', class: 'btn btn-small', dataset: { group: group.key },
      onclick: () => together(items().live).find(each => each.key === group.key)?.run() }, icon('stop'), group.label))] : []);
    head.hidden = !groups.length;
    const parts = live.map(row);
    // The side chats the person started, under their own heading: what they are says itself once, not on each row.
    if (sides.length) {
      parts.push(fold('Side chats', sides.length, showSides, 'agents-sides-open', value => { showSides = value; }));
      if (showSides) parts.push(...sides.map(row));
    }
    if (done.length) {
      parts.push(fold('Done', done.length, showDone, 'agents-done-open', value => { showDone = value; }));
      if (showDone) parts.push(...done.slice().reverse().map(row));
    }
    if (archived.length) {
      parts.push(fold('Archived', archived.length, showArchived, 'agents-archived-open', value => { showArchived = value; }));
      if (showArchived) parts.push(...archived.slice().reverse().map(row));
    }
    if (!parts.length) parts.push(el('p', { class: 'wb-line' }, 'No sub-agents or background tasks'));
    parts.push(...sessionsPart());
    const active = document.activeElement;
    const inList = active instanceof Element && list.contains(active);
    const focusKey = inList ? active.dataset.focusKey || '' : '';
    const fallbackKey = inList ? active.dataset.fallbackFocus || '' : '';
    const focusAt = inList && !focusKey ? [...list.querySelectorAll('button')].indexOf(active) : -1;
    // Each chat event draws the list again: the rows that read the same stay in the page, and with them a press under
    // way (a row's click acts on its item as the chat holds it then, `current`) and the focus.
    keepSame(list, parts);
    if (inList) {
      const target = (focusKey && list.querySelector(`button[data-focus-key="${CSS.escape(focusKey)}"]`))
        || (fallbackKey && list.querySelector(`button[data-focus-key="${CSS.escape(fallbackKey)}"]`))
        || (focusAt >= 0 ? [...list.querySelectorAll('button')][focusAt] : null);
      target?.focus({ preventScroll: true });
    }
    tick();
  }
  // The times of what runs count on, each second, while the panel shows it — patched in place so focus stays put.
  let timer = 0;
  let shown = false;
  // Each time's words changed in its own text node: a new text node would lose a click pressed on the old one (WebKit).
  function retime() {
    const now = Date.now();
    for (const node of list.querySelectorAll('.wb-agent-time[data-since], .wb-agent-time[data-ago]')) {
      const next = node.dataset.ago ? age(node.dataset.ago) : elapsed(node.dataset.since, now);
      if (next && node.firstChild && node.firstChild.data !== next) node.firstChild.data = next;
    }
  }
  function updateTimes() { retime(); tick(); }
  function tick() {
    clearTimeout(timer);
    timer = 0;
    if (!shown || document.visibilityState !== 'visible' || !list.querySelector('.wb-agent-time[data-since]')) return;
    timer = setTimeout(updateTimes, 1000);
  }
  const onVisibility = () => { if (document.visibilityState === 'visible' && shown) draw(); else tick(); };
  const seen = new IntersectionObserver(entries => { shown = entries.some(entry => entry.isIntersecting); if (shown) { draw(); readSessions(); } else tick(); });
  seen.observe(root);
  // Arrows move along the rows, as Claude Code's ↑ and ↓ in its panel; Return opens (the button's own).
  list.addEventListener('keydown', event => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const buttons = [...list.querySelectorAll('button.wb-agent-open, .wb-agents-fold')];
    const at = buttons.indexOf(document.activeElement);
    if (at < 0) return;
    event.preventDefault();
    buttons[Math.max(0, Math.min(buttons.length - 1, at + (event.key === 'ArrowDown' ? 1 : -1)))]?.focus();
  });
  const offs = [poly.on('chat', () => {
    for (const id of [...stopped]) if (!items().live.some(task => task.id === id)) stopped.delete(id);
    draw();
    // A turn that ended may have begun a session.
    const status = poly.state.chat?.status || null;
    if (shown && sessions.chatId === poly.state.chatId && sessions.status !== status) { sessions.status = status; if (status !== 'running') readSessions(); }
  }), poly.on('route', () => { stopped.clear(); draw(); if (shown) readSessions(); }), poly.on('tabs', () => { if (shown) draw(); }),
    poly.on('trace-mode', () => { if (shown) draw(); }), onMinute(() => { if (shown) draw(); })];
  document.addEventListener('visibilitychange', onVisibility);
  draw();
  return () => {
    clearTimeout(timer);
    seen.disconnect();
    document.removeEventListener('visibilitychange', onVisibility);
    for (const off of offs) if (typeof off === 'function') off();
  };
}
