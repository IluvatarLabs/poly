// The bottom status bar (modeled on Orca's `StatusBarSurface.tsx` + `StatusBarVisibilityMenu.tsx` and VS Code):
// one crisp 26 px row at the window's foot, on by default (`status-bar`), toggled by View › Toggle Status Bar, ⌘K,
// Settings › Appearance, or its right-click menu. Each segment is individually toggleable via right-click or Settings ›
// Appearance through the shared `status-bar.items` preference (`prefs` event).
//
// Workspace items live on the left, focused-chat items on the right, with "This Mac" kept visible.
//
// Left side, the workspace:
// - Machine & connection state (`machine`): `This Mac` or remote host mark + state; click opens machine menu.
// - Git branch + worktree + dirty diff (`git`): branch icon, branch name, worktree mark if in a linked worktree, and
//   `+added −removed` (or changed file count when no line diff); cached per `(chatId, cwd)` and refreshed only on chat
//   switch, turn end, or git/index changes; click opens the right panel's `Changes` tab.
// - Activity (`attention`): "1 needs you · 1 problem · 2 working" across every chat, so that from any chat one line says
//   whether anything elsewhere needs the person; a click shows those chats and no others in the sidebar (the State filter,
//   a chip saying so); shown only while there is one. Under 1280 px, icon and figure.
// - Ports (`ports`): the open project's listening ports (`GET /api/project-ports`, the right panel's Ports), the first
//   and how many more (under 1100 px its number alone); read at a project's change and every 15 s while the page is in
//   sight, none of the agent CLIs Poly runs nor in the home folder (`ports.ts`); click opens Ports.
// - Terminals (`terminals`): open terminals (terminal icon + count, toggles terminal), shown only when there is one.
//
// Right side, the chat in front:
// - Sub-agents (`agents`): what the chat's Agents panel lists at work, by kind ("2 agents · 1 command", side chats too;
//   spinner, opens `Agents`), shown only when there is some.
// - Active model · effort · permission mode (`model`): focused chat's agent logo, model name, compact effort, and its
//   permission mode in the composer's own words (`Full access` in amber, `Plan` in accent, the rest muted, and those
//   hidden at narrow windows); click brings the chat tab to front if needed and opens `model.pick`. None while no agent
//   is installed (the new chat's box marks its model control so).
// - Context (`context`): "{n}% context left" in words ("{n}% ctx" under 1100 px; the box's ring says it on hover), when
//   the focused chat's CLI reports it (amber at 25% left, red at 10%); click opens the `Brief` tab.
// - Plan usage (`usage`): focused chat's tightest quota window, by its name (not under 1100 px), with agent mark +
//   warning/critical tone; click opens `usage.open`.
import { poly, shell } from './core.js';
import { connectionMark, machineState } from './final-sidebar/shared.js';
import { agentMark, agentName, connectionOf, keyOf, machineName, notConnected } from './projects.js';
import { attentionCounts, showActive } from './sidebar.js';
import { subagentName } from './final-frame/agents.js';
import { mountDownloads } from './final-frame/downloads.js';
import { effortWord } from './model-picker.js';

const { el, icon } = poly.ui;
const KEY = 'status-bar';
const ITEMS_KEY = 'status-bar.items';
export const SEGMENTS = [
  ['machine', 'Machine'],
  ['git', 'Git branch & changes'],
  ['attention', 'Activity'],
  ['ports', 'Ports'],
  ['terminals', 'Terminals'],
  ['agents', 'Sub-agents'],
  ['model', 'Model & permissions'],
  ['context', 'Context'],
  ['usage', 'Usage'],
];
export const DEFAULT_ITEMS = Object.fromEntries(SEGMENTS.map(([id]) => [id, true]));
// Poll listening ports while the page is visible.
const PORTS_EVERY = 15_000;

// The phone has none (`mobile.css`), and reads nothing for it.
const shown = () => !shell.phone && poly.store.get(KEY, true) !== false;
// Stored segment visibility: migrates legacy `activity` preference into `agents` and `terminals` when not separately
// configured, and keeps legacy Minimal presets minimal (leaving `attention` and `ports` off). Also read by Settings.
const OLD_MINIMAL = { machine: true, git: false, activity: false, model: false, context: false, usage: true };
export function readItems() {
  const saved = poly.store.get(ITEMS_KEY, null);
  const next = { ...DEFAULT_ITEMS };
  if (saved && typeof saved === 'object') {
    const oldMinimal = Object.entries(OLD_MINIMAL).every(([key, value]) => saved[key] === value);
    for (const key of Object.keys(DEFAULT_ITEMS)) {
      if (typeof saved[key] === 'boolean') next[key] = saved[key];
      else if ((key === 'agents' || key === 'terminals') && typeof saved.activity === 'boolean') next[key] = saved.activity;
      else if ((key === 'attention' || key === 'ports') && oldMinimal) next[key] = false;
    }
  }
  return next;
}
const isDefaultItems = items => Object.keys(DEFAULT_ITEMS).every(key => items[key] === DEFAULT_ITEMS[key]);
const setData = (node, name, value) => {
  if (value) node.dataset[name] = value;
  else delete node.dataset[name];
};
const shortNumber = value => (value >= 1_000_000 ? `${(value / 1_000_000).toFixed(1)}M` : value >= 1_000 ? `${Math.round(value / 1_000)}k` : String(value));

