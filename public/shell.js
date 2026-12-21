// Window frame: middle tab panes with Chat as the first tab (`poly.tabs`, core.js), right panel and divider, collapsible
// sidebar, top bar controls, and the empty-window state. Mounts shell components, then workbench and conversation
// (`workbench.js`, then `conversation.js`, so right-panel tabs appear in expected order), then connects to the engine.
// Chats opened to the side mount inside their own pane tab (`makeChatTab`).
import { poly, shell, start } from './core.js';
import { mount as mountKeys, sendMenuKeys } from './keys.js';
import { mount as mountSidebar } from './sidebar.js';
import { addFolders, agentName, agentOn, chatMenu, importProjects, mount as mountProjects, notConnected, openChatInTerminal, resumeRefusal, resumesInTerminal, runAction, setChatTitle } from './projects.js';
import { mount as mountPalette } from './palette.js';
import { mount as mountSettings } from './settings.js';
import { mount as mountNotify } from './notify.js';
import { mount as mountStatusBar } from './status-bar.js';
import { mountSection as mountUsage } from './usage.js';
import { mount as mountMobileShell } from './mobile-shell.js';

const { el, icon } = poly.ui;
const root = document.documentElement;
const frame = document.getElementById('shell');
const sidebar = document.getElementById('sidebar');
const main = frame.querySelector('.main');
if (poly.app.native) frame.classList.add('native');

const right = shell.panel('right', document.getElementById('panel-right'));
// Plan usage section pinned to the bottom of the right panel under whichever tab is active (`usage.js` `mountSection`).
mountUsage(right.host);
// "Chat" is the first tab in the center workspace: move `#conversation` and `#composer` into its body before
// `conversation.js` mounts. Its context menu combines the chat menu with Split right / Split down.
shell.tabs.chatBody.append(document.getElementById('conversation'), document.getElementById('composer'));
// Chat tab context menu (and bar ⋯ when Chat is active): combines the chat menu with New side chat and Open in.
shell.tabs.setChatMenu(async (anchor, chatId, extra, tail = []) => {
  const own = await openInItem({ chatId });
  chatMenu(anchor, chatId, [...sideItem(chatId), ...(own ? [own] : []), ...extra], tail);
});
shell.tabs.setChatRename((chatId, title) => setChatTitle(chatId, title));
shell.tabs.render();
// The middle's own chat, whose parts are mounted with a `poly` of its own (core.js `chatTabs`), as each chat opened
// beside it is (`makeChatTab`, below).
const home = shell.chatTabs.create({ panel: right });

// ---- Sizes and dividers ----------------------------------------------------------------------------------------------
// Sidebar width (200–520 px, default 275 px, capped so the middle panes and open right panel keep their minimums) and
// right panel width (min 200 px, default 380 px, leaving at least 320 px for the middle) are persisted in storage.
// Each divider uses `core.js` `ui.sash`: drag to resize, arrow keys step 16 px (48 px with ⇧), double-click resets.
// Dragging past half the minimum (100 px) marks the region as collapsing and hides it on release (restoring the prior
// size when toggled back). 200 px is the lower bound where 13 px chat titles and filenames remain legible.
const START = { sidebar: 275, right: 380 };
const LEAST = { sidebar: 200, right: 200 };
const sizes = poly.store.get('layout', {}) || {};
const sidebarWidth = () => (frame.classList.contains('sidebar-hidden') ? 0 : sidebar.getBoundingClientRect().width);
const BOUNDS = {
  sidebar: () => [LEAST.sidebar, Math.max(LEAST.sidebar, Math.min(520, innerWidth - shell.tabs.least() - (shell.panelParts.right.api.isOpen() ? PANEL_LEAST : 0)))],
  right: () => [LEAST.right, Math.max(LEAST.right, innerWidth - sidebarWidth() - 320)],
};
const VARS = { sidebar: '--sidebar-saved', right: '--right-w' };
function setSize(name, value) {
  if (value === null) delete sizes[name];
  else {
    const [low, high] = BOUNDS[name]();
    sizes[name] = Math.round(Math.min(high, Math.max(low, value)));
  }
  root.style.setProperty(VARS[name], `${sizes[name] ?? START[name]}px`);
  fit();
}
for (const name of Object.keys(VARS)) if (sizes[name]) root.style.setProperty(VARS[name], `${sizes[name]}px`);
const keepSizes = () => poly.store.set('layout', sizes);
function divider(host, name, sign, label, measure, collapse) {
  let from = 0;
  let going = false;
  const region = () => (name === 'sidebar' ? sidebar : right.host);
  const mark = on => { going = on; region().classList.toggle('collapsing', on); };
  const handle = poly.ui.sash({
    axis: 'x', label,
    start: () => { from = measure(); mark(false); },
    move: delta => {
      const want = from + sign * delta;
      if (want < LEAST[name] / 2) { mark(true); setSize(name, LEAST[name]); return; }
      mark(false);
      setSize(name, want);
    },
    end: escaped => {
      const collapsing = going && !escaped;
      mark(false);
      if (collapsing) setSize(name, from);
      keepSizes();
      if (collapsing) collapse();
    },
    reset: () => { setSize(name, null); keepSizes(); },
    step: delta => { setSize(name, measure() + sign * delta); keepSizes(); },
  });
  handle.style.setProperty('left', '-4px');
  host.append(handle);
  return handle;
}
const sidebarDivider = divider(main, 'sidebar', 1, 'Resize the sidebar', sidebarWidth, () => setSidebar(true));
const rightDivider = divider(right.host, 'right', -1, 'Resize the panel', () => right.host.getBoundingClientRect().width, () => { if (shell.panelParts.right.api.isOpen()) shell.panelParts.right.api.toggle(); });

