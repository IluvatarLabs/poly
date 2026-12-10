// The sidebar's lower "This chat" card, separated from the project list by a draggable divider: shows Changes and
// Agents (entry points into the right panel via `poly.panels.right.open`), the working folder and its menu, MCP servers
// by name and state, and other sources (with the full list opened by `/mcp`). Visible lines are customizable from the
// card's ⋯ menu. Imported by `sidebar.js`, which creates the divider and host; reads through `poly` on events only,
// with no timers.
//
// Redraws only when rendered markup changes, so no-op events do not replace DOM nodes. Event-triggered redraws defer
// while a pointer or key press is active so clicks land on the original element, and focus is preserved across redraws;
// direct user clicks redraw immediately.
import { poly, shell } from './core.js';
import { agentMark, baseName, copyText, folderWords, machineName, notConnected, tagChips, tagMenu, tagNames } from './projects.js';
import { connectionMark } from './final-sidebar/shared.js';

const { el, icon, menu, toast } = poly.ui;
const enc = encodeURIComponent;
// Lazy-loaded Sources popover (`final-sidebar/lower.js`), imported on first use.
let more = null, later = null;
const loadMore = () => (later ||= import('./final-sidebar/lower.js').then(module => (more = module)).catch(error => { later = null; throw error; }));

// Customizable card lines (label on the left, value on the right), toggled from the card's ⋯ menu or heading
// right-click. Changes defaults to hidden while the status bar's Git item is visible (to avoid duplication) and shown
// otherwise, until explicitly toggled by the user.
const LINES = [['changes', 'Changes'], ['folder', 'Folder'], ['tags', 'Tags'], ['agents', 'Agents'], ['mcp', 'MCP'], ['sources', 'Sources']];
const SVG = 'http://www.w3.org/2000/svg';
function tagIcon() {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'icon icon-tag');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', 'M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42zM7.5 7.5h.01');
  svg.append(path);
  return svg;
}
// A server's dot by the CLI's own word for its state (`McpServer.status`: Claude's connected, failed, needs-auth, pending,
// disabled; Codex's starting, ready, failed, cancelled); none reported yet, or one on its way, the quiet dot.
const SERVER_TONE = { connected: 'ok', ready: 'ok', failed: 'bad', 'needs-auth': 'warn' };
// Beyond three servers, summarize counts by state using each CLI's terminology: Claude Code reports `pending` as
// "connecting" and `disabled`, while Codex app-server reports "starting" and "cancelled"; ready servers count as
// connected, failed as failed, and `needs-auth` as needs auth. Servers known only from tool calls (not reported by a
// live CLI status) are omitted from state counts.
const SERVER_STATE = { connected: 'connected', ready: 'connected', 'needs-auth': 'auth', failed: 'failed', pending: 'connecting', starting: 'starting', disabled: 'disabled', cancelled: 'cancelled' };
// Each state: its tone, its word for one and for several, and where the line is short the order its whole count gives
// way (1 first). What needs the person stays: needs auth gives way only where even it and failed cannot both stand whole
// (the narrowest sidebar with a Reconnect), rather than show a number without its word; failed never does.
const STATES_SHOWN = [['connected', 'ok', 'connected', 'connected', 3], ['auth', 'warn', 'needs auth', 'need auth', 4], ['failed', 'bad', 'failed', 'failed', 0],
  ['connecting', 'idle', 'connecting', 'connecting', 2], ['starting', 'idle', 'starting', 'starting', 2], ['disabled', 'idle', 'disabled', 'disabled', 1], ['cancelled', 'idle', 'cancelled', 'cancelled', 1]];