export function mount(frame) {
  let items = readItems();

  const bar = el('footer', { id: 'status-bar', class: 'status-bar', 'aria-label': 'Status bar' });
  const left = el('div', { class: 'status-side status-left' });
  const right = el('div', { class: 'status-side status-right' });

  const machine = el('button', {
    type: 'button', class: 'status-item status-machine', 'aria-haspopup': 'menu',
    onclick: event => machineMenu(event.currentTarget),
  });
  const git = el('button', {
    type: 'button', class: 'status-item status-git', hidden: true,
    onclick: () => openPanel('changes', 'view.review'),
  });
  const attention = el('button', {
    type: 'button', class: 'status-item status-attention', hidden: true,
    onclick: () => showActive(),
  });
  const ports = el('button', {
    type: 'button', class: 'status-item status-ports', hidden: true,
    onclick: () => openPanel('ports', 'view.ports'),
  });
  const agents = el('button', {
    type: 'button', class: 'status-item status-agents', hidden: true,
    onclick: () => openPanel('agents', 'view.agents'),
  });
  const terminals = el('button', {
    type: 'button', class: 'status-item status-terminals', hidden: true,
    onclick: () => poly.commands.run('view.bottom'),
  });
  // Live CUA pill, shown while a CUA session is active, paused, taken over, or stopped/locked (zero chrome when idle).
  const cua = el('button', {
    type: 'button', class: 'status-item status-cua', hidden: true,
    onclick: () => poly.commands.run('cua.viewer'),
  });
  const model = el('button', {
    type: 'button', class: 'status-item status-model', hidden: true,
    onclick: () => openModelPicker(),
  });
  const context = el('button', {
    type: 'button', class: 'status-item status-context', hidden: true,
    onclick: () => openBrief(),
  });
  const usage = el('button', {
    type: 'button', class: 'status-item status-usage', hidden: true,
    onclick: event => poly.commands.run('usage.open', event.currentTarget),
  });
  // The zoom of the chat or terminal tab the zoom keys act on (`workbench.js` `tabZoom`), shown only while it is not 100 %,
  // where VS Code shows its zoom; a click puts it back. A document shows its own in its foot, a browser tab in its row.
  const zoom = el('button', {
    type: 'button', class: 'status-item status-zoom', hidden: true,
    onclick: () => { poly.tabZoom?.reset?.(); drawZoom(); },
  });
  // The whole window's zoom in the app (`Bridge.zoom`: View › Zoom Window In, and ⌘+ ⌘- ⌘0 where no tab takes them),
  // shown beside the tab's only while it is not 100 %, so that a zoom kept from before tabs had their own is seen; a click
  // puts it back. Its level comes from the app (`mac.zoom`, `drawWindowZoom`).
  const windowZoom = el('button', {
    type: 'button', class: 'status-item status-window-zoom', hidden: true,
    onclick: () => window.webkit?.messageHandlers?.mac?.postMessage({ action: 'zoom', step: 0 }).then(applyWindowZoom, shell.fail),
  });
  // Quiet "Restart to Update" button, shown ONLY when Sparkle has downloaded an update waiting for Quit.
  const updateBtn = el('button', {
    type: 'button', class: 'status-item status-update', hidden: true,
    onclick: () => window.webkit?.messageHandlers?.mac?.postMessage({ action: 'restartToUpdate' }).catch(shell.fail),
  });
  // Settings button at the status bar's right end (with a sidebar-top fallback when the bar is hidden).
  const settingsBtn = el('button', {
    type: 'button', class: 'status-item status-settings', title: 'Settings (⌘,)', 'aria-label': 'Settings',
    onclick: () => poly.commands.run('settings.open'),
  }, icon('settings'));
  const drawSettingsTitle = () => {
    const key = keyOf('settings.open') || '⌘,';
    settingsBtn.title = key ? `Settings (${key})` : 'Settings';
  };
  drawSettingsTitle();

  left.append(machine, git, attention, ports, terminals, cua);
  const downloads = mountDownloads(left);
  right.append(agents, model, context, usage, zoom, windowZoom, updateBtn, settingsBtn);
  bar.append(left, right);
  frame.append(bar);

  function openPanel(id, command) {
    if (poly.panels?.right?.open) Promise.resolve(poly.panels.right.open(id)).catch(shell.fail);
    else poly.commands.run(command);
  }
  function openBrief() {
    if (poly.brief?.open) poly.brief.open();
    else openPanel('brief', 'view.right');
  }
  function openModelPicker() {
    if (!poly.state.project) return;
    const launch = () => {
      if (poly.composer?.picker?.open) poly.composer.picker.open();
      else poly.commands.run('model.pick');
    };
    if (poly.tabs?.isShown?.('chat')) {
      launch();
      return;
    }
    const openTabs = poly.tabs?.list?.() || [];
    const hasOwnChat = openTabs.some(tab => tab.id === 'chat' || (tab.kind === 'chat' && tab.id === `chat:${poly.state.chatId}`));
    if (!hasOwnChat) {
      if (shell.tabs?.reopenChat) shell.tabs.reopenChat();
      else poly.commands.run('tab.chat');
      requestAnimationFrame(launch);
      return;
    }
    poly.tabs.front('chat');
    requestAnimationFrame(launch);
  }

  function setShown(value) {
    poly.store.set(KEY, value);
    apply();
    shell.emit('prefs', { key: KEY });
  }
  function setItems(next) {
    const before = items.ports;
    const merged = { ...DEFAULT_ITEMS };
    for (const key of Object.keys(DEFAULT_ITEMS)) {
      if (typeof next?.[key] === 'boolean') merged[key] = next[key];
    }
    items = merged;
    poly.store.set(ITEMS_KEY, merged);
    if (!bar.hidden) {
      draw();
      if (items.git) ensureGit();
    }
    if (merged.ports !== before) readPorts();
    shell.emit('prefs', { key: ITEMS_KEY });
  }
  function toggleItem(id) {
    setItems({ ...items, [id]: !items[id] });
  }
  function apply() {
    const on = shown();
    bar.hidden = !on;
    frame.classList.toggle('status-on', on);
    document.documentElement.dataset.statusBar = on ? 'shown' : 'hidden';
    if (on) {
      draw();
      if (items.git) ensureGit();
    } else {
      downloads.close();
    }
    readPorts();
  }

  bar.addEventListener('contextmenu', event => {
    event.preventDefault();
    const current = readItems();
    items = current;
    poly.ui.menu(event, [
      ...SEGMENTS.map(([id, label]) => ({ label, checked: Boolean(current[id]), run: () => toggleItem(id) })),
      '-',
      { label: 'Reset to Default', disabled: isDefaultItems(current), run: () => setItems({ ...DEFAULT_ITEMS }) },
      { label: 'Hide Status Bar', run: () => setShown(false) },
    ]);
  });

  poly.commands.register('view.status-bar', { title: 'Toggle Status Bar', run: () => { setShown(!shown()); return true; } });
  // Items chosen elsewhere (Settings › Appearance, another window): drawn again, and the ports read where they come on.
  function itemsChanged() {
    const portsBefore = items.ports;
    items = readItems();
    if (!bar.hidden) {
      draw();
      if (items.git) ensureGit();
    }
    if (items.ports !== portsBefore) readPorts();
  }
  poly.on('prefs', event => {
    if (event?.key === KEY && bar.hidden === shown()) apply();
    else if (event?.key === ITEMS_KEY) itemsChanged();
  });
  poly.on('phone', apply);
  window.addEventListener('storage', event => {
    if (event.key === `poly:${KEY}`) apply();
    else if (event.key === `poly:${ITEMS_KEY}`) itemsChanged();
  });

  // ---- Focused chat helpers ------------------------------------------------------------------------------------------
  const focusedChat = () => (poly.state.chat && poly.state.chat.id === poly.state.chatId ? poly.state.chat : null);
  // The focused chat's composer controls: `.tab-body.tab-chat` not set away (`core.js`, `chat-away`), even when behind
  // another tab (File / Diff / Terminal).
  const focused = selector => [...document.querySelectorAll(selector)].find(node => !node.closest('.chat-away')) || null;

  // ---- 1. Machine & connection state ---------------------------------------------------------------------------------
  let machineDrawn = '';
  function drawMachine() {
    if (!items.machine) {
      if (machineDrawn !== 'off') { machineDrawn = 'off'; machine.hidden = true; }
      return;
    }
    const id = poly.state.project?.connection || null;
    const status = id ? connectionOf(id) : null;
    const any = (poly.state.connections || []).length > 0;
    if (id) {
      const { word, tone, why } = machineState(status);
      const away = status?.state !== 'connected' || Boolean(status?.silent);
      const name = machineName(id);
      const title = [`${name} · ${word}`, why].filter(Boolean).join('\n');
      const mark = connectionMark(id);
      const key = `r|${id}|${name}|${away ? tone : ''}|${word}|${title}|${mark.outerHTML}`;
      if (machineDrawn === key) return;
      machineDrawn = key;
      machine.hidden = false;
      setData(machine, 'tone', away ? tone : '');
      machine.replaceChildren(
        ...[mark, el('span', { class: 'status-words' }, name), away ? el('span', { class: 'status-state' }, word) : null].filter(Boolean),
      );
      machine.title = title;
      machine.setAttribute('aria-label', title.replace('\n', '. '));
    } else {
      const title = any ? 'This Mac' : 'This Mac · Add an SSH host';
      const key = `l|${title}`;
      if (machineDrawn === key) return;
      machineDrawn = key;
      machine.hidden = false;
      setData(machine, 'tone', '');
      machine.replaceChildren(
        el('span', { class: 'connection-mark', 'data-tone': 'local' }, icon('server')),
        el('span', { class: 'status-words' }, 'This Mac'),
      );
      machine.title = title;
      machine.setAttribute('aria-label', title.replace('\n', '. '));
    }
  }
  function machineMenu(anchor) {
    const id = poly.state.project?.connection || null;
    import('./machines.js').then(module => {
      const status = id ? connectionOf(id) : null;
      if (status) { poly.ui.menu(anchor, module.machineItems(status)); return; }
      const others = (poly.state.connections || []).map(item => ({
        mark: connectionMark(item.id), label: item.name, detail: machineState(item).word, items: module.machineItems(item),
      }));
      poly.ui.menu(anchor, [
        ...others,
        others.length ? '-' : null,
        { label: 'Add SSH host…', run: () => module.connectionDialog(() => {}).catch(shell.fail) },
        ...(others.length ? [{ label: 'Manage connections…', run: () => poly.settings.open('connections') }] : []),
      ]);
    }).catch(shell.fail);
  }

  // ---- 2. Git branch + worktree + dirty diff (cached per machine and folder) --------------------------------------------
  const gitCache = new Map();
  let lastReviewAt = 0;
  let lastTurn = { chatId: null, running: false };

  function gitScope() {
    const project = poly.state.project;
    if (!project || project.available === false || notConnected(project)) return null;
    const chatId = poly.state.chatId || null;
    const chat = focusedChat();
    const summary = chatId ? shell.chatSummary(chatId) : null;
    const place = poly.worktree?.place?.();
    if (chatId && place?.kind === 'missing') return null;
    const checkout = summary?.checkout || chat?.checkout || null;
    const cwd = chat?.cwd || checkout?.folder || project.path || '';
    const key = `${project.connection || ''}:${cwd}`;
    return { key, chatId, project, chat, summary, checkout, cwd };
  }
  function keepGit(scope, repo) {
    const own = repo?.available ? repo : null;
    gitCache.set(scope.key, {
      repo: Boolean(own),
      branch: own?.branch || null,
      changed: Number(own?.totalChanges) || 0,
      added: own?.lines ? (Number(own.lines.added) || 0) : null,
      removed: own?.lines ? (Number(own.lines.removed) || 0) : null,
      pending: false,
      fetchedAt: Date.now(),
    });
    if (gitCache.size > 40) gitCache.delete(gitCache.keys().next().value);
  }
  function fetchGit(scope, { force = false } = {}) {
    if (!items.git || bar.hidden || !scope) return;
    const prev = gitCache.get(scope.key);
    if (prev?.pending) return;
    if (!force && prev?.fetchedAt) return;
    if (force && prev?.fetchedAt && Date.now() - prev.fetchedAt < 800) return;
    const entry = { ...(prev || {}), pending: true };
    gitCache.set(scope.key, entry);
    const path = scope.chatId
      ? `/api/git?chatId=${encodeURIComponent(scope.chatId)}`
      : `/api/git?projectId=${encodeURIComponent(scope.project.id)}`;
    poly.get(path).then(result => {
      keepGit(scope, result?.repositories?.[0]);
      if (!bar.hidden && gitScope()?.key === scope.key) drawGit();
    }, () => {
      const latest = gitCache.get(scope.key);
      if (latest === entry) gitCache.set(scope.key, { ...entry, pending: false, fetchedAt: entry.fetchedAt || Date.now() });
    });
  }
  function ensureGit(force = false) {
    const scope = gitScope();
    if (scope) fetchGit(scope, { force });
  }
  let gitDrawn = '';
  function drawGit() {
    if (!items.git) {
      if (gitDrawn !== 'off') { gitDrawn = 'off'; git.hidden = true; }
      return;
    }
    const scope = gitScope();
    if (!scope) {
      if (gitDrawn !== 'off') { gitDrawn = 'off'; git.hidden = true; }
      return;
    }
    const cached = gitCache.get(scope.key) || null;
    const review = scope.chatId ? poly.review?.reading?.(scope.chatId) || null : null;
    const isRepo = review ? review.repo !== false
      : cached?.fetchedAt ? cached.repo
      : Boolean(scope.checkout?.branch || scope.checkout?.commit || scope.checkout?.kind === 'worktree' || scope.project?.repo);
    if (!isRepo) {
      if (gitDrawn !== 'off') { gitDrawn = 'off'; git.hidden = true; }
      return;
    }
    const branch = cached?.branch || scope.checkout?.branch || scope.checkout?.tree?.name || scope.checkout?.commit || '';
    if (!branch) {
      if (gitDrawn !== 'off') { gitDrawn = 'off'; git.hidden = true; }
      return;
    }

    const isWorktree = Boolean(
      scope.checkout?.kind === 'worktree'
      || scope.chat?.worktree
      || scope.summary?.worktree
      || scope.checkout?.tree?.primary === false,
    );
    const useReview = Boolean(review?.repo) && (!cached?.fetchedAt || lastReviewAt >= cached.fetchedAt);
    const diff = useReview ? review : (cached?.fetchedAt ? cached : review);
    const changed = Number(diff?.changed) || 0;
    const added = diff?.added !== null && diff?.added !== undefined ? Number(diff.added) || 0 : 0;
    const removed = diff?.removed !== null && diff?.removed !== undefined ? Number(diff.removed) || 0 : 0;

    const key = `${branch}|${isWorktree ? 1 : 0}|${changed}|${added}|${removed}`;
    if (gitDrawn === key) return;
    gitDrawn = key;

    let diffNode = null;
    if (changed > 0) {
      if (added > 0 || removed > 0) {
        diffNode = el('span', { class: 'status-diff' },
          added > 0 ? el('span', { class: 'count-added' }, `+${added}`) : null,
          removed > 0 ? el('span', { class: 'count-removed' }, `−${removed}`) : null);
      } else {
        diffNode = el('span', { class: 'status-diff status-dirty' }, `${changed} changed`);
      }
    }

    git.hidden = false;
    git.replaceChildren(...[
      icon('branch'),
      el('span', { class: 'status-words status-branch' }, branch),
      isWorktree ? el('span', { class: 'status-wt', title: 'Linked worktree', 'aria-hidden': 'true' }, icon('worktrees')) : null,
      diffNode,
    ].filter(Boolean));
    const parts = [
      `${branch}${isWorktree ? ' · Worktree' : ''}`,
      changed > 0 ? `${changed} uncommitted ${changed === 1 ? 'change' : 'changes'}${added || removed ? ` (+${added} −${removed})` : ''}` : 'Working tree clean',
      'Click to open Changes',
    ];
    git.title = parts.join('\n');
    git.setAttribute('aria-label', `Git ${parts.slice(0, 2).join('. ')}`);
  }

  // ---- 3. Activity: chats needing attention and working chats across the workspace -----------------------------------
  // The words, and the figure alone that takes their place at narrow windows (`styles.css`), both drawn.
  // Drawn again only where its counts changed: each write to the bar measures it again (`fitSoon`).
  let attentionDrawn = '';
  function drawAttention() {
    const { needs, problems, running } = items.attention ? attentionCounts() : { needs: 0, problems: 0, running: 0 };
    if (attentionDrawn === `${needs} ${problems} ${running}`) return;
    attentionDrawn = `${needs} ${problems} ${running}`;
    attention.hidden = !needs && !problems && !running;
    if (attention.hidden) return;
    const part = (tone, mark, words, count) => [mark, el('span', { class: 'status-words status-attn-words', dataset: { tone } }, words),
      el('span', { class: 'status-num status-attn-num', dataset: { tone } }, String(count))];
    const troubles = `${problems} ${problems === 1 ? 'problem' : 'problems'}`;
    attention.replaceChildren(...[
      needs ? part('warn', icon('approval'), `${needs} ${needs === 1 ? 'needs' : 'need'} you`, needs) : null,
      problems ? part('danger', icon('failed'), troubles, problems) : null,
      running ? part('work', el('span', { class: 'spinner' }), `${running} working`, running) : null,
    ].filter(Boolean).flatMap((nodes, at) => (at ? [el('span', { class: 'status-sep', 'aria-hidden': 'true' }, '·'), ...nodes] : nodes)));
    const sentence = [needs ? `${needs} ${needs === 1 ? 'chat needs' : 'chats need'} you` : '', problems ? troubles : '', running ? `${running} working` : ''].filter(Boolean).join(' · ');
    // No key named: ⌥⌘U is Activity's, which shows the unread chats too.
    attention.title = `${sentence}\nClick to show them in the sidebar`;
    attention.setAttribute('aria-label', `${sentence}. Show them in the sidebar`);
  }

  // ---- 3b. The open project's listening ports ------------------------------------------------------------------------
  // Read as the right panel's Ports reads them; a reading for another project, or one overtaken by a newer, is dropped; a
  // failed reading shows no ports here (the panel says why).
  let portsAnswer = null;
  let portsTimer = 0;
  let portsTicket = 0;
  function readPorts() {
    clearTimeout(portsTimer);
    const project = poly.state.project;
    if (!items.ports || bar.hidden || !project || project.available === false || notConnected(project) || document.visibilityState !== 'visible') {
      portsAnswer = null;
      drawPorts();
      return;
    }
    const ticket = ++portsTicket;
    poly.get(`/api/project-ports?projectId=${encodeURIComponent(project.id)}`).then(answer => {
      if (ticket !== portsTicket) return;
      portsAnswer = { project: project.id, ports: Array.isArray(answer?.ports) ? answer.ports : [] };
    }, () => {
      if (ticket === portsTicket) portsAnswer = null;
    }).finally(() => {
      if (ticket !== portsTicket) return;
      drawPorts();
      portsTimer = setTimeout(readPorts, PORTS_EVERY);
    });
  }
  let portsDrawn = '';
  function drawPorts() {
    const list = items.ports && portsAnswer && poly.state.project && portsAnswer.project === poly.state.project.id ? [...new Set(portsAnswer.ports.map(port => port.port))] : [];
    if (!list.length) {
      if (portsDrawn !== 'off') { portsDrawn = 'off'; ports.hidden = true; }
      return;
    }
    const lines = portsAnswer.ports.map(port => `${port.address && !['*', '0.0.0.0', '::'].includes(port.address) ? port.address : 'localhost'}:${port.port}${port.process ? ` · ${port.process}` : ''}`);
    const key = `${list.join(',')}|${lines.join(',')}`;
    if (portsDrawn === key) return;
    portsDrawn = key;
    ports.hidden = false;
    // Under 1100 px the port's number alone, how many more in the tooltip (`styles.css`).
    ports.replaceChildren(...[icon('globe'), el('span', { class: 'status-words' }, el('span', { class: 'status-long' }, ':'), String(list[0])), list.length > 1 ? el('span', { class: 'status-num status-more status-long' }, `+${list.length - 1}`) : null].filter(Boolean));
    ports.title = `Listening: ${lines.join(', ')}\nClick to open Ports`;
    ports.setAttribute('aria-label', `${list.length === 1 ? 'Port' : 'Ports'} ${list.join(', ')} listening. Open Ports`);
  }
  document.addEventListener('visibilitychange', () => readPorts());

  // ---- 3c. The chat's work in the background and the open terminals (shown ONLY when count > 0) -------------------
  // What the right panel's Agents lists as at work, each by its kind's word (`final-frame/agents.js` `items`, its kind
  // marks): sub-agents (kind `agent`), commands left running (`command`), the CLI's other tasks (`task`: a monitor, a
  // workflow) and the side chats a turn runs in (its "Side chats"): "2 agents · 1 command"; the tooltip names each.
  // Where the bar has no room for those words, and always under 1100 px, "2 agents +2" (`fitWork`); under 600 px the
  // agent's mark and the whole count (`styles.css`), not a second spinner beside Activity's, or the approval mark while
  // one waits for the person.
  const KINDS = { agent: ['agent', 'agents'], command: ['command', 'commands'], task: ['task', 'tasks'], side: ['side chat', 'side chats'] };
  const kindOf = task => (KINDS[task.kind] ? task.kind : 'task');
  const workName = task => String((task.kind === 'agent' ? subagentName(task) : task.title || task.name) || (task.kind === 'side' ? 'Side chat' : 'Background task')).trim();
  let agentsDrawn = '';
  let terminalsDrawn = '';
  function drawActivity() {
    const chat = focusedChat();
    const on = items.agents && poly.state.project;
    const background = on ? (chat?.background || []).filter(task => task.state === 'running' || task.state === 'waiting') : [];
    const sides = on ? (chat?.sides || []).filter(side => side.status !== 'idle').map(side => ({ ...side, kind: 'side' })) : [];
    const live = [...background, ...sides];
    const waiting = live.some(task => (task.state || task.status) === 'waiting');
    if (live.length === 0) {
      if (agentsDrawn !== 'off') { agentsDrawn = 'off'; agents.hidden = true; }
    } else {
      const counted = Object.entries(KINDS).map(([kind, [one, many]]) => {
        const count = live.filter(task => kindOf(task) === kind).length;
        return count ? { count, words: `${count} ${count === 1 ? one : many}` } : null;
      }).filter(Boolean);
      const said = counted.map(part => part.words).join(' · ');
      // Short, the first kind and how many more, as the ports item says its first and "+N" (`fitWork`, `styles.css`).
      const short = `${counted[0].words}${live.length > counted[0].count ? ` +${live.length - counted[0].count}` : ''}`;
      const shown = live.slice(0, 8).map(task => `${workName(task)} (${KINDS[kindOf(task)][0]})`);
      const title = [`At work: ${said}`, ...shown, live.length > shown.length ? `and ${live.length - shown.length} more` : '',
        waiting ? 'One waits for you' : '', 'Click to open Agents'].filter(Boolean).join('\n');
      const key = `${waiting ? 1 : 0}|${live.length}|${said}|${short}|${title}`;
      if (agentsDrawn !== key) {
        agentsDrawn = key;
        agents.hidden = false;
        setData(agents, 'tone', waiting ? 'warn' : 'work');
        // Under 600 px the agent's mark in the spinner's place; one waiting keeps its approval mark there, as above.
        const mark = waiting ? null : icon('agent');
        mark?.classList.add('status-narrow');
        agents.replaceChildren(...[waiting ? icon('approval') : el('span', { class: 'spinner' }), mark,
          el('span', { class: 'status-words status-wide' }, el('span', { class: 'status-long' }, said), el('span', { class: 'status-short' }, short)),
          el('span', { class: 'status-num status-narrow' }, String(live.length))].filter(Boolean));
        agents.title = title;
        agents.setAttribute('aria-label', `At work: ${said}${waiting ? ', one waits for you' : ''}. Open Agents`);
      }
    }

    const openTerms = items.terminals && poly.state.project && poly.tabs?.list ? poly.tabs.list().filter(tab => tab.kind === 'terminal').length : 0;
    const termsKey = String(openTerms);
    if (terminalsDrawn !== termsKey) {
      terminalsDrawn = termsKey;
      terminals.hidden = openTerms === 0;
      if (!terminals.hidden) {
        terminals.replaceChildren(icon('terminal'), el('span', { class: 'status-num' }, String(openTerms)));
        const words = `${openTerms} open ${openTerms === 1 ? 'terminal' : 'terminals'}`;
        terminals.title = `${words}\nClick to toggle terminal`;
        terminals.setAttribute('aria-label', `${words}. Toggle terminal`);
      }
    }
  }

  // ---- 3b. Live CUA pill (shown while CUA is active, paused, taken over, or stopped/locked) --------------------------
  let cuaState = null;
  let cuaDrawn = '';
  function drawCua() {
    const active = Boolean(cuaState?.active);
    const killed = Boolean(cuaState?.killed);
    const paused = Boolean(cuaState?.paused);
    const visible = cuaState?.available !== false && (active || killed || paused);
    if (!visible) {
      if (cuaDrawn !== 'off') { cuaDrawn = 'off'; cua.hidden = true; }
      return;
    }
    const takeover = Boolean(cuaState?.takenOver);
    const label = killed ? 'CUA · Stopped' : takeover ? 'CUA · Takeover' : paused ? 'CUA · Paused' : 'CUA';
    const tone = (killed || paused || takeover) ? 'warn' : 'work';
    // The chat whose agent is using the computer, where Poly started it (`CuaLiveStatus.chat`); the viewer opens beside it.
    const chat = cuaState?.chat ? shell.chatSummary(cuaState.chat) : null;
    const clickHint = killed
      ? 'Stopped — click to open Live CUA Viewer to resume'
      : chat ? 'Click to open Live CUA Viewer beside its chat' : 'Click to open Live CUA Viewer';
    const lines = [
      cuaState?.target ? `${label} · ${cuaState.target}` : label,
      chat ? `Chat: ${chat.title || 'New chat'}` : '',
      cuaState?.pauseReason || cuaState?.lastAction || '',
      clickHint,
      active && !paused && !killed && !takeover ? 'Esc stops it' : '',
    ].filter(Boolean);
    const title = lines.join('\n');
    const key = `${label}|${tone}|${title}`;
    if (cuaDrawn === key) return;
    cuaDrawn = key;
    cua.hidden = false;
    setData(cua, 'tone', tone);
    cua.replaceChildren(el('span', { class: 'status-cua-dot', 'aria-hidden': 'true' }), icon('monitor'), el('span', { class: 'status-words' }, label));
    cua.title = title;
    cua.setAttribute('aria-label', `${label}. Open Live CUA Viewer`);
  }
  poly.on('cua', event => {
    cuaState = event.status;
    if (!bar.hidden) drawCua();
  });
  shell.ready.then(() => poly.get('/api/cua/status').then(status => {
    if (status && typeof status === 'object') {
      cuaState = status;
      if (!bar.hidden) drawCua();
    }
  }, () => {}));

  // ---- 4. Active model · effort · elevated permission mode -----------------------------------------------------------
  let modelDrawn = '';
  function drawModel() {
    if (!items.model || !poly.state.project) {
      if (modelDrawn !== 'off') { modelDrawn = 'off'; model.hidden = true; }
      return;
    }
    const trigger = watched?.[0] || focused('.picker-trigger');
    const effortEl = watched?.[1] || focused('.effort-control');
    const permEl = watched?.[2] || focused('.permissions');
    const planEl = watched?.[3] || focused('.plan-mode');
    const chat = focusedChat();
    const sel = chat?.selection || null;
    // No agent installed (the new chat's box, `model-picker.js`): no agent or mode named, as the box names none.
    if (trigger?.hasAttribute('data-no-agent')) {
      if (modelDrawn !== 'off') { modelDrawn = 'off'; model.hidden = true; }
      return;
    }

    let mark = null;
    let agentLabel = '';
    let modelLabel = '';
    if (trigger) {
      mark = trigger.querySelector('.agent-mark')?.cloneNode(true) || null;
      // A control drawing its mark and model alone (an agent of providers, `model-picker.js` `update`): the agent by its
      // mark's name, the model by its full words (`data-words`, "OpenCode Zen · Big Pickle").
      agentLabel = trigger.querySelector('.picker-agent')?.textContent?.trim() || trigger.querySelector('.agent-mark')?.title || '';
      const pickedNode = trigger.querySelector('.picker-model');
      const picked = (pickedNode?.dataset.words || pickedNode?.textContent || '').trim();
      modelLabel = picked && picked !== 'Default model' ? picked : '';
    } else if (sel?.agent || chat?.agent) {
      const agentId = sel?.agent || chat?.agent;
      mark = agentMark(agentId);
      agentLabel = agentName(agentId);
      modelLabel = sel?.model || '';
    }
    const primaryLabel = modelLabel || agentLabel;
    if (!primaryLabel) {
      if (modelDrawn !== 'off') { modelDrawn = 'off'; model.hidden = true; }
      return;
    }

    let effortLabel = '';
    // The effort in the words the control uses: "High effort", an ACP agent's own ("Medium thinking", "Thinking off",
    // `model-picker.js` `update`, its noun in `data-noun`).
    let effortTitle = '';
    if (effortEl && !effortEl.hidden) {
      const level = effortEl.querySelector('.effort-level')?.textContent?.trim() || '';
      const speed = (effortEl.querySelector('.effort-speed')?.textContent || '').replace(/^\s*·\s*/, '').trim();
      // The noun before the level where the control puts it there ("Thinking off").
      const nounFirst = effortEl.querySelector('.effort-suffix + .effort-level') ? effortEl.querySelector('.effort-suffix').textContent.trim() : '';
      const noun = effortEl.dataset.noun || 'effort';
      const shownLevel = level && level !== 'Effort' && level.toLowerCase() !== noun ? (nounFirst ? `${nounFirst} ${level}` : level) : '';
      effortLabel = [shownLevel, speed].filter(Boolean).join(' · ');
      effortTitle = effortLabel ? (nounFirst ? effortLabel : `${effortLabel} ${noun}`) : '';
    } else if (!effortEl && sel?.effort) {
      effortLabel = sel.effort ? effortWord(sel.effort) : '';
      effortTitle = `${effortLabel} effort`;
    }

    let badge = null;
    // Plan: Codex's chip or an applied ACP chip beside permissions (never an unmet one, `composer.js` `drawCarried`), or
    // Claude's or Antigravity's Plan named in the control itself (`plan`).
    const planOn = planEl || permEl ? Boolean((planEl && !planEl.hidden && !planEl.classList.contains('unmet')) || (permEl && !permEl.hidden && permEl.classList.contains('plan'))) : Boolean(sel?.plan);
    const fullOn = permEl ? (!permEl.hidden && permEl.classList.contains('full')) : sel?.approval === 'full';
    // Display the active permission mode in the composer's own words, each agent's own ("Bypass permissions (CLI)" for
    // Claude Code, "Full Access" for Codex). Always shown; default/plain modes are muted and hidden first on narrow windows
    // (`data-plain`).
    const modeWord = permEl && !permEl.hidden ? permEl.querySelector('.permission-word')?.textContent?.trim() || '' : '';
    if (planOn) badge = { label: 'Plan', tone: 'info' };
    else if (fullOn) badge = { label: modeWord || 'Full access', tone: 'warn' };
    else if (modeWord) badge = { label: modeWord, tone: 'muted', plain: true };

    const key = `${mark?.outerHTML || ''}|${agentLabel}|${primaryLabel}|${effortLabel}|${effortTitle}|${badge?.label || ''}|${badge?.tone || ''}|${badge?.plain ? 1 : 0}`;
    if (modelDrawn === key) return;
    modelDrawn = key;

    model.hidden = false;
    model.replaceChildren(
      ...[
        mark,
        el('span', { class: 'status-words status-model-name' }, primaryLabel),
        effortLabel ? el('span', { class: 'status-sep', 'aria-hidden': 'true' }, '·') : null,
        effortLabel ? el('span', { class: 'status-effort' }, effortLabel) : null,
        badge ? el('span', { class: 'status-sep', 'aria-hidden': 'true', 'data-plain': badge.plain ? '' : null }, '·') : null,
        badge ? el('span', { class: 'status-mode', 'data-tone': badge.tone, 'data-plain': badge.plain ? '' : null }, badge.label) : null,
      ].filter(Boolean),
    );
    const titleParts = [
      agentLabel && modelLabel && !modelLabel.toLowerCase().startsWith(agentLabel.toLowerCase()) ? `${agentLabel} · ${modelLabel}` : primaryLabel,
      effortTitle,
      badge ? badge.label : '',
    ].filter(Boolean);
    model.title = `${titleParts.join(' · ')}\nClick to select model`;
    model.setAttribute('aria-label', `Model ${titleParts.join(', ')}. Select model`);
  }

  // ---- 5. Context ----------------------------------------------------------------------------------------------------
  // Context remaining shown in words ("{n}% context left"), matching Claude Code's prompt footer. Uses each CLI adapter's
  // own figure: Codex reports percent remaining, Claude reports percent used, and ACP agents report `used` of `window`;
  // hidden when unavailable. Amber at 25% left, red at 10%.
  let contextDrawn = '';
  function drawContext() {
    if (!items.context || !poly.state.project) {
      if (contextDrawn !== 'off') { contextDrawn = 'off'; context.hidden = true; }
      return;
    }
    const chat = focusedChat();
    const agent = chat?.status === 'running' ? chat.turn?.agent : chat?.selection?.agent || chat?.agent;
    const reading = (chat?.status === 'running' ? chat.turn?.context : null) || (agent ? chat?.agents?.[agent]?.context : null) || null;
    let left = null;
    const figures = reading && [typeof reading.used === 'number' && `${shortNumber(reading.used)} used`, typeof reading.window === 'number' && `of ${shortNumber(reading.window)}`].filter(Boolean).join(' ');
    const agentList = poly.state.project ? poly.agentsOf?.(poly.state.project.id) || [] : poly.state.agents || [];
    if (agent && agentList.find(item => item.id === agent)?.kind === 'acp' && typeof reading?.used === 'number' && typeof reading?.window === 'number' && reading.window > 0) {
      left = Math.round(100 - (reading.used / reading.window) * 100);
    } else if (typeof reading?.percent === 'number' && (reading.sense === 'left' || reading.sense === 'used')) {
      left = Math.round(reading.sense === 'left' ? reading.percent : 100 - reading.percent);
    }
    if (left === null) {
      if (contextDrawn !== 'off') { contextDrawn = 'off'; context.hidden = true; }
      return;
    }
    left = Math.max(0, Math.min(100, left));
    const key = `${left}|${figures || ''}`;
    if (contextDrawn === key) return;
    contextDrawn = key;
    context.hidden = false;
    setData(context, 'level', left <= 10 ? 'critical' : left <= 25 ? 'low' : '');
    const words = `${left}% context left`;
    // Under 1100 px use the compact form ("31% ctx") so the branch name keeps room (`styles.css`).
    context.replaceChildren(el('span', { class: 'status-words status-long' }, words), el('span', { class: 'status-words status-short' }, `${left}% ctx`));
    context.title = [figures ? `${words} (${figures} tokens)` : words, 'Click to open Brief'].join('\n');
    context.setAttribute('aria-label', `${words}. Open Brief`);
  }

  // ---- 6. Plan usage -------------------------------------------------------------------------------------------------
  let usageDrawn = '';
  function drawUsage() {
    if (!items.usage || !poly.state.project) {
      if (usageDrawn !== 'off') { usageDrawn = 'off'; usage.hidden = true; }
      return;
    }
    const ring = watched?.[4] || focused('.usage-ring');
    const figure = watched?.[5] || focused('.usage-figure');
    const figureShown = Boolean(figure && !figure.hidden && figure.textContent);
    const ringShown = Boolean(ring && !ring.hidden);
    const shareEl = ringShown ? ring.querySelector('.usage-ring-share') : null;
    const share = shareEl && !shareEl.hidden ? shareEl.textContent.trim() : '';
    const failed = ringShown && ring.dataset.error === 'true';
    const stale = ringShown && ring.dataset.stale === 'true';
    // Include the CLI's window name ("5-hour", Codex's "5h", "Weekly") before the percentage so weekly limits are not
    // misread as 5-hour limits.
    const windowName = ringShown ? ring.dataset.window || '' : '';
    const label = figureShown ? figure.textContent : share ? `${share} left` : failed ? 'Usage unavailable' : '';
    if (!label) {
      if (usageDrawn !== 'off') { usageDrawn = 'off'; usage.hidden = true; }
      return;
    }
    const level = figureShown ? ''
      : failed && !share ? 'critical'
      : stale ? (ring.dataset.level === 'critical' ? 'critical' : 'low')
      : ring.dataset.level || '';
    const mark = figureShown ? null : ring.querySelector('.agent-mark')?.cloneNode(true) || null;
    const title = figureShown ? figure.title : ring.title;
    const named = !figureShown && share && windowName;
    const key = `${label}|${level}|${named ? windowName : ''}|${mark?.outerHTML || ''}|${title}`;
    if (usageDrawn === key) return;
    usageDrawn = key;
    usage.hidden = false;
    setData(usage, 'level', level);
    // The window's name given up under 1100 px (`styles.css`), what is left of it kept.
    usage.replaceChildren(...[mark, el('span', { class: 'status-words' }, named ? [el('span', { class: 'status-long' }, `${windowName} `), label] : label)].filter(Boolean));
    usage.title = title;
    usage.setAttribute('aria-label', `Usage. ${title.replace(/\n/g, ' ')}`);
  }

  // ---- 6b. Pending Sparkle update & native diagnostics bridge (Mac app only; zero chrome when up to date) ------------
  let pendingUpdate = null;
  let unregisterRestart = null;
  function drawUpdate() {
    const ready = Boolean(pendingUpdate?.ready);
    updateBtn.hidden = !ready;
    if (!ready) {
      unregisterRestart?.();
      unregisterRestart = null;
      return;
    }
    const version = typeof pendingUpdate.version === 'string' && pendingUpdate.version.trim() ? pendingUpdate.version.trim() : '';
    updateBtn.replaceChildren(
      icon('refresh'),
      el('span', { class: 'status-words status-long' }, 'Restart to Update'),
      el('span', { class: 'status-words status-short' }, 'Update'),
    );
    updateBtn.title = version ? `Poly ${version} is ready to install.\nClick to restart and update` : 'An update is ready to install.\nClick to restart and update';
    updateBtn.setAttribute('aria-label', version ? `Restart to update to Poly ${version}` : 'Restart to update');
    unregisterRestart?.();
    unregisterRestart = poly.commands.register('app.restart-to-update', {
      title: version ? `Restart to Update (${version})` : 'Restart to Update',
      run: () => window.webkit?.messageHandlers?.mac?.postMessage({ action: 'restartToUpdate' }).catch(shell.fail),
    });
  }
  function applyPendingUpdate(raw) {
    let parsed = raw;
    if (typeof raw === 'string') {
      try { parsed = JSON.parse(raw); } catch { return; }
    }
    pendingUpdate = parsed && typeof parsed === 'object' && parsed.ready === true
      ? { ready: true, version: String(parsed.version || ''), build: String(parsed.build || '') }
      : null;
    drawUpdate();
  }
  const macHandler = window.webkit?.messageHandlers?.mac;
  if (macHandler) {
    poly.commands.register('mac.update', { run: arg => { applyPendingUpdate(arg); return true; } });
    poly.commands.register('mac.diagnostics-copied', { run: () => { poly.ui.toast('Copied redacted diagnostics to clipboard.'); return true; } });
    poly.commands.register('mac.copy-diagnostics', {
      title: 'Copy Diagnostics',
      run: () => macHandler.postMessage({ action: 'copyDiagnostics' })
        .then(() => poly.ui.toast('Copied redacted diagnostics to clipboard.'), shell.fail),
    });
    macHandler.postMessage({ action: 'pendingUpdate' }).then(applyPendingUpdate, () => {});
    // The window's zoom: as it is now, and each time it changes (`Bridge.zoom`).
    poly.commands.register('mac.zoom', { run: arg => { applyWindowZoom(arg); return true; } });
    macHandler.postMessage({ action: 'zoom' }).then(applyWindowZoom, () => {});
  }

  // ---- Observe only the focused composer's indicator nodes (never the text input) ------------------------------------
  let watched = null;
  let queued = false;
  // The chat's own items: while a chat just switched to is read (`composer.js` `unsettled`), they stand as they were.
  function drawChat() {
    const { chatId, failedChat } = poly.state;
    const waits = Boolean(chatId) && failedChat !== chatId && !focusedChat();
    for (const item of [model, context, usage]) item.toggleAttribute('data-unsettled', waits);
    if (waits) return;
    drawModel();
    drawContext();
    drawUsage();
  }
  const scheduleObserved = () => {
    if (queued || bar.hidden) return;
    queued = true;
    queueMicrotask(() => {
      queued = false;
      if (!bar.hidden) drawChat();
    });
  };
  const watcher = new MutationObserver(scheduleObserved);
  function watch() {
    const next = [
      focused('.picker-trigger'),
      focused('.effort-control'),
      focused('.permissions'),
      focused('.plan-mode'),
      focused('.usage-ring'),
      focused('.usage-figure'),
    ];
    if (watched && next.every((node, i) => node === watched[i])) return;
    watcher.disconnect();
    watched = next;
    for (const node of watched) {
      if (node) watcher.observe(node, { attributes: true, childList: true, characterData: true, subtree: true });
    }
  }

  // The bar fitted where it is full, as the composer folds its controls where its row is short (`composer.js` `fit`):
  // first the work item's whole words give way to its short form ("2 agents +2"; under 1100 px always, `styles.css`),
  // then the model's effort, so that a name is never cut while a lesser fact beside it stands; then, where an item
  // would still be cut (the model's name gives way first, as designed), the context (the box's ring says it) and the
  // model (the composer's picker), as under 600 px. A word cut by its own width cap (a long branch) is no crowding; an
  // item is cut where its words, not its padding, pass its side's edge. Checked once a frame after the bar's contents or
  // width change; the classes it sets are no change it watches.
  const wideBar = window.matchMedia('(min-width: 1100px)');
  let fitQueued = false;
  function fitWork() {
    fitQueued = false;
    agents.classList.remove('status-brief');
    model.classList.remove('status-lean', 'status-gone');
    context.classList.remove('status-gone');
    if (bar.hidden) return;
    const shown = node => Boolean(node.offsetParent) && getComputedStyle(node).display !== 'none';
    const reach = (item, end) => {
      const boxes = [...item.children].filter(shown).map(node => node.getBoundingClientRect()).filter(box => box.width);
      return boxes.length ? (end ? Math.max(...boxes.map(box => box.right)) : Math.min(...boxes.map(box => box.left))) : null;
    };
    const clipped = () => {
      const last = [...left.children].filter(item => !item.hidden && shown(item)).at(-1);
      const first = [...right.children].find(item => !item.hidden && shown(item));
      const lastEnd = last ? reach(last, true) : null;
      const firstStart = first ? reach(first, false) : null;
      return (lastEnd !== null && lastEnd > left.getBoundingClientRect().right + 0.5)
        || (firstStart !== null && firstStart < right.getBoundingClientRect().left - 0.5);
    };
    const squeezed = () => [...bar.querySelectorAll('.status-words')].filter(words => {
      if (!shown(words) || words.scrollWidth <= words.clientWidth + 1) return false;
      const cap = parseFloat(getComputedStyle(words).maxWidth);
      return !(cap > 0) || words.clientWidth < cap - 1;
    });
    const crowded = () => clipped() || squeezed().length > 0;
    const cut = () => clipped() || squeezed().some(words => !words.classList.contains('status-model-name'));
    if (!agents.hidden && wideBar.matches && crowded()) agents.classList.add('status-brief');
    if (!model.hidden && crowded()) model.classList.add('status-lean');
    if (!context.hidden && cut()) context.classList.add('status-gone');
    if (!model.hidden && cut()) model.classList.add('status-gone');
  }
  const fitSoon = () => { if (!fitQueued) { fitQueued = true; requestAnimationFrame(fitWork); } };
  if (typeof ResizeObserver === 'function') new ResizeObserver(fitSoon).observe(bar);
  new MutationObserver(fitSoon).observe(bar, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['hidden'] });

  // What the zoomed tab is, in the words of its kind (`workbench.js` `zoomTab`).
  const ZOOMED = { chat: 'Chat', terminal: 'Terminal', agent: 'Conversation', diff: 'Diff', output: 'Output', cua: 'Computer use' };
  function drawZoom() {
    const now = bar.hidden ? null : poly.tabZoom?.level?.() || null;
    zoom.hidden = !now || now.pct === 100;
    if (zoom.hidden) return;
    const what = ZOOMED[now.kind] || 'Tab';
    const key = keyOf('tab.zoom-reset');
    const words = `${now.pct}%`;
    if (zoom.textContent !== words) zoom.replaceChildren(icon('search'), el('span', { class: 'status-words' }, words));
    zoom.title = `${what} zoom ${words}. Click to reset${key ? ` (${key})` : ''}`;
    zoom.setAttribute('aria-label', `${what} zoom ${words}, reset to 100%`);
  }
  let windowPct = 100;
  function drawWindowZoom() {
    windowZoom.hidden = bar.hidden || windowPct === 100;
    if (windowZoom.hidden) return;
    const words = `${windowPct}%`;
    if (windowZoom.textContent !== `Window ${words}`) {
      windowZoom.replaceChildren(icon('search'), el('span', { class: 'status-words' }, `Window ${words}`));
    }
    windowZoom.title = `Window zoom ${words}. Click to reset (⌥⌘0)`;
    windowZoom.setAttribute('aria-label', `Window zoom ${words}, reset to 100%`);
  }
  function applyWindowZoom(value) {
    const pct = Math.round(Number(value));
    if (!Number.isFinite(pct) || pct <= 0) return;
    windowPct = pct;
    drawWindowZoom();
  }
  // The tab the keys zoom follows the focus between panes, which no event of the page's names.
  let zoomFrame = 0;
  const drawZoomSoon = () => { if (!zoomFrame) zoomFrame = requestAnimationFrame(() => { zoomFrame = 0; drawZoom(); }); };
  document.addEventListener('focusin', drawZoomSoon);
  document.addEventListener('pointerdown', drawZoomSoon, true);
  poly.on('tab-zoom', drawZoom);
  poly.on('layout', drawZoomSoon);

  function draw() {
    drawMachine();
    drawGit();
    drawAttention();
    drawPorts();
    drawActivity();
    drawCua();
    watch();
    drawChat();
    drawZoom();
    drawWindowZoom();
  }

  // Event subscriptions — keep git refreshes bounded strictly to chat switch, turn end, and git/index events.
  let portsProject = null;
  poly.on('route', () => {
    const chat = focusedChat();
    lastTurn = { chatId: poly.state.chatId || null, running: chat?.status === 'running' };
    if (bar.hidden) return;
    draw();
    ensureGit(true);
    // A project's ports are read at once when it opens; the chats of one project share its reading.
    if (poly.state.project?.id !== portsProject) { portsProject = poly.state.project?.id || null; readPorts(); }
  });
  // Refresh workspace-wide Activity counts when any chat summary updates, once a frame however many come in it.
  let attentionFrame = 0;
  poly.on('summary', () => {
    if (bar.hidden || attentionFrame) return;
    attentionFrame = requestAnimationFrame(() => { attentionFrame = 0; if (!bar.hidden) drawAttention(); });
  });
  poly.on('chat', () => {
    const chatId = poly.state.chatId || null;
    const chat = focusedChat();
    const running = chat?.status === 'running';
    const ended = lastTurn.chatId === chatId && lastTurn.running && !running;
    lastTurn = { chatId, running };
    if (bar.hidden) return;
    draw();
    if (ended) ensureGit(true);
  });
  // Changes' reading of Git (`final-review/pane.js` `keep`): of the status bar's own folder, it is what the status bar's
  // read would bring (the same `/api/git`, for the same chat), so it is taken as that read; of another folder (a project's
  // other repository chosen in Changes), or failed, the status bar reads its own.
  const trimmed = path => String(path || '').replace(/\\/g, '/').replace(/\/+$/, '');
  poly.on('review', event => {
    if (event?.chat && event.chat !== poly.state.chatId) return;
    lastReviewAt = Date.now();
    if (bar.hidden) return;
    const scope = gitScope();
    const repo = event?.repo;
    if (scope && repo && event.folder && trimmed(event.folder) === trimmed(scope.cwd) && (scope.chatId || null) === (event.chat || null)) {
      keepGit(scope, repo);
      drawGit();
      return;
    }
    drawGit();
    if (scope) fetchGit(scope, { force: true });
  });
  poly.on('index', () => {
    if (bar.hidden) return;
    const scope = gitScope();
    if (scope) {
      const cached = gitCache.get(scope.key);
      const branchNow = scope.checkout?.branch || null;
      if (branchNow && cached?.branch && branchNow !== cached.branch) {
        cached.branch = branchNow;
        fetchGit(scope, { force: true });
      } else if (!cached?.fetchedAt) {
        fetchGit(scope, { force: false });
      }
    }
    draw();
  });
  poly.on('worktree', () => {
    if (bar.hidden) return;
    draw();
    ensureGit(true);
  });
  poly.on('connection', () => {
    if (bar.hidden) return;
    draw();
    ensureGit(false);
  });
  for (const type of ['usage', 'agents', 'tabs', 'layout', 'models', 'settings']) {
    poly.on(type, () => { if (!bar.hidden) draw(); });
  }
  poly.on('keys', drawSettingsTitle);
  apply();
}