// The right panel sits beside the middle panes (never overlaying chat, composer, or splits), while the middle preserves
// the minimum width needed by its panes (`shell.tabs.least`: 320 px for a single chat plus top-bar chrome). As the
// window narrows, the panel shrinks down to `PANEL_LEAST`; next, the sidebar yields temporarily (preserving the user's
// ⌘B preference so it returns when space reopens); if splits still do not fit, splits fold into tabs (`crowdedSplit`)
// and unfold once room returns. Re-showing the sidebar (⌘B) or opening a split when space is tight closes the panel so
// the newer user action wins.
const PANEL_LEAST = 280;
let sidebarHidden = false;
let sidebarGave = false;
// Responsive browser drawer: in the browser backup (not the native Mac app), when the viewport cannot fit both a 240 px
// sidebar and the middle's minimum width, the sidebar becomes an overlay drawer (closed by default, not persisted,
// dismissed by Esc, backdrop click, or selecting a chat). Below 600 px in a browser, the right panel also opens as a
// fixed slide-over sheet so the center chat column is never crushed.
let drawer = false;
let drawerOpen = false;
let panelSheet = false;
const scrim = el('div', { class: 'sidebar-scrim', hidden: true, onclick: () => setDrawer(false) });
const panelScrim = el('div', { class: 'panel-scrim', hidden: true, onclick: () => { if (shell.panelParts.right.api.isOpen()) shell.panelParts.right.api.toggle(); } });
frame.append(scrim, panelScrim);
shell.chatsCovered = () => frame.inert || !scrim.hidden || !panelScrim.hidden || Boolean(shell.isMobileInboxOpen?.());
function setDrawer(open) {
  if (drawerOpen === open) return;
  if (open && panelSheet && shell.panelParts.right.api.isOpen()) shell.panelParts.right.api.toggle();
  drawerOpen = open;
  showSidebar();
  if (open) sidebar.querySelector('.side-row.selected, .side-row')?.focus({ preventScroll: true });
}
shell.closeOverlays = () => {
  if (drawer && drawerOpen) setDrawer(false);
  if (panelSheet && shell.panelParts.right?.api.isOpen()) shell.panelParts.right.api.toggle();
};
// The sidebar's width while shown, as styles.css `--sidebar-w` gives it; worked out, not measured, since the sidebar
// has none while hidden and only part of it while it slides in.
const sidebarFull = () => Math.max(LEAST.sidebar, Math.min(sizes.sidebar ?? START.sidebar, 520, innerWidth - 320));
// What the sidebar takes back of the middle when the panel closes, for core.js `makeRoomBeside`.
shell.sidebarBack = () => (sidebarGave ? sidebarFull() : 0);
let leastBefore = { chat: undefined, least: 0 };
function fit() {
  const panel = shell.panelParts.right;
  // Full view (core.js `renderPanes`, `workspace-full`) shows neither the sidebar nor the panel, and changes neither.
  const full = frame.classList.contains('workspace-full');
  let open = !full && panel.api.isOpen();
  // The choices below are made from the panes as they would be with no split folded (core.js `unfoldedRoot`), so that
  // no fold changes them: a split folds for want of the room these choices leave it (`crowdedSplit`), and choices made
  // from the folded panes gave the room back, the split came back, and the two undid each other at some widths, the
  // sidebar showing and hiding without end.
  const least = shell.tabs.least({ lead: false, unfolded: true });
  const leastGiven = shell.tabs.least({ lead: true, unfolded: true });
  drawer = !poly.app.native && innerWidth < 240 + least;
  panelSheet = !poly.app.native && (innerWidth <= 600 || frame.classList.contains('phone-ui'));
  frame.classList.toggle('sidebar-drawer', drawer);
  frame.classList.toggle('panel-sheet', panelSheet);
  rightDivider.hidden = panelSheet;
  if (!drawer) drawerOpen = false;
  if (panelSheet && open && drawer && drawerOpen) setDrawer(false);
  panelScrim.hidden = !(panelSheet && open);
  // The middle's least with the sidebar given way, hidden or a drawer: the left group then stands over the top-left pane.
  const middleLeast = gave => (gave || sidebarHidden || drawer ? leastGiven : least);
  const side = sidebarHidden || full || drawer ? 0 : sidebarFull();
  // A pane opened beside the chat closes the panel where the middle has no room for both, the sidebar as it stands or
  // given way; only a pane opened in the chat on screen, not another chat's panes coming on screen. Full view's one
  // pane is not a change of the panes: coming back from it opens none. Told by the panes' own least, without the room
  // of the window's controls over them: that room changes as the panel opens or shuts (frame.css: the corner's toggle
  // leaves the row, the grid's group takes its right padding, measured as the panel shows, core.js `watchBar`), and
  // read as a pane opened, it shut the panel just opened wherever the panel cannot keep its least beside the panes.
  const chat = poly.state.chatId || null;
  const panes = shell.tabs.least({ unfolded: true, controls: false });
  const grew = !full && chat === leastBefore.chat && panes > leastBefore.least;
  if (!full) leastBefore = { chat, least: panes };
  if (panelSheet) {
    sidebarGave = false;
    showSidebar();
    return;
  }
  // The panel's least: `PANEL_LEAST`, or the person's own narrower width.
  const want = sizes.right ?? START.right;
  const keep = Math.min(want, PANEL_LEAST);
  const holds = innerWidth - (sidebarGave ? 0 : side) - middleLeast(sidebarGave) >= keep || (side > 0 && innerWidth - leastGiven >= keep);
  if (grew && open && !holds) {
    panel.api.toggle();
    open = panel.api.isOpen();
  }
  // Yield the sidebar whenever panes cannot fit beside it, avoiding width-threshold oscillation between folding a split
  // and temporarily re-showing the sidebar.
  sidebarGave = open && side > 0 && innerWidth - side - least < keep;
  showSidebar();
  const room = innerWidth - (sidebarGave ? 0 : side);
  const middle = middleLeast(sidebarGave);
  let width = room - middle >= keep ? Math.min(want, room - middle) : Math.round(room * keep / (keep + middle));
  // With a split folded, the panel takes back up to its least where the panes shown leave it room, and no more: the
  // middle never has more room folded than unfolded, so that the split comes back at the width at which it folded.
  const shown = shell.tabs.least({ lead: sidebarGave || sidebarHidden || drawer });
  width = Math.max(width, Math.min(keep, room - shown));
  root.style.setProperty('--right-fit', `${width}px`);
}
new ResizeObserver(fit).observe(frame);

// Sidebar visibility (⌘B, persisted), separate from temporary yield (`fit`). Updates `poly.state.sidebarShown` and
// emits `sidebar-view` on change.
function showSidebar() {
  const hidden = drawer ? !drawerOpen : sidebarHidden || sidebarGave;
  scrim.hidden = !(drawer && drawerOpen);
  if (poly.state.sidebarShown === !hidden) return;
  frame.classList.toggle('sidebar-hidden', hidden);
  sidebarDivider.hidden = hidden || drawer;
  if (hidden && sidebar.contains(document.activeElement)) poly.composer?.focus?.();
  renderHeader();
  poly.state.sidebarShown = !hidden;
  shell.emit('sidebar-view', !hidden);
}
function setSidebar(hidden) {
  if (drawer) { setDrawer(!hidden); return; }
  sidebarHidden = hidden;
  poly.store.set('sidebar-hidden', hidden);
  if (!hidden && sidebarGave) shell.panelParts.right.api.toggle();
  fit();
}