// Draws "This chat" into `host` and keeps it up to date. Called once by `sidebar.js`'s mount. `showWorktree()` reports
// whether the sidebar's worktree line is enabled. Returns `{ redraw(), hide(value) }`.
export function mount(host, { showWorktree }) {
  const saved = poly.store.get('lower', null) || {};
  const folded = { chat: false, ...(saved.folded || {}) };
  const keepFolds = () => poly.store.set('lower', { ...(poly.store.get('lower', null) || {}), folded: { ...folded } });
  // The lines the person chose, each `true` or `false`; one never chosen takes its default (`lineShown`).
  const readLines = () => { const kept = (poly.store.get('lower', null) || {}).lines; return kept && typeof kept === 'object' ? { ...kept } : {}; };
  let chosen = readLines();
  const barShowsGit = () => poly.store.get('status-bar', true) !== false && (poly.store.get('status-bar.items', null) || {}).git !== false;
  const lineShown = id => (typeof chosen[id] === 'boolean' ? chosen[id] : id === 'changes' ? !barShowsGit() : true);
  function setLines(next) {
    chosen = next;
    poly.store.set('lower', { ...(poly.store.get('lower', null) || {}), lines: { ...next } });
    draw(true);
  }
  function linesMenu(at) {
    menu(at, [
      ...LINES.map(([id, label]) => ({
        label, checked: lineShown(id), run: () => setLines({ ...chosen, [id]: !lineShown(id) }),
        title: id === 'changes' && typeof chosen.changes !== 'boolean' ? 'Shown while the status bar does not show Git' : null,
      })),
      '-',
      { label: 'Reset to Default', disabled: !Object.keys(chosen).length, run: () => setLines({}) },
    ]);
  }
  // A 30 px heading whose leading chevron folds the section to its header; ⋯ at the right (and right-click) toggles lines.
  const body = el('div', { class: 'lower-body', hidden: folded.chat });
  const toggle = el('button', { type: 'button', class: 'lower-toggle', 'aria-expanded': String(!folded.chat), onclick: () => setFold(!folded.chat) },
    icon('chevron-down'), el('span', { class: 'lower-title' }, 'This chat'));
  const choose = el('button', { type: 'button', class: 'icon-btn', title: 'Choose what This chat shows', 'aria-label': 'Choose what This chat shows', 'aria-haspopup': 'menu',
    onclick: event => linesMenu(event.currentTarget) }, icon('more'));
  const heading = el('div', { class: 'lower-heading', oncontextmenu: event => { event.preventDefault(); linesMenu(event); } }, toggle, el('span', { class: 'lower-tools' }, choose));
  const node = el('section', { class: 'lower-section', 'aria-label': 'This chat', hidden: true }, heading, body);
  function setFold(value) {
    folded.chat = value;
    keepFolds();
    toggle.setAttribute('aria-expanded', String(!value));
    body.hidden = value;
    draw(true);
  }
  // Popover list over Sources.
  const pop = el('div', { class: 'lower-pop', popover: 'auto', role: 'dialog' });
  host.append(node, pop);

  // ---- Drawing the part only when it changed ---------------------------------------------------------------------------
  const drawn = new WeakMap();
  let pressing = false;
  let waiting = false;
  const focusable = container => [...container.querySelectorAll('button')];
  function paint(container, nodes, force = false) {
    const scratch = document.createElement('div');
    scratch.append(...nodes);
    const markup = scratch.innerHTML;
    if (drawn.get(container) === markup) return false;
    if (pressing && !force) { waiting = true; return false; }
    drawn.set(container, markup);
    const focused = focusable(container).indexOf(document.activeElement);
    container.replaceChildren(...scratch.childNodes);
    if (focused >= 0) {
      const items = focusable(container);
      items[Math.min(focused, items.length - 1)]?.focus({ preventScroll: true });
    }
    return true;
  }
  // A press is held from the pointer's or the key's going down on the part until it comes up and its click has run.
  const release = () => {
    if (!pressing) return;
    setTimeout(() => { pressing = false; if (waiting) { waiting = false; draw(); } }, 0);
  };
  host.addEventListener('pointerdown', () => { pressing = true; }, true);
  host.addEventListener('keydown', event => { if (event.key === ' ' || event.key === 'Enter') pressing = true; }, true);
  window.addEventListener('pointerup', release, true);
  window.addEventListener('pointercancel', release, true);
  window.addEventListener('keyup', release, true);

  // A line of the list over Sources: its mark, its words, what stands at its right; a click opens what it names.
  function line({ mark, label, title = null, end = [], run = null, kind = null }) {
    const parts = [typeof mark === 'string' ? icon(mark) : mark, el('span', { class: 'lower-label' }, label), el('span', { class: 'lower-end' }, end)];
    return run
      ? el('button', { type: 'button', class: 'lower-line', title: title || label, onclick: run, dataset: kind ? { line: kind } : {} }, parts)
      : el('div', { class: 'lower-line', title: title || label, dataset: kind ? { line: kind } : {} }, parts);
  }
  // A line of the card: icon, secondary-colour label on the left, value on the right; clicking opens what it names.
  function cardLine({ mark, label, value = [], title = null, run, kind }) {
    return el('button', { type: 'button', class: 'lower-line card-line', title: title || label, onclick: run, dataset: { line: kind } },
      typeof mark === 'string' ? icon(mark) : mark, el('span', { class: 'lower-label' }, label), el('span', { class: 'lower-value' }, value));
  }
  const words = text => el('span', { class: 'lower-words' }, text);

  // ---- This chat -------------------------------------------------------------------------------------------------------
  const openChat = () => (poly.state.chat && poly.state.chat.id === poly.state.chatId ? poly.state.chat : null);
  // Entry point to the corresponding right-panel tab; falls back to its command before `poly.panels` is ready.
  const openPlace = (place, command) => () => {
    if (poly.panels?.right?.open) Promise.resolve(poly.panels.right.open(place)).catch(shell.fail);
    else poly.commands.run(command);
  };
  // Changes line: "{n} changed" plus tracked additions/deletions (omitting zero counts), read from Review's latest scan;
  // clicking opens Changes. Hidden for non-Git folders. On a disconnected remote host or when the chat's worktree is
  // missing, stale counts are suppressed and the line reads "Changes" alone.
  function changesLine(chatId, chat, summary, project) {
    // Review's reading is asked only once the workbench, its giver, is mounted (`poly.workbench`, set after `review.js`
    // gives `poly.review`): before, the line stands without counts, and the reading's `review` event draws them.
    const reading = poly.workbench ? poly.review?.reading(chatId) : null;
    const repo = reading ? reading.repo !== false : Boolean(chat?.worktree ?? summary?.worktree) || project?.repo === true;
    if (!repo) return null;
    const value = [];
    if (reading?.changed && !notConnected(project) && poly.worktree.place()?.kind !== 'missing') {
      value.push(words(`${reading.changed} changed`));
      if (reading.added) value.push(el('span', { class: 'count-added' }, `+${reading.added}`));
      if (reading.removed) value.push(el('span', { class: 'count-removed' }, `−${reading.removed}`));
    }
    return cardLine({ mark: 'review', label: 'Changes', value, kind: 'changes', run: openPlace('changes', 'view.review') });
  }
  // Sub-agents line: combines running background agents and finished sub-agents from chat state (matching the right
  // panel's Agents count), with agent marks and working/done counts; clicking opens Agents.
  function subagentsLine(chat) {
    const running = (chat?.background || []).filter(task => task.kind === 'agent');
    const ended = (chat?.subagents || []).filter(item => !running.some(task => task.id === item.id));
    const all = [...running, ...ended];
    if (!all.length) return null;
    const working = all.filter(task => task.state === 'running' || task.state === 'waiting').length;
    const done = all.filter(task => task.state === 'done').length;
    const counts = [working ? `${working} working` : '', done ? `${done} done` : ''].filter(Boolean).join(' · ');
    const agents = [...new Set(all.map(task => task.agent).filter(Boolean))].slice(0, 3);
    return cardLine({ mark: 'agent', label: 'Agents', kind: 'agents', title: `Sub-agents${counts ? `: ${counts}` : ''}`, run: openPlace('agents', 'view.agents'),
      value: [el('span', { class: 'lower-marks' }, agents.map(id => agentMark(id))), counts ? words(counts) : null] });
  }
  // Working folder line: path on hover, project/worktree label (and host mark for remote folders), with a context menu.
  // When a chat's worktree is missing, Open terminal and Reveal in Finder are disabled with the restore prompt tooltip
  // while Copy path remains available.
  function folderLine(chat, summary, project) {
    const path = chat?.cwd || project?.path;
    if (!path) return null;
    const remote = Boolean(project?.connection);
    // Value: project name plus working tree when in a linked worktree or outside the project folder ("project · branch"),
    // with host mark and name for remote folders. Local/Worktree badges stay on the composer chip alone.
    const checkout = chat?.checkout || summary?.checkout || null;
    const own = project && !project.standalone ? project.name : baseName(path);
    const away = project?.path && path.replace(/\/+$/, '') !== project.path.replace(/\/+$/, '');
    const tree = away || chat?.worktree || summary?.worktree ? checkout?.tree?.name || checkout?.branch || baseName(path) : '';
    const value = [words([own, tree].filter(Boolean).join(' · ')),
      remote ? el('span', { class: 'lower-machine' }, connectionMark(project.connection), machineName(project.connection)) : null];
    return cardLine({ mark: 'folder', label: 'Folder', value, title: folderWords(project, path), kind: 'folder', run: event => {
      const place = poly.worktree.place();
      const gone = place?.kind === 'missing' ? place.words : null;
      menu(event.currentTarget, [
        // New terminals start in the chat's working folder (including its worktree).
        { label: 'Open terminal', disabled: Boolean(gone), title: gone, run: () => { if (poly.workbench?.terminal) Promise.resolve(poly.workbench.terminal({})).catch(shell.fail); else toast('Terminals are not available.', { error: true }); } },
        { label: 'Reveal in Finder', disabled: remote || Boolean(gone), title: gone || (remote ? `On ${machineName(project.connection)}` : null), run: () => poly.open('finder', { path: '' }).catch(shell.fail) },
        { label: 'Copy path', run: () => copyText(path) },
      ]);
    } });
  }
  // Tags line: shown automatically when the open chat has at least one tag; clicking opens the chat's Tag menu.
  function tagsLine(chatId, chat, summary) {
    const ids = summary?.tags ?? chat?.tags ?? [];
    const chips = tagChips(ids, { max: 2 });
    if (!chips) return null;
    const names = tagNames(ids);
    return cardLine({
      mark: tagIcon(), label: 'Tags', value: [chips], kind: 'tags',
      title: `Tags: ${names.join(', ')}`,
      run: event => tagMenu(event.currentTarget, chatId),
    });
  }
  // Sources used by the chat: attached/touched files, MCP servers with call counts and state, and web searches.
  let servers = null;
  const sourcesOf = chat => chat?.sources || { files: [], servers: [], searches: [] };
  // Human-readable source counts.
  const counted = (count, one, many) => (count ? `${count} ${count === 1 ? one : many}` : '');
  // Attached/touched files and web searches (MCP servers have their own line); clicking opens the full Sources popover.
  function sourcesLine(chat) {
    const sources = sourcesOf(chat);
    const files = sources.files.length + (sources.activity?.length || 0);
    const parts = [counted(files, 'file', 'files'), counted(sources.searches.length, 'search', 'searches')].filter(Boolean);
    if (!parts.length) return null;
    return cardLine({ mark: 'link', label: 'Sources', value: [words(parts.join(' · '))], kind: 'sources', run: event => openList(event.currentTarget) });
  }
  // MCP servers line: fits on a single row regardless of server count — shows server names with status dots when three or
  // fewer fit, otherwise summarizes counts by state ("5 connected · 2 failed") without ever dropping labels for bare
  // numbers (`fitServers`). When exactly one Claude Code server has failed and the chat's Claude process is live, shows
  // an inline Reconnect button; otherwise clicking opens the Sources popover with live status, Reconnect, and Manage MCP
  // servers….
  function mcpLine(chat) {
    const sources = sourcesOf(chat);
    const known = sources.servers;
    if (!known.length) return null;
    // Each server in the tooltip by the line's own word for its state ("connecting", "needs auth"), so the two agree.
    const said = server => STATES_SHOWN.find(([state]) => state === SERVER_STATE[server.status])?.[2] || server.status;
    const facts = server => [server.name, said(server), server.calls ? `${server.calls} ${server.calls === 1 ? 'call' : 'calls'}` : ''].filter(Boolean).join(' · ');
    const dot = tone => el('span', { class: 'lower-dot', dataset: { tone } });
    const counts = new Map();
    for (const server of known) {
      const state = SERVER_STATE[server.status];
      if (state) counts.set(state, (counts.get(state) || 0) + 1);
    }
    const parts = STATES_SHOWN.filter(([state]) => counts.has(state)).map(([state, tone, one, many, rank]) => {
      const count = counts.get(state);
      const total = `${count} ${count === 1 ? one : many}`;
      return el('span', { class: 'lower-server', dataset: rank ? { tone, rank, count } : { tone, count }, title: total }, dot(tone), words(total));
    });
    // How many servers the counts given way leave out, at the line's end in the muted colour (`fitServers`), as the bar's
    // items say how many more ("+2").
    const more = parts.length ? el('span', { class: 'lower-more', hidden: true }) : null;
    const counted = el('span', { class: 'lower-counted' }, parts.length ? [...parts, more] : [words(`${known.length} servers`)]);
    const named = known.length <= 3 ? el('span', { class: 'lower-named' }, known.map(server => {
      const tone = SERVER_TONE[server.status] || 'idle';
      return el('span', { class: 'lower-server', dataset: { tone }, title: facts(server) }, dot(tone), words(server.name));
    })) : null;
    const row = cardLine({ mark: 'code', label: 'MCP', kind: 'mcp', title: `MCP servers:\n${known.map(facts).join('\n')}`,
      value: [el('span', { class: 'lower-servers' }, named, counted)], run: event => openList(event.currentTarget) });
    const failed = known.filter(server => server.agent === 'claude' && server.status === 'failed');
    if (failed.length !== 1 || !(sources.live || []).includes('claude')) return row;
    const again = `Reconnect ${failed[0].name}`;
    return el('div', { class: 'lower-mcp' }, row,
      el('button', { type: 'button', class: 'icon-btn lower-reconnect', title: again, 'aria-label': again, onclick: () => reconnect(failed[0]) }, icon('refresh')));
  }
  // The MCP line fitted to its room, never a number without its word: two or three names while none is cut (one name is
  // cut, as a folder's is); else the counts, whole, a count with no room given up whole, the least needed first
  // (disabled or cancelled, then connecting or starting, then connected, then needs auth), never failed nor the last
  // count, and "+N" at the end for the servers they held, so that one given up is known to be there; only a last count
  // too wide for the line is cut at its end, a "+N" of quiet states given up first. The line's tooltip and the list name
  // every server. Run after every drawing and as the sidebar's width changes.
  function fitServers() {
    for (const box of body.querySelectorAll('.lower-servers')) {
      const named = box.querySelector('.lower-named');
      const counted = box.querySelector('.lower-counted');
      const parts = [...counted.querySelectorAll(':scope > .lower-server')];
      const more = counted.querySelector(':scope > .lower-more');
      for (const part of parts) part.hidden = false;
      if (more) more.hidden = true;
      counted.classList.remove('tight');
      if (named) {
        named.hidden = false;
        counted.hidden = true;
        if (named.children.length === 1 || [...named.querySelectorAll('.lower-words')].every(cut => cut.scrollWidth <= cut.clientWidth + 1)) continue;
        named.hidden = true;
      }
      counted.hidden = false;
      // The counts never shrink, so they fit where they are no wider than the line.
      const fits = () => counted.offsetWidth <= box.clientWidth + 1;
      for (const part of parts.filter(item => item.dataset.rank).sort((a, b) => a.dataset.rank - b.dataset.rank)) {
        if (fits() || parts.filter(item => !item.hidden).length === 1) break;
        part.hidden = true;
        const gone = parts.filter(item => item.hidden);
        more.textContent = `+${gone.reduce((sum, item) => sum + Number(item.dataset.count), 0)}`;
        more.title = gone.map(item => item.title).join(' · ');
        more.hidden = false;
      }
      // Where even the last count and "+N" do not fit (the narrowest sidebars), a "+N" for quiet states (connected,
      // connecting, disabled) gives way before that count's words are cut; one that holds a "needs auth" stays.
      if (!fits() && more && !more.hidden && !parts.some(item => item.hidden && item.dataset.tone === 'warn')) more.hidden = true;
      if (!fits()) counted.classList.add('tight');
    }
  }
  if (typeof ResizeObserver === 'function') new ResizeObserver(fitServers).observe(body);
  const sourcesAnchor = () => body.querySelector('[data-line="mcp"]') || body.querySelector('[data-line="sources"]') || toggle;
  let hidden = false;
  function drawChat(force = false) {
    const chatId = poly.state.chatId;
    node.hidden = hidden || !chatId;
    if (!chatId || folded.chat) { paint(body, [], force); return; }
    const chat = openChat();
    const summary = shell.chatSummary(chatId);
    const project = poly.state.project;
    const lines = {
      changes: () => changesLine(chatId, chat, summary, project),
      folder: () => folderLine(chat, summary, project),
      tags: () => tagsLine(chatId, chat, summary),
      agents: () => subagentsLine(chat),
      mcp: () => mcpLine(chat),
      sources: () => sourcesLine(chat),
    };
    if (paint(body, LINES.filter(([id]) => lineShown(id)).map(([id]) => lines[id]()).filter(Boolean), force)) fitServers();
    if (open) {
      popAnchor = sourcesAnchor();
      drawPop(force);
    }
  }

  // ---- The list over Sources -------------------------------------------------------------------------------------------
  let open = false;
  let popAnchor = null;
  let popChat = null;
  function openList(anchor) {
    if (!more) { loadMore().then(() => openList(anchor)).catch(shell.fail); return; }
    if (pop.matches(':popover-open')) { pop.hidePopover(); return; }
    open = true;
    popAnchor = anchor;
    popChat = poly.state.chatId;
    servers = null;
    readServers();
    pop.showPopover();
    drawPop(true);
    pop.querySelector('button')?.focus();
  }
  // Composer `/mcp` invokes `chat.sources`: shows the sidebar, unfolds This chat, opens the Sources popover, and queries
  // live MCP server status from the chat's active process. Falls back to anchoring on the heading if no sources line exists.
  poly.commands.register('chat.sources', {
    run: () => {
      if (!poly.state.chatId) { poly.ui.toast('There are no sources to show yet. Start a chat first.'); return true; }
      if (!poly.state.sidebarShown) poly.commands.run('view.sidebar');
      if (hidden) poly.commands.run('view.history-leave');
      if (folded.chat) setFold(false);
      if (!pop.matches(':popover-open')) openList(sourcesAnchor());
      return true;
    },
  });
  pop.addEventListener('toggle', event => {
    if (event.newState !== 'closed') return;
    open = false;
    if (popAnchor?.isConnected && (pop.contains(document.activeElement) || document.activeElement === document.body)) popAnchor.focus();
  });
  // Query live MCP server status from the chat's running process when the popover opens; supports Reconnect on Claude.
  function readServers() {
    const chatId = poly.state.chatId;
    poly.get(`/api/chats/${enc(chatId)}/mcp`).then(answer => {
      if (popChat !== chatId) return;
      servers = Array.isArray(answer) ? answer : null;
      drawPop();
    }, error => { if (popChat === chatId) toast(error.message, { error: true }); });
  }
  function reconnect(server) {
    const chatId = poly.state.chatId;
    poly.post(`/api/chats/${enc(chatId)}/mcp/reconnect`, { name: server.name }).then(() => { if (popChat === chatId) readServers(); }, shell.fail);
  }
  // Every MCP server Poly's CLIs hold, added or removed, is Settings' (Extensions › MCP servers), one click from the list.
  const manage = () => { pop.hidePopover(); poly.settings.open('mcp'); };
  // The list's drawing comes with its first opening (`final-sidebar/lower.js`).
  function drawPop(force = false) {
    if (!open || !pop.matches(':popover-open')) return;
    more.drawPop({ pop, openChat, paint, sourcesOf, servers, popChat, popAnchor, line, reconnect, manage, el, icon, poly }, force);
  }

  let drawnOnce = false;
  function draw(force = false) {
    drawnOnce = true;
    drawChat(force);
  }
  const ifDrawn = fn => () => { if (drawnOnce) fn(); };
  poly.on('route', () => { pop.hidePopover(); draw(); });
  poly.on('index', () => draw());
  poly.on('chat', () => draw());
  // What the card shows is the open chat's alone: another chat's summary leaves it as it is.
  poly.on('summary', summary => { if (drawnOnce && summary?.id === poly.state.chatId) draw(); });
  poly.on('worktree', ifDrawn(draw));
  poly.on('review', event => { if (drawnOnce && (!event?.chat || event.chat === poly.state.chatId)) draw(); });
  poly.on('connection', ifDrawn(draw));
  poly.on('settings', ifDrawn(draw));
  // Changes follows the status bar's Git item visibility until the user explicitly toggles it.
  poly.on('prefs', event => { if (drawnOnce && (event?.key === 'status-bar' || event?.key === 'status-bar.items')) draw(); });
  document.addEventListener('visibilitychange', ifDrawn(draw));
  window.addEventListener('resize', () => drawPop());
  return {
    redraw: () => { if (drawnOnce) draw(true); },
    // History occupies the full sidebar height while open, so hide this card until History closes.
    hide(value) { hidden = value; if (value) pop.hidePopover(); draw(true); },
  };
}
