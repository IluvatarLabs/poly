// Background work reported by the chat's CLI (`ChatState.background`): sub-agents, background commands, and side chats.
// Listed and stoppable from the right panel's Agents tab (`final-frame/agents.js`), and opened in center tabs via
// `poly.background.open`.
// Sub-agents open as interactive agent-session tabs (`kind: 'agent'`, mounted by `final-conversation/side.js`
// `mountSubagent`), background commands open as output tabs (`kind: 'output'`, `final-frame/item.js`), and side chats
// open in their own tab (`kind: 'side'`, `final-conversation/side.js`). Visible running tabs refresh on open, on every
// `chat` event for their chat, and every 2 seconds while running, active, and visible.

import { subagentName } from './final-frame/agents.js';

// Styles for agent-session tabs and sub-agent status rows load eagerly with the chat, since sub-agent lines appear in
// the conversation before any tab is opened (`final-conversation/session.css`).
if (!document.getElementById('agent-session-style')) {
  document.head.append(Object.assign(document.createElement('link'), { id: 'agent-session-style', rel: 'stylesheet', href: './final-conversation/session.css' }));
}

// Polling interval while a running background item's tab is visible.
const FOLLOW = 2000;
// Compact status label shown beside an item's name in its tab header.
const STATE_WORD = { running: 'Working', waiting: 'Waiting for you', done: 'Done', failed: 'Failed', stopped: 'Stopped' };
export function createBackground(view) {
  const { poly, make, button, enc } = view;
  const tabs = new Map();       // the items' tabs that have mounted, by tab id
  const opened = new Map();     // every item's tab open, by tab id, with its chat and task
  const suspended = new Map();  // item tabs parked when switching away from a chat, reopened on switch back

  const active = () => (view.chat()?.background || []).filter(task => task.state === 'running' || task.state === 'waiting');
  const tasksPath = (chatId, rest) => `${view.chatPath(chatId, 'tasks')}/${rest}`;
  // Label a sub-agent by its canonical `subagentName` (matching its sidebar row and tab header), or a command by its
  // leading text.
  const nameOf = task => (task.kind === 'agent' ? subagentName(task) : task.kind === 'command' ? String(task.title || '').trim().split(/\s+/).slice(0, 3).join(' ') : task.title) || 'Background task';
  // Track items stopped by the user so an item that disappears from the active list still shows "stopped".
  const stopped = new Set();
  async function stopTask(task) {
    stopped.add(task.id);
    try { await poly.post(tasksPath(poly.state.chatId, `${enc(task.id)}/stop`), {}); }
    catch (error) { stopped.delete(task.id); view.fail(error); }
  }
  async function stopAll(options, tasks) {
    for (const task of tasks) stopped.add(task.id);
    try { await poly.post(tasksPath(poly.state.chatId, 'stop-all'), options); }
    catch (error) { for (const task of tasks) stopped.delete(task.id); view.fail(error); }
  }
  // Represent a finished sub-agent (`EndedSubagent`) in the same item shape as a running one.
  const asTask = task => (task?.kind ? task : { ...task, kind: 'agent', title: task?.title ?? task?.name ?? '', stoppable: false, output: false });
  // Open an item's tab from the right panel's Agents list or the sidebar; side chats (`kind: 'side'`) open in their own tab.
  Object.assign(poly.background, { open: task => (task?.kind === 'side' ? openSide(task) : openItem(asTask(task))) });
  function openSide(task) {
    import('./final-conversation/side.js').then(module => module.openSideIn(view, { id: task.id, agent: task.agent, title: task.title })).catch(view.fail);
  }

  // ---- Background item tab in the center pane ------------------------------------------------------------------------
  function openItem(task, { front = true } = {}) {
    const chatId = poly.state.chatId;
    const id = `item:${task.id}`;
    if (poly.tabs.has(id)) { if (front) poly.tabs.front(id); tabs.get(id)?.read(); return; }
    opened.set(id, { chatId, task });
    // Reopen Closed Tab (⇧⌘T) handler: reopens the item if its chat is active and it still exists in `background` or
    // ended `subagents` (whose transcript remains readable).
    const reopen = () => {
      const chat = poly.state.chatId === chatId ? view.chat() : null;
      const listed = (chat?.background || []).find(item => item.id === task.id)
        || (task.kind === 'agent' && (chat?.subagents || []).some(item => item.id === task.id) ? task : null);
      if (!listed) return undefined;
      openItem(listed);
      return id;
    };
    // Sub-agents open as `kind: 'agent'` tabs tagged with their CLI; commands open as `kind: 'output'`.
    poly.tabs.open({
      id, kind: task.kind === 'agent' ? 'agent' : 'output', ...(task.kind === 'agent' ? { agentKind: 'subagent', agent: task.agent || view.chat()?.turn?.agent || view.chat()?.last?.agent || null } : {}), title: nameOf(task), front, reopen,
      // Lazy-load the tab body on first reveal: interactive session for sub-agents (`final-conversation/side.js`
      // `mountSubagent`), or output viewer for commands (`final-frame/item.js`).
      mount: host => {
        const context = { view, poly, make, button, enc, task, id, chatId, nameOf, stopped, stopTask, stopAll, active, tasksPath, tabs, opened, follow, STATE_WORD };
        return task.kind === 'agent'
          ? import('./final-conversation/side.js').then(module => module.mountSubagent(context, host))
          : import('./final-frame/item.js').then(module => module.mountItem(context, host));
      },
      closing: () => { opened.delete(id); return true; },
    });
  }
  // One timer, for the items' tabs on screen: each is read again 2 seconds after the last read while it runs, its chat is
  // on screen and the window is visible, and the timer is not left running when none of them holds.
  let timer = 0;
  const due = () => [...tabs].filter(([id, tab]) => tab.chatId === poly.state.chatId && poly.tabs.isShown(id) && tab.live()).map(([, tab]) => tab);
  function follow() {
    clearTimeout(timer);
    timer = document.visibilityState === 'visible' && due().length ? setTimeout(() => { for (const tab of due()) tab.read(); }, FOLLOW) : 0;
  }
  poly.on('layout', follow);
  document.addEventListener('visibilitychange', follow);

  // On each `chat` event of its chat an open item's head says its state, and an item on screen is read again.
  // Prune `stopped` entries that have left `active()` so resuming a previously stopped sub-agent does not stay stuck on "Stopping…".
  function update() {
    const liveIds = new Set(active().map(task => task.id));
    for (const [id, tab] of tabs) {
      if (tab.chatId !== poly.state.chatId) continue;
      if (poly.tabs.isShown(id)) tab.read(); else tab.drawHead();
    }
    for (const id of [...stopped]) if (!liveIds.has(id)) stopped.delete(id);
  }
  // Park a chat's open item tabs (sub-agents, command outputs) without forgetting their layout place when switching away,
  // and reopen them in the background (so `leaf.front` restores the active tab) when switching back to that chat.
  function route() {
    const activeId = poly.state.chatId;
    for (const [id, entry] of [...opened]) {
      if (entry.chatId === activeId) continue;
      opened.delete(id);
      const list = suspended.get(entry.chatId) || [];
      if (!list.some(item => item.id === entry.task.id)) list.push(entry.task);
      suspended.set(entry.chatId, list);
      poly.tabs.close(id);
    }
    if (activeId && suspended.has(activeId)) {
      const restore = suspended.get(activeId);
      suspended.delete(activeId);
      for (const task of restore) openItem(task, { front: false });
    }
  }
  return { update, route, open: openItem };
}