// ---- Top bar ---------------------------------------------------------------------------------------------------------
// The chat title and tab strip share a single bar: each pane shows its tabs, `+`, front-tab tools, Split, and pane ⋯.
// Window-level controls live in fixed slots outside pane tab bars (`placeBar` reserves space): sidebar toggle, New chat,
// and Back/Forward at top left when the sidebar is hidden; Run, Actions ⌄, and terminal toggle (⌘J) at the grid's top
// right; and the right-panel toggle at the window's top-right corner. Folder "Open in" lives in chat/project menus
// (`openInItem`). When no panes are open (empty window), `#header` serves as the bar container.
const titled = [];
const titleOf = (label, key) => (key ? `${label} (${key})` : label);
const iconButton = (name, label, command, run) => {
  const button = el('button', { type: 'button', class: 'icon-btn', 'aria-label': label, onclick: run }, icon(name));
  titled.push({ node: button, label, command });
  return button;
};
// Shared "Open in" submenu for a chat's folder (worktree or project folder) or a project: Finder plus detected editors
// (`GET /api/editors`), checking the configured "Open files in" app without mutating preferences. Disabled when the
// folder is missing; on remote hosts only Zed and VS Code are enabled. Exported on `shell.openInItem` for menus.
let editorsAsked = null;
const readEditors = () => (editorsAsked ||= poly.get('/api/editors').then(list => ({ list: Array.isArray(list) ? list : [] }),
  error => { editorsAsked = null; return { list: [], error: error?.message || String(error) }; }));
async function openInItem({ chatId = null, projectId = null } = {}) {
  const project = projectId ? shell.projectById(projectId)
    : (chatId === poly.state.chatId ? poly.state.project : null) || (poly.state.projects || []).find(item => (item.chats || []).some(chat => chat.id === chatId)) || null;
  if (!project || project.standalone) return null;
  let place = null;
  if (chatId && chatId === poly.state.chatId) { try { place = poly.worktree.place(); } catch { place = null; } }
  const why = place?.kind === 'missing' ? place.words : project.available === false && !notConnected(project) ? 'This project folder was deleted or moved' : null;
  if (why) return { label: 'Open in', disabled: true, title: why };
  const remote = project.connection ? (poly.state.connections || []).find(item => item.id === project.connection)?.name || project.connection : null;
  const chosen = String(poly.store.get('open-files-in', '') || '');
  const where = chatId ? `/api/open?chatId=${encodeURIComponent(chatId)}` : `/api/open?projectId=${encodeURIComponent(project.id)}`;
  const choice = (label, app) => {
    const away = remote && !/^(zed|visual studio code)/i.test(app || '') ? `${app ? label : 'Finder'} can't open files on ${remote}` : null;
    if (away) return { label, disabled: true, title: away };
    return { label, checked: Boolean(app) && (app === chosen || label === chosen), run: () => poly.post(where, { target: 'editor', path: '', ...(app ? { app } : {}) }).catch(shell.fail) };
  };
  const { list: found, error } = await readEditors();
  const others = error ? [{ label: `The editors could not be listed: ${error}`, disabled: true }] : found.map(editor => choice(editor.name, editor.app));
  return { label: 'Open in', items: [choice('Finder', ''), ...(others.length ? ['-'] : []), ...others] };
}
shell.openInItem = openInItem;
const headers = [];
function makeHeader(node) {
  const shown = () => poly.state;
  // While the sidebar is hidden: its toggle, New chat, and Back and Forward, as Orca keeps its titlebar's left controls
  // whether its sidebar shows or not (`app-shell/chrome/TitlebarLeftControls.tsx`); with the sidebar shown, its own top
  // row holds them (`sidebar.js` `mount`).
  const back = iconButton('arrow-left', 'Go back', 'nav.back', () => poly.commands.run('nav.back'));
  const forward = iconButton('arrow-right', 'Go forward', 'nav.forward', () => poly.commands.run('nav.forward'));
  back.classList.add('nav-history');
  forward.classList.add('nav-history');
  back.disabled = true;
  forward.disabled = true;
  poly.on('nav', where => { back.disabled = !where?.back; forward.disabled = !where?.forward; });
  const lead = el('div', { class: 'header-lead bar-lead', 'data-drag': '' },
    iconButton('sidebar', 'Toggle sidebar', 'view.sidebar', () => poly.commands.run('view.sidebar')),
    iconButton('compose', 'New chat', 'chat.new', () => poly.commands.run('chat.new')), back, forward);
  // What runs in the chat on screen (its sub-agents and the commands left in the background, as the right panel's
  // Agents lists them): how many, and whether one waits for the person.
  const running = () => {
    const own = shown();
    const chat = own.chat && own.chat.id === own.chatId ? own.chat : null;
    const live = (chat?.background || []).filter(task => task.state === 'running' || task.state === 'waiting');
    return { count: live.length, waiting: live.some(task => task.state === 'waiting') };
  };
  // When the right panel is closed, badge its toggle with the running count and open Agents on click.
  const rightBadge = el('span', { class: 'header-badge', hidden: true, 'aria-hidden': 'true' });
  const rightToggle = iconButton('panel-right', 'Toggle right panel', 'view.right', () => {
    if (running().count && !shell.panelParts.right?.api.isOpen()) poly.commands.run('view.agents');
    else poly.commands.run('view.right');
  });
  rightToggle.append(rightBadge);
  // ⌘J terminal toggle beside the chat.
  const terminalToggle = iconButton('terminal', 'Toggle terminal', 'view.bottom', () => poly.commands.run('view.bottom'));
  terminalToggle.classList.add('bar-terminal');
  // Project Run button (first saved action) plus an Actions ⌄ menu when a project defines multiple actions.
  const actionButton = el('button', { type: 'button', class: 'icon-btn bar-action', hidden: true }, icon('run'));
  // Show each action's shell command in its tooltip rather than a second line.
  // Its click and its right-click alike.
  const actionsMenu = anchor => poly.ui.menu(anchor, (shown().project?.actions || []).map(action => ({ label: action.name, title: action.command, run: () => runAction(action) })));
  const actionList = el('button', { type: 'button', class: 'icon-btn bar-actions', hidden: true, title: 'Project actions', 'aria-label': 'Project actions', 'aria-haspopup': 'menu',
    onclick: event => actionsMenu(event.currentTarget), oncontextmenu: event => { event.preventDefault(); actionsMenu(event.currentTarget); } }, icon('chevron-down'));
  // Per-chat-tab button to resume the chat's CLI session in a Poly terminal (distinct from the terminal pane toggle >_).
  const cliButtons = new Set();
  const drawCli = ({ button, chatOf }) => {
    const id = chatOf();
    const own = shown();
    const summary = id ? shell.chatSummary(id) : null;
    const live = own.chat && own.chat.id === id ? own.chat : null;
    const chat = live ? { ...(summary || {}), ...live, empty: summary?.empty ?? !live.last } : summary;
    const agent = chat?.agent || (typeof chat?.last === 'object' ? chat?.last?.agent : null) || live?.turn?.agent || null;
    const resumable = Boolean(id && chat && !chat.empty && resumesInTerminal(chat, agent));
    button.hidden = !resumable;
    if (!resumable) return;
    const why = resumeRefusal(chat);
    const label = `Resume ${agentOn(chat, agent)?.name || agentName(agent)} session in terminal`;
    button.disabled = Boolean(why);
    button.setAttribute('aria-label', label);
    button.title = why || titleOf(label, poly.commands.keyLabel('chat.open-terminal'));
  };
  const traceButtons = new Set();
  const drawTrace = ({ button, chatOf }) => {
    const id = chatOf();
    const shown = Boolean(id);
    const active = shown && Boolean(poly.trace?.isOn?.(id));
    button.hidden = !shown;
    button.setAttribute('aria-pressed', String(active));
    button.title = titleOf(active ? 'Exit Trace View' : 'Trace View', poly.commands.keyLabel('chat.trace'));
  };
  shell.tabs.setChatTools((host, chatOf) => {
    const traceBtn = el('button', { type: 'button', class: 'icon-btn bar-trace', hidden: true, 'aria-label': 'Trace View', 'aria-pressed': 'false',
      onclick: () => { const id = chatOf(); if (id) poly.trace?.toggle?.(id); } }, icon('trace'));
    const button = el('button', { type: 'button', class: 'icon-btn bar-cli', hidden: true, 'aria-label': 'Resume session in terminal',
      onclick: () => { const id = chatOf(); if (id) openChatInTerminal(id).catch(shell.fail); } }, icon('external'));
    const traceItem = { button: traceBtn, chatOf };
    const item = { button, chatOf };
    traceButtons.add(traceItem);
    cliButtons.add(item);
    host.append(traceBtn, button);
    drawTrace(traceItem);
    drawCli(item);
    return () => { traceButtons.delete(traceItem); cliButtons.delete(item); traceBtn.remove(); button.remove(); };
  });
  poly.on('trace-mode', () => { for (const item of traceButtons) drawTrace(item); });
  // Fixed window-level control groups (`placeBar` reserves room so controls never jump when panes split, close, or drag):
  // left group at top left, action/terminal buttons at the grid's top right, and the right-panel toggle at top-right corner.
  const end = el('div', { class: 'bar-end', 'data-drag': '' }, actionButton, actionList, terminalToggle);
  const corner = el('div', { class: 'bar-corner', 'data-drag': '' }, rightToggle);
  // First in the page, before the panes and the panel, in the order they stand from left to right, so that Tab reaches
  // the window's controls before what the panes hold, as a Mac window's toolbar and VS Code's title bar come first. The
  // panel's toggle stands against the window's corner whatever is open (frame.css, fixed), the others against the grid.
  node.closest('.center').prepend(lead, end, corner);
  shell.tabs.setBar({ lead, end, corner });
  const chatTitle = () => { const own = shown(); return own.chatId ? own.chat?.title || shell.chatSummary(own.chatId)?.title || 'New chat' : 'New chat'; };
  // The window's groups' controls shown, hidden or given words only where that changes: the panes measure the groups at
  // every such write (`core.js` `watchBar`).
  const hide = (node, hidden) => { if (node.hidden !== hidden) node.hidden = hidden; };
  function render() {
    const own = shown();
    hide(lead, !frame.classList.contains('sidebar-hidden'));
    // With no project the right panel and the terminal have nothing to show: their controls wait for one, the right
    // one kept while its panel is open so that it can be closed.
    const panelOpen = Boolean(shell.panelParts.right?.api.isOpen());
    hide(rightToggle, !own.project && !panelOpen);
    rightToggle.setAttribute('aria-pressed', String(panelOpen));
    const work = running();
    const badged = Boolean(work.count) && !panelOpen;
    hide(rightBadge, !badged);
    const count = badged ? String(work.count) : '';
    if (rightBadge.textContent !== count) rightBadge.textContent = count;
    rightBadge.dataset.tone = work.waiting ? 'warn' : 'busy';
    const ariaWords = badged ? `Agents · ${work.count} running${work.waiting ? ', one waiting for you' : ''}` : 'Toggle right panel';
    const tipWords = ariaWords;
    rightToggle.setAttribute('aria-label', ariaWords);
    rightToggle.title = badged ? tipWords : titleOf(tipWords, poly.commands.keyLabel('view.right'));
    hide(terminalToggle, !own.project);
    terminalToggle.setAttribute('aria-pressed', String(poly.tabs.kindInView('terminal')));
    for (const item of traceButtons) drawTrace(item);
    for (const item of cliButtons) drawCli(item);
    const project = own.project;
    const title = chatTitle();
    document.title = project && own.chatId ? title : 'Poly';
    const first = project?.actions?.[0] || null;
    hide(actionButton, !first);
    hide(actionList, (project?.actions?.length || 0) < 2);
    if (first) {
      const words = `Run ${first.name}`;
      actionButton.setAttribute('aria-label', words);
      actionButton.title = `${titleOf(words, poly.commands.keyLabel('project.action'))}\n${first.command}`;
      actionButton.onclick = () => runAction(first);
    }
  }
  const header = { node, render };
  headers.push(header);
  return header;
}
// Holding Option switches a pane's Split button from Split right to Split down; its tooltip still says where its menu is
// (`core.js` `SPLIT_HINT`).
function holdAlt(held) {
  if (frame.classList.contains('alt-held') === held) return;
  frame.classList.toggle('alt-held', held);
  for (const button of document.querySelectorAll('.pane-split')) {
    const label = held ? 'Split down' : 'Split right';
    const key = poly.commands.keyLabel(held ? 'tab.split-down' : 'tab.split-right');
    button.setAttribute('aria-label', label);
    button.title = `${titleOf(label, key)} · Right-click for more`;
  }
}
window.addEventListener('keydown', event => { if (event.key === 'Alt') holdAlt(true); });
window.addEventListener('keyup', event => { if (event.key === 'Alt') holdAlt(false); });
window.addEventListener('blur', () => holdAlt(false));
function drawTitles() {
  for (const { node, label, command } of titled) node.title = titleOf(label, poly.commands.keyLabel(command));
}
function renderHeader() { for (const header of headers) header.render(); }
const header = document.getElementById('header');

makeHeader(header);
// ---- A chat beside the middle's own (core.js `chatTabs`) --------------------------------------------------------------
// Open to the side: ⌥-click on a chat row (sidebar, Agents, or History) or choose "Open to the side" from a chat menu
// to open that chat in an adjacent pane tab. Unlisted chats (such as archived chats in History) open normally.
document.addEventListener('click', event => {
  if (!event.altKey || event.button !== 0 || event.shiftKey || event.metaKey || event.ctrlKey) return;
  const row = event.target.closest?.('.chat-row[data-chat], .hist-row[data-key^="chat:"]');
  const chatId = row?.dataset.chat || row?.dataset.key?.slice(5);
  if (!chatId || !shell.chatTabs.openToSide(chatId)) return;
  event.preventDefault();
  event.stopPropagation();
}, true);
// A chat's tab beside the middle's own: its body holds its own conversation and composer, its own right panel shares the
// panel's place and shows while it has the focus, and its parts are mounted with its own `poly`. They find their places
// in its tab's body (`poly.column`; `conversation.js` `mount`), by the classes chat.css draws them by: no id, since the
// middle's own chat's keep `#conversation` and `#composer` and an id is one on a page.
function makeChatTab() {
  if (!parts) return null;
  const panel = shell.chatTabs.makePanel('right', right.host);
  panel.setAway(true);
  const scope = shell.chatTabs.create({ panel });
  const body = scope.record.body;
  body.classList.add('behind');
  body.append(el('section', { class: 'conversation', 'aria-label': 'Conversation' }), el('section', { class: 'composer-place', 'aria-label': 'Message' }));
  document.getElementById('panes').append(body);
  mountParts(scope.api);
  panel.settle();
  return scope;
}
shell.chatTabs.use(makeChatTab);
// Side chat menu entries for the active chat: lazily loads `final-conversation/side.js` to list available agents with
// their logos; before loading completes, opens a side chat using the active chat's agent (same as ⌥⌘S).
let sideParts = null;
const loadSideParts = () => (sideParts ||= Promise.all([import('./final-conversation/side.js'), import('./marks.js').catch(() => null)])
  .then(([side, marks]) => (sideParts = { side, marks }), () => (sideParts = null)));
// Target placement for new side chats: explicit pane/split targets (or lazy resolvers) always win; otherwise Option forces right and default respects Settings.
const sideWhere = where => {
  const resolved = typeof where === 'function' ? where() : where;
  return resolved?.pane ? resolved : frame.classList.contains('alt-held') ? { place: 'right' } : resolved || null;
};
const sideItem = (chatId, where = null) => {
  const command = chatId === poly.state.chatId ? poly.commands.list().find(item => item.id === 'openSideChat') : null;
  if (!command) return [];
  // Describe side chats in the menu item's hover tooltip rather than inline helper text.
  const aside = 'Ask aside; this chat is left as is';
  const item = { label: 'New side chat', key: poly.commands.keyLabel('openSideChat'), title: aside, disabled: !command.enabled, run: () => poly.commands.run('openSideChat', { where: sideWhere(where) }) };
  const sides = chatId === poly.state.chatId && poly.state.chat?.id === chatId && Array.isArray(poly.state.chat.sides) ? poly.state.chat.sides : [];
  const existingItem = sides.length ? [{
    label: 'Side chats',
    detail: String(sides.length),
    items: sides.map(side => ({
      label: side.title || 'Side chat',
      mark: side.agent && sideParts?.marks?.agentMark ? sideParts.marks.agentMark(side.agent) : undefined,
      detail: side.status === 'running' ? 'Working' : poly.tabs?.has?.(`side:${chatId}:${side.id}`) ? 'Open' : 'Reopen',
      run: () => poly.background?.open?.({ ...side, kind: 'side' }),
    })),
  }] : [];
  if (!sideParts?.side) { loadSideParts(); return [item, ...existingItem]; }
  let agents = [];
  try { agents = sideParts.side.sideAgents?.(chatId) || []; } catch { agents = []; }
  if (agents.length < 2 || !sideParts.side.openSideConversation) return [item, ...existingItem];
  // Keep the ⌥⌘S shortcut label on the submenu trigger (pressing ⌥⌘S opens a side chat with the current chat's agent).
  return [{ label: 'New side chat', key: poly.commands.keyLabel('openSideChat'), title: aside, disabled: !command.enabled, items: agents.map(agent => ({
    label: agent.name, mark: sideParts.marks?.agentMark?.(agent.id, agent.name) || undefined,
    run: () => Promise.resolve(sideParts.side.openSideConversation(chatId, agent.id, sideWhere(where))).catch(error => poly.ui.toast(error.message)),
  })) }, ...existingItem];
};
shell.sideItem = sideItem;

// ---- Chat content width (Standard / Wide / Full) and message jump rail visibility ------------------------------------
const CHAT_WIDTHS = [['standard', 'Standard'], ['wide', 'Wide'], ['full', 'Full']];
const validChatWidth = value => (value === 'wide' || value === 'full' ? value : 'standard');
const readChatWidths = () => {
  const saved = poly.store.get('chat-widths', {});
  return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
};
const globalChatWidth = () => validChatWidth(poly.store.get('chat-width', 'standard'));
function applyChatWidths() {
  root.dataset.chatWidth = globalChatWidth();
  const map = readChatWidths();
  const mainBody = document.querySelector('#conversation')?.closest('.tab-body.tab-chat');
  if (mainBody) {
    const own = poly.state.chatId && map[poly.state.chatId] ? validChatWidth(map[poly.state.chatId]) : null;
    if (own) mainBody.dataset.chatWidth = own;
    else delete mainBody.dataset.chatWidth;
  }
  for (const body of document.querySelectorAll('.tab-body.tab-chat')) {
    if (body === mainBody) continue;
    const id = body.dataset.chatId || null;
    const own = id && map[id] ? validChatWidth(map[id]) : null;
    if (own) body.dataset.chatWidth = own;
    else delete body.dataset.chatWidth;
  }
}
function applyJumpRail() {
  root.dataset.jumpRail = poly.store.get('show-message-rail', true) !== false ? 'on' : 'off';
}
function setGlobalChatWidth(value) {
  const next = validChatWidth(value);
  poly.store.set('chat-width', next);
  if (poly.state.chatId) {
    const map = { ...readChatWidths() };
    if (delete map[poly.state.chatId]) poly.store.set('chat-widths', map);
  }
  applyChatWidths();
  shell.emit('prefs', { key: 'chat-width' });
}
function setPerChatWidth(chatId, value, body = null) {
  const map = { ...readChatWidths() };
  if (!value) delete map[chatId];
  else {
    map[chatId] = validChatWidth(value);
    const keys = Object.keys(map);
    if (keys.length > 100) delete map[keys[0]];
  }
  poly.store.set('chat-widths', map);
  if (body) {
    body.dataset.chatId = chatId;
    if (value) body.dataset.chatWidth = validChatWidth(value);
    else delete body.dataset.chatWidth;
  }
  applyChatWidths();
  shell.emit('prefs', { key: 'chat-widths' });
}
shell.chatWidthItem = (chatId, body = null) => {
  const def = globalChatWidth();
  const map = readChatWidths();
  const own = chatId && map[chatId] ? validChatWidth(map[chatId]) : null;
  const active = own || def;
  const labelOf = key => CHAT_WIDTHS.find(([id]) => id === key)?.[1] || 'Standard';
  if (body && chatId) body.dataset.chatId = chatId;
  return {
    label: 'Content width',
    detail: labelOf(active),
    items: [
      ...CHAT_WIDTHS.map(([key, label]) => ({
        label: key === 'standard' ? 'Standard (768px)' : key === 'wide' ? 'Wide (1040px)' : 'Full width',
        checked: active === key,
        run: () => (chatId ? setPerChatWidth(chatId, key === def ? null : key, body) : setGlobalChatWidth(key)),
      })),
      '-',
      ...(own ? [{ label: `Reset to default (${labelOf(def)})`, run: () => setPerChatWidth(chatId, null, body) }] : []),
      { label: `Use ${labelOf(active)} for all chats`, disabled: !own && active === def, run: () => { if (chatId) setPerChatWidth(chatId, null, body); setGlobalChatWidth(active); } },
    ],
  };
};
poly.on('route', () => { if (poly.state.chatId && !sideParts) loadSideParts(); });
shell.columns.items = chatId => (shell.chatTabs.onScreen(chatId) || !shell.chatSummary(chatId) ? []
  : [{ label: 'Open to the side', run: () => shell.chatTabs.openToSide(chatId) }]);

// ---- Empty window ----------------------------------------------------------------------------------------------------
// Welcome screen shown when no projects exist: Open Folder… (⌘O), New Project…, Import projects…, and drag-and-drop
// folder target.
const welcome = document.getElementById('welcome');
const openFolder = el('button', { type: 'button', class: 'btn btn-primary', onclick: () => poly.commands.run('project.add') }, icon('folder'), 'Open Folder…');
titled.push({ node: openFolder, label: 'Open Folder…', command: 'project.add' });
welcome.append(el('h1', { class: 'welcome-title' }, 'Add a project to start'),
  el('div', { class: 'welcome-actions' }, openFolder,
    el('button', { type: 'button', class: 'btn', onclick: () => poly.commands.run('project.new-folder') }, icon('plus'), 'New Project…'),
    el('button', { type: 'button', class: 'btn', onclick: () => importProjects() }, icon('import'), 'Import projects…')));
let listed = false;
// Show the empty screen only when no projects exist and no non-chat tab (e.g. a resumed History session) is open.
function renderEmpty() {
  const empty = listed && poly.state.projects.length === 0 && !poly.tabs.list().some(tab => tab.kind !== 'chat');
  const was = frame.classList.contains('empty');
  frame.classList.toggle('empty', empty);
  welcome.hidden = !empty;
  // While the window is empty `#header` is the row under the window's controls (core.js `placeBar`, `bar-home`).
  if (was !== empty) shell.tabs.render();
}
for (const type of ['dragenter', 'dragover']) welcome.addEventListener(type, event => {
  if (event.dataTransfer?.types?.includes('Files')) event.preventDefault();
});
welcome.addEventListener('drop', async event => {
  if (!event.dataTransfer?.types?.includes('Files')) return;
  event.preventDefault();
  const paths = await poly.app.droppedPaths().catch(error => { shell.fail(error); return []; });
  if (paths.length) await addFolders(paths);
});

// ---- Live CUA Viewer tab (public/final-machines/cua-viewer.{js,css}) -------------------------------------------------
let cuaModule = null;
let cuaStyle = null;
function loadCuaViewer() {
  cuaStyle ||= new Promise((resolve, reject) => {
    const existing = document.getElementById('poly-cua-style');
    if (existing) { resolve(); return; }
    const link = el('link', {
      id: 'poly-cua-style', rel: 'stylesheet', href: './final-machines/cua-viewer.css',
      onload: resolve,
      onerror: () => { link.remove(); cuaStyle = null; reject(new Error('Live CUA Viewer styles could not be loaded.')); },
    });
    document.head.append(link);
  });
  cuaModule ||= import('./final-machines/cua-viewer.js').catch(error => { cuaModule = null; throw error; });
  return Promise.all([cuaModule, cuaStyle]).then(([mod]) => mod);
}
// One viewer of the one helper, shown as Codex shows a chat's computer use (its preview `shown` for the chat whose step
// uses it, held for that chat while the person is on another, never taking the focus): by itself only for a chat Poly
// started (`status.chat`), beside that chat, behind whatever a pane it joins shows, and not again in a session in which
// the person closed it. The status bar's CUA, a computer-use step's Live view and ⌘K open it at the person's act.
const CUA_TAB_ID = 'cua:live';
// The latest live status: `chat` the chat whose agent acts (the engine's, from the process that acted, `cua-stream.ts`).
let cuaStatus = null;
// The session of computer use followed (its `startedAt`), and the session in which the person closed the viewer.
let cuaSession = null;
let cuaClosed = null;
const cuaTitle = () => (cuaStatus?.active && cuaStatus.target ? `Live CUA · ${cuaStatus.target}` : 'Live CUA');
const cuaHome = chat => (chat ? shell.chatSummary(chat)?.sideParent || chat : null);
const cuaInView = () => poly.tabs.list().some(tab => tab.id === CUA_TAB_ID);
// Opens the viewer beside `chat` (by default the chat whose agent acts now; a side chat's by its main chat), in that chat's
// panes. At the person's act (`itself` false): in front of its pane, that chat opened first where it is not on screen, as
// its row opens it, and beside the chat on screen where no chat is known (an agent Poly did not start) and for Reopen Closed
// Tab. By itself: only where that chat is on screen, behind the tab in front of a pane it joins. Open in other panes, the
// one viewer moves here, but by itself never one the person pinned there. It never takes the focus.
async function openCuaViewer({ chat, itself = false } = {}) {
  if (!cuaStatus) {
    const read = await poly.get('/api/cua/status').catch(() => null);
    cuaStatus ??= read;
  }
  if (chat === undefined) chat = cuaStatus?.active ? cuaStatus.chat || null : null;
  const mod = await loadCuaViewer();
  const cuaApi = { get: poly.get, post: poly.post, on: poly.on, toast: poly.ui.toast };
  const home = cuaHome(chat);
  let tabs = home ? shell.chatTabs.tabsOf(home) : null;
  if (itself && !tabs) return null;
  if (home && !tabs && shell.chatSummary(home)) {
    await poly.openChat(home);
    tabs = shell.chatTabs.tabsOf(home);
  }
  tabs ||= poly.tabs;
  if (!itself) cuaClosed = null;
  if (poly.tabs.has(CUA_TAB_ID) && !cuaInView()) {
    if (itself && poly.tabs.isPinned(CUA_TAB_ID)) return null;
    await poly.tabs.close(CUA_TAB_ID, { forget: true });
  }
  const id = tabs.open({
    id: CUA_TAB_ID,
    kind: 'cua',
    title: cuaTitle(),
    tooltip: 'Live Computer & Browser Use',
    place: 'right',
    front: !itself,
    ...(itself ? { room: false } : {}),
    mount: host => mod.mountCuaViewer(host, cuaApi),
    // The person's close: no opening by itself again until this session of computer use ends.
    closing: () => { if (cuaStatus?.active) cuaClosed = cuaSession; },
    reopen: () => openCuaViewer({ chat: null }),
  });
  drawCuaTab();
  return id;
}
function drawCuaTab() {
  if (!poly.tabs.has(CUA_TAB_ID)) return;
  const online = cuaStatus?.available !== false;
  const active = Boolean(cuaStatus?.active);
  const paused = Boolean(cuaStatus?.paused);
  const killed = Boolean(cuaStatus?.killed);
  poly.tabs.update(CUA_TAB_ID, {
    title: cuaTitle(),
    tooltip: cuaStatus?.pauseReason || cuaStatus?.lastAction || 'Live Computer & Browser Use',
    busy: online && active && !paused && !killed,
    warning: online && (paused || killed),
  });
}
// Where a chat Poly started acts, the viewer comes beside that chat by itself: at a status while that chat is on screen,
// else when the person opens it while it still acts (`route`), in a session in which they have not closed the viewer.
function cuaArrives() {
  const home = cuaHome(cuaStatus?.active ? cuaStatus.chat : null);
  if (!home || !cuaSession || cuaClosed === cuaSession || cuaInView() || !shell.chatTabs.tabsOf(home)) return;
  openCuaViewer({ chat: cuaStatus.chat, itself: true }).catch(shell.fail);
}
// A status: the viewer, where it is open, says it; then it may come by itself.
function followCua(status) {
  cuaStatus = status;
  drawCuaTab();
  cuaSession = status.active ? status.startedAt || 'active' : null;
  cuaArrives();
}
poly.on('route', cuaArrives);

// ---- Views and tabs --------------------------------------------------------------------------------------------------
function registerCommands() {
  const { commands } = poly;
  commands.register('cua.viewer', { title: 'Open Live CUA Viewer', run: options => openCuaViewer(options || {}).catch(shell.fail) });
  commands.register('view.sidebar', { title: 'Toggle Sidebar', key: '⌘B', run: () => { setSidebar(!frame.classList.contains('sidebar-hidden')); return true; } });
  commands.register('view.full', { title: 'Full View', key: '⇧⌘F', run: () => { shell.tabs.setView(shell.tabs.view() === 'full' ? 'split' : 'full'); return true; } });
  commands.register('view.layout', { title: 'Cycle Workspace Layout', key: '⇧⌘B', run: () => {
    shell.tabs.setView({ full: 'split', split: 'chat', chat: 'full' }[shell.tabs.view()]); return true;
  } });
  commands.register('chat.width-standard', { title: 'Chat Width: Standard', run: () => { setGlobalChatWidth('standard'); return true; } });
  commands.register('chat.width-wide', { title: 'Chat Width: Wide', run: () => { setGlobalChatWidth('wide'); return true; } });
  commands.register('chat.width-full', { title: 'Chat Width: Full', run: () => { setGlobalChatWidth('full'); return true; } });
  commands.register('chat.width-cycle', { title: 'Cycle Chat Width', run: () => {
    const order = ['standard', 'wide', 'full'];
    const current = (poly.state.chatId && readChatWidths()[poly.state.chatId]) || globalChatWidth();
    setGlobalChatWidth(order[(order.indexOf(validChatWidth(current)) + 1) % order.length]);
    return true;
  } });
  const setChatStyle = style => {
    poly.store.set('chat-style', style);
    document.dispatchEvent(new CustomEvent('poly-theme', { detail: {} }));
    shell.emit('prefs', { key: 'chat-style', value: style });
    return true;
  };
  commands.register('chat.style-bubbles', { title: 'Chat Style: Bubbles', run: () => setChatStyle('bubbles') });
  commands.register('chat.style-plain', { title: 'Chat Style: Plain', run: () => setChatStyle('plain') });
  commands.register('chat.style-terminal', { title: 'Chat Style: Terminal', run: () => setChatStyle('terminal') });
  commands.register('appearance.reloadSnippets', { title: 'Reload CSS Snippets', run: () => {
    document.dispatchEvent(new CustomEvent('poly-snippets', { detail: { reload: true } }));
    shell.emit('prefs', { key: 'css-snippets' });
    poly.ui.toast('CSS snippets reloaded');
    return true;
  } });
  commands.register('appearance.disableSnippets', { title: 'Disable CSS Snippets', run: () => {
    poly.store.set('css-snippets', []);
    document.dispatchEvent(new CustomEvent('poly-snippets'));
    shell.emit('prefs', { key: 'css-snippets', value: [] });
    poly.ui.toast('CSS snippets disabled');
    return true;
  } });
  commands.register('view.right', { title: 'Toggle Right Panel', run: () => { shell.panelParts.right.api.toggle(); return true; } });
  commands.register('view.chat-tabs', { title: 'Switch Between Chat and Tabs', key: '⌥⌘B', run: () => shell.tabs.toggleContent() });
  // ⌘J toggles the terminal beside the chat without stealing focus (command id kept as `view.bottom` for the menu bar).
  commands.register('view.bottom', { title: 'Toggle Terminal', key: '⌘J', run: () => {
    if (shell.tabs.view() !== 'split') shell.tabs.setView('split');
    return commands.run('terminal.toggle', { focus: false }) !== false;
  } });
  // ⌘W closes the active tab in the focused (or last-focused) pane; returns false if none is closable so macOS closes the window.
  commands.register('tab.close', { title: 'Close', key: '⌘W', run: () => shell.tabs.closeFront() });
  commands.register('tab.prev', { title: 'Previous Tab', key: '⇧⌘[, ⌃⇧Tab', run: () => shell.tabs.step(-1) });
  commands.register('tab.next', { title: 'Next Tab', key: '⇧⌘], ⌃Tab', run: () => shell.tabs.step(1) });
  // Tab shortcuts: ⌘T new tab, ⇧⌘T reopen closed tab, ⌥⌘W close other tabs (each returns false when it is a no-op).
  commands.register('tab.new', { title: 'New Tab', key: '⌘T', run: () => shell.tabs.newTab() });
  commands.register('tab.reopen', { title: 'Reopen Closed Tab', key: '⇧⌘T', run: () => shell.tabs.reopen() });
  commands.register('tab.close-others', { title: 'Close Other Tabs', key: '⌥⌘W', run: () => shell.tabs.closeOthers() });
  // Split and tab-movement shortcuts (using ⌃⇧⌘←/→ for moving tabs so text fields keep ⇧⌘←/→ for selection).
  commands.register('tab.split-right', { title: 'Split Right', key: '⌘\\', run: () => shell.tabs.splitFront('right') });
  commands.register('tab.split-down', { title: 'Split Down', key: '⌥⌘\\', run: () => shell.tabs.splitFront('down') });
  commands.register('tab.move-prev-pane', { title: 'Move Tab to Previous Pane', key: '⌃⌘←', run: () => shell.tabs.moveAcross(-1) });
  commands.register('tab.move-next-pane', { title: 'Move Tab to Next Pane', key: '⌃⌘→', run: () => shell.tabs.moveAcross(1) });
  commands.register('tab.move-left', { title: 'Move Tab Left', key: '⌃⇧⌘←', run: () => shell.tabs.moveWithin(-1) });
  commands.register('tab.move-right', { title: 'Move Tab Right', key: '⌃⇧⌘→', run: () => shell.tabs.moveWithin(1) });
  commands.register('tab.chat', { title: 'Show Chat', run: () => { shell.tabs.reopenChat(); poly.composer?.focus?.(); return true; } });
  // App-level undo/redo (⌘Z, ⇧⌘Z via `poly.undo`); returns false when empty so the key falls through to Edit menu.
  commands.register('app.undo', { title: 'Undo Last Action', key: '⌘Z', run: () => poly.undo.undo() });
  commands.register('app.redo', { title: 'Redo Last Action', key: '⇧⌘Z', run: () => poly.undo.redo() });
  // Back/forward chat navigation history (⌘[, ⌘] via `poly.nav`; mouse back/forward buttons live in keys.js).
  commands.register('nav.back', { title: 'Back', key: '⌘[', run: () => poly.nav.back() });
  commands.register('nav.forward', { title: 'Forward', key: '⌘]', run: () => poly.nav.forward() });
}

// ---- Start ----------------------------------------------------------------------------------------------------------
setSidebar(Boolean(poly.store.get('sidebar-hidden', false)));
applyChatWidths();
applyJumpRail();
registerCommands();
// Esc closes the narrow window's drawer (`setDrawer`) or right-panel overlay sheet, where no menu or dialog holds it.
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open], [popover]:popover-open:not(#toasts)')) return;
  if (drawer && drawerOpen) {
    event.preventDefault();
    setDrawer(false);
    return;
  }
  if (panelSheet && shell.panelParts.right.api.isOpen()) {
    event.preventDefault();
    shell.panelParts.right.api.toggle();
  }
});
// Before the chat's Esc handler: menus/dialogs keep Esc, otherwise leave full view without stopping a turn.
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey
    || document.querySelector('dialog[open], [popover]:popover-open:not(#toasts)') || shell.tabs.view() !== 'full') return;
  event.preventDefault();
  shell.tabs.setView('split');
});
mountKeys();
mountSidebar();
mountStatusBar(frame);
// Sidebar-pinned content tabs rendered under the top sidebar rows, each with its tab icon, title, and hover Unpin button.
const pinnedContent = el('section', { class: 'side-head frame-pinned-content', 'aria-label': 'Pinned tabs' });
(sidebar.querySelector('.side-head') || sidebar.lastChild).after(pinnedContent);
const PIN_MARKS = { terminal: 'terminal', file: 'file', diff: 'review', output: 'code', agent: 'agent', cua: 'monitor' };
function drawPinnedContent() {
  const pins = poly.tabs.pinned();
  pinnedContent.hidden = !pins.length;
  pinnedContent.replaceChildren(...pins.map(pin => {
    const open = () => poly.tabs.openPinned(pin).catch(shell.fail);
    return el('div', { class: 'side-row', role: 'button', tabIndex: 0, title: pin.title, onclick: open, onkeydown: event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(); } } },
      icon(PIN_MARKS[pin.kind] || 'file'), el('span', { class: 'side-label' }, pin.title),
      el('span', { class: 'row-tools' }, el('button', { type: 'button', class: 'icon-btn', title: 'Unpin tab', 'aria-label': `Unpin ${pin.title}`, onclick: event => { event.stopPropagation(); poly.tabs.unpin(pin); } }, icon('close'))));
  }));
}
poly.on('content-pins', drawPinnedContent);
drawPinnedContent();
mountProjects();
mountPalette();
mountSettings();
mountNotify();
mountMobileShell();
poly.on('route', () => { shell.panelParts.right.route(); applyChatWidths(); renderHeader(); if (drawer) setDrawer(false); });
poly.on('chat', renderHeader);
poly.on('summary', summary => { if (summary.id === poly.state.chatId) renderHeader(); });
poly.on('index', () => { listed = true; renderEmpty(); renderHeader(); });
poly.on('layout', () => { renderHeader(); fit(); });
poly.on('prefs', event => {
  if (event?.key === 'chat-width' || event?.key === 'chat-widths') applyChatWidths();
  else if (event?.key === 'show-message-rail') applyJumpRail();
  renderHeader();
});
window.addEventListener('storage', event => {
  if (event.key === 'poly:chat-width' || event.key === 'poly:chat-widths') applyChatWidths();
  else if (event.key === 'poly:show-message-rail') applyJumpRail();
});
poly.on('connection', () => renderHeader());
// A chat tab's resume button waits for its machine's agents (`AgentInfo.resume`).
poly.on('agents', () => renderHeader());
poly.on('tabs', () => { renderEmpty(); renderHeader(); fit(); });
poly.on('cua', event => {
  const status = event?.status || event;
  if (status && typeof status === 'object') followCua(status);
});
// A session already running as the page loads is followed as one that starts now.
shell.ready.then(() => (poly.state.remoteSession?.remote === true ? null : poly.get('/api/cua/status')))
  .then(status => { if (status && typeof status === 'object' && !cuaStatus) followCua(status); }, () => {});
poly.on('keys', () => { drawTitles(); renderHeader(); });
drawTitles();
renderHeader();

// The workbench, then the chat; a part that fails to load says so, and the rest of the window works without it.
// Each chat's are mounted with its own `poly`, the middle's own chat's here, whose shared names the page then takes.
let parts = null;
function mountParts(api) {
  parts.forEach(([name, result]) => {
    try {
      if (result.status === 'rejected') throw result.reason;
      result.value.mount(api);
    } catch (error) {
      console.error(`Mounting ${name} failed:`, error);
      poly.ui.toast(`${name.replace(/^./, c => c.toUpperCase())} could not load: ${error?.message || error}`, { error: true });
    }
  });
}
Promise.allSettled([import('./workbench.js'), import('./conversation.js')]).then(loaded => {
  parts = [['the workbench', loaded[0]], ['the chat', loaded[1]]];
  mountParts(home.api);
  shell.chatTabs.adopt(home);
  right.settle();
  // All commands are registered now: refresh button tooltips and sync native macOS menu bar shortcuts.
  drawTitles();
  renderHeader();
  sendMenuKeys();
  start();
});
