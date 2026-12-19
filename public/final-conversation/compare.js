// Side-by-side agent output comparisons: Compare… dialog (with native permissions/Plan/Fast parity, shared read-only
// lock, attachments, and running-source notice), split-pane layout placement via Poly's unified `placeTab`
// (`shell.chatTabs.openToSide`), per-pane compare banner with live status/diff summary, group-synced broadcast
// follow-ups in `.composer-footer`, and safe "Keep this one" resolution.
import { closeByOwner, el, icon, poly as page, settingsForHost, shell, tabRecords } from '../core.js';
import { agentMark } from '../marks.js';

const enc = encodeURIComponent;
const SVG_NS = 'http://www.w3.org/2000/svg';
const COMPARE_ICON_PATH = 'M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5zM12 4v16M7 9h2.5M14.5 9H17M7 13h2.5M14.5 13H17';
const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp|bmp|avif|heic|tiff?)$/i;
const DIFF_DEBOUNCE_MS = 400;

let globalMounted = false;
let openingDialog = false;
const banners = new Set();
const groupStatusCache = new Map();
const groupFetches = new Map();
const groupRefetchQueued = new Map();
const resolvingGroups = new Set();
// Group-synced broadcast toggle: ON by default for every active compare group (ChatHub / OpenRouter / LibreChat convention).
const broadcastState = new Map();
const groupDiffTimers = new Map();

function compareIcon() {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'icon icon-compare');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', COMPARE_ICON_PATH);
  svg.append(path);
  return svg;
}

function baseName(path) {
  return String(path || '').replace(/\\/g, '/').split('/').pop() || 'file';
}

function quotePathForPrompt(path) {
  let value = String(path || '');
  if (!/[\s()[\]<>]/.test(value)) return value;
  if (/\s/.test(value) && !value.includes('/') && !value.startsWith('~')) value = `./${value}`;
  const longest = Math.max(0, ...(value.match(/`+/g) || []).map(run => run.length));
  const ticks = '`'.repeat(longest + 1);
  const pad = value.startsWith('`') || value.endsWith('`') || (value.startsWith(' ') && value.endsWith(' ')) ? ' ' : '';
  return `${ticks}${pad}${value}${pad}${ticks}`;
}

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('Could not read file'));
    reader.readAsDataURL(file);
  });
}

function agentsForProject(project) {
  if (project && typeof page.agentsOf === 'function') {
    const list = page.agentsOf(project.id);
    if (Array.isArray(list) && list.length) return list;
    if (project.connection) return [];
  }
  return Array.isArray(page.state.agents) ? page.state.agents : [];
}

function agentNameOf(id, project = null) {
  const list = agentsForProject(project);
  return list.find(item => item.id === id)?.name || ({ claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' }[id] ?? String(id || 'Agent'));
}

function imagelessName(id, project = null) {
  if (!id) return null;
  const info = agentsForProject(project).find(item => item.id === id);
  return info?.prompt?.image === false ? agentNameOf(id, project) : null;
}

function isHostDisconnected(project) {
  const connId = project?.connection || null;
  if (!connId) return false;
  const conn = (page.state.connections || []).find(item => item.id === connId) || null;
  return conn?.state !== 'connected';
}

function hostNameOf(project) {
  const connId = project?.connection || null;
  if (!connId) return '';
  const conn = (page.state.connections || []).find(item => item.id === connId) || null;
  return conn?.name || connId;
}

// An ACP agent other than Antigravity (whose effort and mode are Poly's own fields): its effort, mode and other choices
// are its picks by selector id (`Selection.options`).
function isGenericAcp(id, project = null) {
  return id !== 'antigravity' && agentsForProject(project).find(item => item.id === id)?.kind === 'acp';
}

// Such an agent's Settings defaults for its picks (Settings › Agents, `agentDefaults[agent].options`, over New chats start
// with's where that names it), as a side chat takes them (`side.js` `settingsDefaultFor`); null for none or another agent.
function defaultOptionsFor(id, project = null) {
  if (!isGenericAcp(id, project)) return null;
  const host = settingsForHost(project?.connection || null);
  const options = { ...(host?.start?.agent === id ? host.start.options : null), ...host?.agentDefaults?.[id]?.options };
  return Object.keys(options).length ? options : null;
}
const withOptions = (target, options) => (options ? { ...target, options: { ...options } } : target);
const listed = names => (names.length < 3 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

function cleanModel(model) {
  if (!model) return '';
  const at = String(model).lastIndexOf('@');
  return (at > 0 ? String(model).slice(0, at) : String(model)).trim();
}

function effortOfTarget(target) {
  if (typeof target?.effort === 'string' && target.effort.trim()) return target.effort.trim();
  const opts = target?.options;
  if (!opts || typeof opts !== 'object') return '';
  for (const [key, value] of Object.entries(opts)) {
    if (key === 'mode' || key === 'modes' || typeof value !== 'string' || !value.trim()) continue;
    if (/effort|thought|thinking|reasoning|variant/i.test(key)) return value.trim();
  }
  for (const [key, value] of Object.entries(opts)) {
    if (key === 'mode' || key === 'modes' || typeof value !== 'string' || !value.trim()) continue;
    return value.trim();
  }
  return '';
}

function labelForTarget(target, project = null, disambiguateEffort = false) {
  const name = agentNameOf(target.agent, project);
  const model = cleanModel(target.model);
  const base = model ? `${name} · ${model}` : name;
  if (!disambiguateEffort) return base;
  const effort = effortOfTarget(target);
  return `${base} (${effort || 'default'})`;
}

function labelsForTargets(targets, project = null) {
  const counts = new Map();
  const hasEffort = new Set();
  for (const target of targets) {
    const key = `${target.agent}\0${cleanModel(target.model)}`;
    counts.set(key, (counts.get(key) || 0) + 1);
    if (effortOfTarget(target)) hasEffort.add(key);
  }
  return targets.map(target => {
    const key = `${target.agent}\0${cleanModel(target.model)}`;
    return labelForTarget(target, project, (counts.get(key) || 0) > 1 && hasEffort.has(key));
  });
}

function liveBannerLabel(info, peerStatus) {
  const agentId = info.agent || peerStatus?.agent || 'claude';
  const model = info.model ?? peerStatus?.model ?? null;
  const liveBase = labelForTarget({ agent: agentId, model }, info.project);
  const saved = info.compare?.label || '';
  const hasLiveSelection = Boolean(info.live?.selection || info.live?.turn || peerStatus);
  if (!saved) return liveBase;
  if (!hasLiveSelection) {
    const agentName = agentNameOf(agentId, info.project);
    return saved === agentName || saved.startsWith(`${agentName} · `) || saved.startsWith(`${agentName} (`) ? saved : liveBase;
  }
  if (saved === liveBase) return saved;
  if (saved.startsWith(`${liveBase} (`)) {
    if (!info.live?.selection && !info.live?.turn) return saved;
    const liveEffort = effortOfTarget({ effort: info.effort, options: info.options });
    return `${liveBase} (${liveEffort || 'default'})`;
  }
  return liveBase;
}

function projectForChat(chatId) {
  if (!chatId) return page.state.project || null;
  const summary = shell.chatSummary(chatId);
  if (summary?.project) return shell.projectById(summary.project) || page.state.project || null;
  if (page.state.chat?.id === chatId && page.state.project) return page.state.project;
  return page.state.project || null;
}

// The chat in front: the page's state follows the chat pane that has the focus (`core.js` `focusScope`). A new chat has
// no id and nothing to fork. Never a tab body's `data-chat-id`: Content width writes it (`shell.js` `chatWidthItem`) and
// it stays on the middle's body after that body shows another chat.
function activeChatId() {
  return page.state.chatId || null;
}

function liveChatFor(chatId) {
  if (!chatId) return null;
  for (const entry of banners) {
    if (entry.scopePoly?.state?.chatId === chatId && entry.scopePoly.state.chat?.id === chatId) {
      return entry.scopePoly.state.chat;
    }
  }
  return page.state.chat?.id === chatId ? page.state.chat : null;
}

function composerForChat(chatId) {
  if (chatId) {
    for (const entry of banners) {
      if (entry.scopePoly?.state?.chatId === chatId && entry.scopePoly.composer) {
        return entry.scopePoly.composer;
      }
    }
  }
  if (!chatId || page.state.chatId === chatId) return page.composer || null;
  return null;
}

// Convert composer/dialog attachments (all 4 Poly shapes: engine-saved copy, local path, inline data URL, or text) into
// `CompareImageInput[]` for `/api/compare` and `/api/compare/:group/send`.
async function toCompareImages(items) {
  const out = [];
  for (const item of items || []) {
    if (!item || typeof item.text === 'string' || item.refused) continue;
    if (item.saved && typeof item.saved.then === 'function') {
      await item.saved.catch(() => null);
      if (item.refused) continue;
    }
    if (item.file && item.savedFor) {
      out.push({
        chatId: item.savedFor,
        file: item.file,
        ...(item.path ? { path: item.path } : {}),
        ...(item.name ? { name: item.name } : {}),
      });
    } else if (item.path) {
      out.push({ path: item.path, ...(item.name ? { name: item.name } : {}) });
    } else if (typeof item.url === 'string' && item.url.startsWith('data:')) {
      out.push({ data: item.url, ...(item.name ? { name: item.name } : {}), ...(item.type ? { type: item.type } : {}) });
    }
  }
  return out;
}

function plural(n, singular, many = `${singular}s`) {
  return `${n} ${n === 1 ? singular : many}`;
}

function describeLoserRisk(peer) {
  const parts = [];
  if (peer.running) parts.push('turn running');
  if (typeof peer.dirtyFiles === 'number' && peer.dirtyFiles > 0) parts.push(`${plural(peer.dirtyFiles, 'uncommitted file')}`);
  if (typeof peer.aheadCommits === 'number' && peer.aheadCommits > 0) parts.push(`${plural(peer.aheadCommits, 'new commit')}`);
  if (peer.hasUnreviewedWork && (peer.dirtyFiles === null || peer.aheadCommits === null)) {
    parts.push('git status unavailable');
  }
  return parts.length ? parts.join(' · ') : 'clean';
}

// ---- Shared Compare Group Status & Broadcast Sync -------------------------------------------------------------------

function isBroadcastOn(group) {
  if (!group) return false;
  return broadcastState.has(group) ? broadcastState.get(group) : true;
}

function setGroupBroadcast(group, on) {
  if (!group) return;
  broadcastState.set(group, Boolean(on));
  notifyBanners(group);
}

function activePeerIds(compare) {
  const raw = Array.isArray(compare?.peers) ? compare.peers : [];
  const cachedPeers = compare?.group ? (groupStatusCache.get(compare.group)?.data?.peers || []) : [];
  const out = [];
  for (const id of raw) {
    const summary = shell.chatSummary(id);
    if (summary) {
      if (!summary.archived) out.push(id);
    } else {
      const cached = cachedPeers.find(p => p.id === id);
      if (cached && !cached.archived) out.push(id);
    }
  }
  return out;
}

function peerAgentId(peerId, group) {
  for (const entry of banners) {
    if (entry.scopePoly?.state?.chatId === peerId) {
      const live = entry.scopePoly.state.chat;
      const agent = live?.turn?.agent ?? live?.selection?.agent ?? null;
      if (agent) return agent;
    }
  }
  const summary = shell.chatSummary(peerId);
  if (summary?.agent) return summary.agent;
  const cached = group ? groupStatusCache.get(group)?.data?.peers?.find(p => p.id === peerId) : null;
  return cached?.agent || null;
}

function imagelessPeersFor(info) {
  if (!info?.compare) return [];
  const peers = activePeerIds(info.compare);
  const names = new Set();
  for (const peerId of peers) {
    const agent = peerId === info.id ? (info.agent || peerAgentId(peerId, info.compare.group)) : peerAgentId(peerId, info.compare.group);
    const blocked = imagelessName(agent, info.project);
    if (blocked) names.add(blocked);
  }
  return [...names];
}

function notifyBanners(group = null) {
  for (const banner of banners) {
    if (!group || banner.group() === group) banner.draw();
  }
}

function scheduleGroupDiffRefresh(group, connection = null) {
  if (!group) return;
  const prev = groupDiffTimers.get(group);
  if (prev) clearTimeout(prev);
  groupDiffTimers.set(group, setTimeout(() => {
    groupDiffTimers.delete(group);
    void refreshGroupStatus(group, connection, true);
  }, DIFF_DEBOUNCE_MS));
}

function refreshGroupStatus(group, connection = null, force = false) {
  if (!group) return Promise.resolve(null);
  const cached = groupStatusCache.get(group);
  if (!force && cached && Date.now() - cached.at < 1500) return Promise.resolve(cached.data);
  if (groupFetches.has(group)) {
    if (force) groupRefetchQueued.set(group, connection);
    return groupFetches.get(group);
  }
  const query = connection ? `?connection=${enc(connection)}` : '';
  const pending = page.get(`/api/compare/${enc(group)}${query}`)
    .then(data => {
      groupStatusCache.set(group, { data, at: Date.now() });
      notifyBanners(group);
      return data;
    })
    .catch(() => null)
    .finally(() => {
      groupFetches.delete(group);
      if (groupRefetchQueued.has(group)) {
        const nextConnection = groupRefetchQueued.get(group);
        groupRefetchQueued.delete(group);
        void refreshGroupStatus(group, nextConnection, true);
      }
    });
  groupFetches.set(group, pending);
  return pending;
}

// ---- Side-by-side Split Placement (via unified `placeTab` / `openToSide`) -------------------------------------------

export async function openCompareLayout(chatIds, { group = null, connection = null } = {}) {
  const ids = (chatIds || []).filter(Boolean);
  if (!ids.length) return;
  await shell.readProjects();

  // If the right panel crowds a multi-pane compare, collapse it first so split panes keep full readability.
  const panesEl = document.getElementById('panes');
  const needed = ids.length * 320 + 24;
  if (panesEl && panesEl.clientWidth < needed && shell.panelParts?.right?.api?.isOpen?.()) {
    shell.panelParts.right.api.toggle();
  }

  await page.openChat(ids[0]);
  await new Promise(resolve => requestAnimationFrame(resolve));

  const gridWidth = Math.max(640, document.getElementById('panes')?.clientWidth || 1000);
  // Placing peer i (1..N-1) at the root's right edge with size `gridWidth / (i + 1)` yields exact 1/N equal splits
  // (50/50 for 2-way, 33/33/33 for 3-way) through `placeTab` + `placeNode` share persistence.
  for (let i = 1; i < ids.length; i += 1) {
    const slotWidth = Math.max(320, Math.round(gridWidth / (i + 1)));
    shell.chatTabs.openToSide(ids[i], {
      side: 'right',
      focus: false,
      target: { type: 'root', side: 'right', size: slotWidth },
    });
  }
  if (group) void refreshGroupStatus(group, connection, true);
}

// ---- Resolution ("Keep this one") with Safe Dirty-Worktree Confirmation ---------------------------------------------

async function confirmDirtyResolution(result, winnerLabel) {
  let chosenDisposition = 'archive';
  const rows = (result.riskyLosers || result.losers || []).map(peer => el('div', { class: 'compare-confirm-row' },
    el('span', { class: 'compare-confirm-name' }, peer.label || peer.title || agentNameOf(peer.agent)),
    el('span', { class: 'compare-confirm-detail' }, describeLoserRisk(peer)),
  ));
  const note = el('p', { class: 'compare-confirm-note' },
    'Archived chats keep their transcript in History, and removed worktrees are snapshotted in Git and moved to Trash.');
  const keepAllBtn = el('button', {
    type: 'button',
    class: 'btn',
    onclick: event => {
      chosenDisposition = 'keep-all';
      const form = event.currentTarget.closest('form');
      const primary = form?.querySelector('button[type="submit"]');
      if (form && primary) form.requestSubmit(primary);
    },
  }, 'Keep all chats');

  return shell.dialog({
    title: 'Discard unreviewed work in other panes?',
    className: 'dialog-wide',
    body: [
      el('p', { class: 'dialog-body' }, `Keeping ${winnerLabel} will stop and archive the other comparison chats:`),
      el('div', { class: 'compare-confirm-list' }, ...rows),
      note,
    ],
    extra: [keepAllBtn],
    submit: 'Keep winner & archive others',
    danger: true,
    onSubmit: () => {
      const disposition = chosenDisposition;
      chosenDisposition = 'archive';
      return disposition;
    },
  });
}

async function resolveCompare(group, winnerId, { disposition = 'archive', connection = null, winnerLabel = 'this chat', peers = null } = {}) {
  if (!group || resolvingGroups.has(group)) return false;
  resolvingGroups.add(group);
  notifyBanners(group);
  try {
    const query = connection ? `?connection=${enc(connection)}` : '';
    let effectiveDisposition = disposition;
    let confirmedArchive = false;

    if (effectiveDisposition === 'archive') {
      // Read live group status before settling any loser editors so cancelling or choosing "Keep all chats"
      // on dirty/running worktrees never touches or discards unsaved editor tabs.
      const status = await page.get(`/api/compare/${enc(group)}${query}`);
      groupStatusCache.set(group, { data: status, at: Date.now() });
      notifyBanners(group);
      const activeLosers = (status?.peers || []).filter(peer => peer.id !== winnerId && !peer.archived);
      const riskyLosers = activeLosers.filter(peer => peer.running || peer.hasUnreviewedWork);
      if (riskyLosers.length > 0) {
        const choice = await confirmDirtyResolution({ losers: activeLosers, riskyLosers }, winnerLabel);
        if (!choice) return false;
        effectiveDisposition = choice;
        if (choice === 'archive') confirmedArchive = true;
      }
      if (effectiveDisposition === 'archive' && typeof shell.chatTabs?.settleUnsaved === 'function') {
        const knownPeers = [
          ...activeLosers.map(peer => peer.id),
          ...(Array.isArray(peers) ? peers : []),
          ...(shell.chatSummary(winnerId)?.compare?.peers || []),
        ];
        const loserIds = [...new Set(knownPeers)].filter(id => id && id !== winnerId && !shell.chatSummary(id)?.archived);
        if (loserIds.length && !(await shell.chatTabs.settleUnsaved(loserIds))) return false;
      }
    }

    let res = await page.post(`/api/compare/${enc(group)}/resolve${query}`, {
      winnerId,
      disposition: effectiveDisposition,
      ...(confirmedArchive || effectiveDisposition === 'keep-all' ? { force: true } : {}),
    });
    // Fallback if a peer became dirty or started running between status read and resolve (e.g. saved in settleUnsaved).
    if (res?.needsConfirm) {
      const choice = await confirmDirtyResolution(res, winnerLabel);
      if (!choice) return false;
      effectiveDisposition = choice;
      res = await page.post(`/api/compare/${enc(group)}/resolve${query}`, {
        winnerId,
        disposition: effectiveDisposition,
        force: true,
      });
    }
    if (!res?.resolved) return false;

    groupStatusCache.delete(group);
    groupRefetchQueued.delete(group);
    broadcastState.delete(group);
    const pendingDiff = groupDiffTimers.get(group);
    if (pendingDiff) { clearTimeout(pendingDiff); groupDiffTimers.delete(group); }
    const closedIds = Array.isArray(res.closedIds) ? res.closedIds : [];
    for (const id of closedIds) {
      if (tabRecords.has(`chat:${id}`)) await closeByOwner(`chat:${id}`);
    }
    // Detach a side-pane winner without prompting on its unsaved editors so `openChat(winnerId)` promotes it into
    // `scopes[0]` while `final-files/pane.js` carries its unsaved buffers and untitled docs across scopes.
    if (closedIds.length > 0 && tabRecords.has(`chat:${winnerId}`)) {
      shell.chatTabs.detachForPromote(winnerId);
    }

    await shell.readProjects();
    if (closedIds.length > 0 || page.state.chatId === winnerId) {
      await page.openChat(winnerId);
    }
    notifyBanners();
    const warnings = Array.isArray(res.warnings) ? res.warnings.filter(Boolean) : [];
    if (warnings.length) {
      page.ui.toast(`Kept ${winnerLabel} · ${warnings.join('; ')}`, { error: true });
    } else {
      page.ui.toast(effectiveDisposition === 'keep-all' || !closedIds.length ? 'Compare ended · all chats kept' : `Kept ${winnerLabel}`);
    }
    return true;
  } finally {
    resolvingGroups.delete(group);
    notifyBanners(group);
  }
}

// ---- Compare Setup Dialog -------------------------------------------------------------------------------------------

// The first slot is the chat's own pick; a new chat's (no id) is the pick in its box (`boxSelection`, the model menu's).
function defaultTargetsFor(project, sourceChatId, boxSelection = null) {
  const host = settingsForHost(project?.connection || null);
  const order = host?.order || ['claude', 'codex'];
  const hidden = new Set(host?.hidden || []);
  const installed = agentsForProject(project).filter(item => item.installed && !hidden.has(item.id));
  const rank = id => (order.includes(id) ? order.indexOf(id) : order.length);
  const sorted = [...installed].sort((a, b) => rank(a.id) - rank(b.id));
  const fallback = sorted.length ? sorted.map(item => item.id) : ['claude', 'codex'];

  const activeSel = liveChatFor(sourceChatId)?.selection || (sourceChatId ? null : boxSelection) || null;
  const firstAgent = activeSel?.agent || host?.start?.agent || fallback[0] || 'claude';
  const firstGeneric = isGenericAcp(firstAgent, project);
  // An ACP agent's picks come as its model and effort do: the chat's, else its Settings defaults.
  const ownOptions = activeSel?.options && Object.keys(activeSel.options).length && firstGeneric ? activeSel.options : null;
  const first = withOptions({
    agent: firstAgent,
    model: activeSel?.model ?? (host?.start?.agent === firstAgent ? host.start.model : null) ?? null,
    effort: activeSel?.effort ?? (host?.start?.agent === firstAgent ? host.start.effort : null) ?? null,
    speed: activeSel?.speed ?? null,
    ...(firstGeneric
      ? (activeSel?.approval === 'full' ? { approval: 'full' } : {})
      : { approval: activeSel?.approval || 'cli', ...(activeSel?.plan ? { plan: true } : {}) }),
  }, ownOptions || defaultOptionsFor(firstAgent, project));
  const secondAgent = fallback.find(id => id !== firstAgent) || firstAgent;
  const secondGeneric = isGenericAcp(secondAgent, project);
  const secondDef = host?.agentDefaults?.[secondAgent];
  const second = withOptions({
    agent: secondAgent,
    model: secondDef?.model ?? null,
    effort: secondDef?.effort ?? null,
    speed: null,
    ...(secondGeneric ? {} : { approval: 'cli' }),
  }, defaultOptionsFor(secondAgent, project));
  return { targets: [first, second], orderedAgents: fallback, agentDefaults: host?.agentDefaults || {} };
}

export async function openCompareDialog(options = {}) {
  if (openingDialog) return false;
  const opts = options && typeof options === 'object' ? options : {};
  // A caller's own chat, or `chatId: null` for its new chat (the chat box's model menu, with the box's pick as
  // `selection`); without one, the chat in front.
  const sourceChatId = typeof opts.chatId === 'string' ? opts.chatId : Object.hasOwn(opts, 'chatId') ? null : activeChatId();
  const project = projectForChat(sourceChatId);
  if (!project) {
    page.ui.toast('Open a project to compare agents.');
    return false;
  }
  const connection = project.connection || null;
  if (isHostDisconnected(project)) {
    page.ui.toast(`${hostNameOf(project)} is disconnected.`);
    return false;
  }

  // Export draft text + cloned attachments from the owning pane's composer (never DOM-order querySelector, never mutating live attachments).
  const sourceComposer = composerForChat(sourceChatId);
  const explicitPrompt = typeof opts.prompt === 'string' && opts.prompt.trim() ? opts.prompt.trim() : '';
  const draftSnapshot = !explicitPrompt && typeof sourceComposer?.exportDraft === 'function' ? sourceComposer.exportDraft() : null;
  const initialPrompt = explicitPrompt || draftSnapshot?.text || '';
  const dialogAttachments = draftSnapshot ? draftSnapshot.attachments.map(item => ({ ...item })) : [];

  const sourceLive = liveChatFor(sourceChatId);
  const sourceSummary = sourceChatId ? shell.chatSummary(sourceChatId) : null;
  const sourceRunning = (sourceLive?.status ?? sourceSummary?.status) === 'running';
  const activeSel = sourceLive?.selection || null;
  const sourceAgent = activeSel?.agent || null;
  const sourceOptions = activeSel?.options && Object.keys(activeSel.options).length && isGenericAcp(sourceAgent, project)
    ? { ...activeSel.options }
    : null;

  openingDialog = true;
  try {
    const [worktreeStart, branchPoints] = await Promise.all([
      project.standalone
        ? Promise.resolve({ available: false, repository: null })
        : page.get(`/api/projects/${enc(project.id)}/worktree`).catch(() => ({ available: false, repository: null })),
      sourceChatId
        ? page.post(`/api/chats/${enc(sourceChatId)}/branch-points`, {}).catch(() => [])
        : Promise.resolve([]),
    ]);

    const worktreeAvailable = Boolean(!project.standalone && worktreeStart?.available);
    const hasHistory = Array.isArray(branchPoints) && branchPoints.length > 0;
    const latestPoint = hasHistory ? branchPoints[branchPoints.length - 1] : null;
    const pickedPoint = opts.turn && hasHistory ? branchPoints.find(p => p.turn === opts.turn) || latestPoint : latestPoint;

    // A new chat's first agent is the one picked in its box: the caller's (`selection`), else the box in focus (⌥⌘C,
    // the header button), as the model menu's Compare names it.
    const boxSelection = sourceChatId ? null : opts.selection && typeof opts.selection === 'object' ? opts.selection : sourceComposer?.pick?.() || null;
    const { targets: initialTargets, orderedAgents, agentDefaults } = defaultTargetsFor(project, sourceChatId, boxSelection);
    const slots = initialTargets.map(target => ({ value: { ...target }, control: null }));

    let contextMode = hasHistory ? 'fork' : 'fresh';
    let isolationMode = worktreeAvailable ? 'worktree' : 'shared';
    let submitBtn = null;

    const slotsHost = el('div', { class: 'compare-slots' });
    const addBtn = el('button', { type: 'button', class: 'compare-add-btn', onclick: () => addSlot() }, icon('plus'), 'Add 3rd agent');
    const imagelessNotice = el('div', { class: 'compare-notice', role: 'status', hidden: true });
    const promptHint = el('span', { class: 'compare-prompt-hint' }, 'Paste or drop images · ⌘⏎ to compare');

    function disposeControls() {
      for (const slot of slots) {
        slot.control?.dispose?.();
        slot.control = null;
      }
    }

    function imagelessDialogWarning() {
      if (!dialogAttachments.some(item => typeof item.text !== 'string')) return '';
      const bad = [];
      slots.forEach((slot, idx) => {
        const name = imagelessName(slot.value.agent, project);
        if (name) bad.push({ name, index: idx + 1 });
      });
      if (!bad.length) return '';
      if (bad.length === 1) {
        return `${bad[0].name} doesn’t accept images — remove the image or swap agent ${bad[0].index} before comparing.`;
      }
      const unique = [...new Set(bad.map(item => item.name))];
      return `${listed(unique)} ${unique.length === 1 ? 'doesn’t' : 'don’t'} accept images — remove the image or swap those agents before comparing.`;
    }

    function syncPromptHint() {
      const counts = new Map();
      const effortsByKey = new Map();
      for (const slot of slots) {
        const key = `${slot.value.agent}\0${cleanModel(slot.value.model)}`;
        counts.set(key, (counts.get(key) || 0) + 1);
        const eff = effortOfTarget(slot.value) || 'default';
        if (!effortsByKey.has(key)) effortsByKey.set(key, []);
        effortsByKey.get(key).push(eff);
      }
      for (const [key, count] of counts) {
        if (count > 1) {
          const effs = effortsByKey.get(key);
          if (effs.some(item => item !== 'default')) {
            promptHint.textContent = `${count} agents differentiated as ${effs.map(item => `(${item})`).join(' / ')}`;
            return;
          }
        }
      }
      promptHint.textContent = 'Paste or drop images · ⌘⏎ to compare';
    }

    function syncDialogWarnings() {
      const warning = imagelessDialogWarning();
      imagelessNotice.textContent = warning;
      imagelessNotice.hidden = !warning;
      if (submitBtn) submitBtn.disabled = Boolean(warning);
    }

    function syncSharedUi() {
      const isShared = isolationMode === 'shared';
      slotsHost.classList.toggle('compare-mode-shared', isShared);
      for (const slot of slots) slot.control?.setReadOnly?.(isShared);
    }

    function renderSlots() {
      disposeControls();
      slotsHost.replaceChildren(...slots.map((slot, idx) => {
        const pickerHost = el('div', { class: 'compare-slot-picker' });
        const removeBtn = slots.length > 2
          ? el('button', {
            type: 'button',
            class: 'icon-btn compare-slot-remove',
            title: 'Remove agent',
            'aria-label': `Remove agent ${idx + 1}`,
            onclick: () => {
              slots.splice(idx, 1);
              renderSlots();
            },
          }, icon('close'))
          : null;
        const row = el('div', { class: 'compare-slot' },
          el('span', { class: 'compare-slot-badge' }, String(idx + 1)),
          pickerHost,
          ...(removeBtn ? [removeBtn] : []),
        );
        if (typeof page.models?.control === 'function') {
          slot.control = page.models.control(pickerHost, {
            value: slot.value,
            connection,
            projectId: project.id,
            acpOptions: true,
            modes: true,
            nativeModes: true,
            speed: true,
            full: true,
            readOnly: isolationMode === 'shared',
            onChange: next => {
              const switched = next.agent !== slot.value.agent;
              const seeded = switched && page.store.get('switch-defaults', 'settings') !== 'cli' ? defaultOptionsFor(next.agent, project) : null;
              const nextVal = withOptions({
                ...next,
                ...(switched && !isGenericAcp(next.agent, project) ? { approval: 'cli' } : {}),
              }, seeded);
              if (switched) delete nextVal.plan;
              slot.value = nextVal;
              if (switched && (seeded || !isGenericAcp(next.agent, project))) slot.control?.set(slot.value);
              syncShared();
              syncDialogWarnings();
              syncPromptHint();
            },
          });
        } else {
          pickerHost.textContent = agentNameOf(slot.value.agent, project);
        }
        return row;
      }));
      addBtn.hidden = slots.length >= 3;
      syncShared();
      syncSharedUi();
      syncDialogWarnings();
      syncPromptHint();
    }

    function addSlot() {
      if (slots.length >= 3) return;
      const used = new Set(slots.map(s => s.value.agent));
      const nextAgent = orderedAgents.find(id => !used.has(id)) || orderedAgents[0] || 'claude';
      const def = agentDefaults?.[nextAgent];
      const generic = isGenericAcp(nextAgent, project);
      slots.push({
        value: withOptions({
          agent: nextAgent,
          model: def?.model ?? null,
          effort: def?.effort ?? null,
          speed: null,
          ...(generic ? {} : { approval: 'cli' }),
        }, defaultOptionsFor(nextAgent, project)),
        control: null,
      });
      renderSlots();
    }

    // Optional context toggle (Fork vs Fresh) shown only when starting from a chat with history.
    const contextRadios = [];
    let contextField = null;
    const runningNotice = hasHistory && sourceRunning
      ? el('div', { class: 'compare-notice', role: 'status' }, 'Source chat is still running — will fork from the last completed reply.')
      : null;
    const carryInput = el('input', { type: 'checkbox' });
    const carryRow = el('label', { class: 'pick-row compare-carry-row', title: 'Copy uncommitted edits from the project folder into each new worktree' },
      carryInput, el('span', { class: 'pick-name' }, 'Carry uncommitted local changes'));

    function syncCarryVisibility() {
      carryRow.hidden = !(isolationMode === 'worktree' && contextMode === 'fresh' && worktreeAvailable);
      if (runningNotice) runningNotice.hidden = contextMode !== 'fork';
    }

    if (hasHistory) {
      const makeCtx = (value, title, detail) => {
        const radio = el('input', {
          type: 'radio',
          name: 'compare-context',
          value,
          checked: contextMode === value,
          onchange: () => {
            contextMode = value;
            for (const item of contextRadios) item.card.classList.toggle('is-selected', item.value === contextMode);
            syncCarryVisibility();
          },
        });
        const card = el('label', { class: `compare-mode-card${contextMode === value ? ' is-selected' : ''}`, title: detail },
          radio,
          el('span', { class: 'compare-mode-copy' },
            el('span', { class: 'compare-mode-title' }, title),
            el('span', { class: 'compare-mode-desc' }, detail),
          ),
        );
        contextRadios.push({ value, card });
        return card;
      };
      const snippet = pickedPoint?.text ? `From “${pickedPoint.text.slice(0, 48).replace(/\s+/g, ' ')}”` : 'Branches from latest reply';
      contextField = el('div', { class: 'field' },
        el('span', null, 'Start from'),
        el('div', { class: 'compare-mode-grid', role: 'radiogroup', 'aria-label': 'Start from' },
          makeCtx('fork', 'Fork this chat', snippet),
          makeCtx('fresh', 'Fresh chat', 'Clean context in this project'),
        ),
        ...(runningNotice ? [runningNotice] : []),
      );
    }

    // Workspace isolation selector (Isolated worktrees vs Shared folder).
    const modeRadios = [];
    const chooseMode = value => {
      isolationMode = value;
      for (const item of modeRadios) {
        item.radio.checked = item.value === isolationMode;
        item.card.classList.toggle('is-selected', item.value === isolationMode);
      }
      syncCarryVisibility();
      syncSharedUi();
    };
    const makeMode = (value, title, desc, disabled, tooltip) => {
      const radio = el('input', {
        type: 'radio',
        name: 'compare-mode',
        value,
        checked: isolationMode === value,
        disabled,
        onchange: () => chooseMode(value),
      });
      const words = el('span', { class: 'compare-mode-desc' }, desc);
      const card = el('label', {
        class: `compare-mode-card${isolationMode === value ? ' is-selected' : ''}${disabled ? ' is-disabled' : ''}`,
        title: tooltip,
      },
        radio,
        el('span', { class: 'compare-mode-copy' },
          el('span', { class: 'compare-mode-title' }, title),
          words,
        ),
      );
      modeRadios.push({ value, card, radio, words, desc, tooltip });
      return card;
    };
    // Shared folder runs each agent read-only, which Poly keeps only where the agent has a read-only mode: Claude Code's
    // and Codex's own, Antigravity's plan mode (`src/acp.ts` `antigravityModeFor`), another ACP agent's `AgentInfo.modes.read`.
    // With an agent chosen that has none, the choice is off and names it, so that Shared never promises what an agent would
    // not keep; an isolated worktree, where there is one, is chosen instead.
    const readsOnly = id => id === 'claude' || id === 'codex' || id === 'antigravity'
      || Boolean(agentsForProject(project).find(item => item.id === id)?.modes?.read);
    const unshared = () => {
      const lacking = [...new Set(slots.map(slot => slot.value.agent).filter(id => !readsOnly(id)))];
      return lacking.length ? `${listed(lacking.map(id => agentNameOf(id, project)))} ${lacking.length === 1 ? 'has' : 'have'} no read-only mode` : '';
    };
    function syncShared() {
      const shared = modeRadios.find(item => item.value === 'shared');
      if (!shared) return;
      const reason = unshared();
      shared.radio.disabled = Boolean(reason);
      shared.card.classList.toggle('is-disabled', Boolean(reason));
      shared.words.textContent = reason || shared.desc;
      shared.card.title = reason || shared.tooltip;
      if (reason && isolationMode === 'shared' && worktreeAvailable) chooseMode('worktree');
      syncSharedUi();
    }
    const modeField = el('div', { class: 'field' },
      el('span', null, 'Workspace isolation'),
      el('div', { class: 'compare-mode-grid', role: 'radiogroup', 'aria-label': 'Workspace isolation' },
        makeMode(
          'worktree',
          'Isolated worktrees',
          worktreeAvailable ? 'Dedicated worktree per agent' : 'Needs a Git repo with a commit',
          !worktreeAvailable,
          worktreeAvailable
            ? 'Creates a separate Git worktree per agent so parallel edits never collide'
            : 'Isolated worktrees require a Git repository with at least one commit',
        ),
        makeMode(
          'shared',
          'Shared folder',
          'Read-only / Q&A in this folder',
          false,
          'Shares the current folder in Read only mode for safe parallel Q&A and planning',
        ),
      ),
      carryRow,
    );
    syncCarryVisibility();
    syncShared();

    // Prompt box with attachments strip, `+ Attach`, paste, and drag-drop image support.
    const attachStrip = el('div', { class: 'compare-attachments', hidden: true });
    const promptInput = el('textarea', {
      class: 'compare-prompt',
      rows: 3,
      placeholder: 'Prompt to send to all selected agents simultaneously…',
      'aria-label': 'Comparison prompt',
    });
    promptInput.value = initialPrompt;

    function drawDialogAttachments() {
      attachStrip.hidden = !dialogAttachments.length;
      attachStrip.replaceChildren(...dialogAttachments.map(item => {
        const isText = typeof item.text === 'string';
        const removeBtn = el('button', {
          type: 'button',
          class: 'compare-attach-remove',
          title: `Remove ${item.name || 'attachment'}`,
          'aria-label': `Remove ${item.name || 'attachment'}`,
          onclick: () => {
            const idx = dialogAttachments.indexOf(item);
            if (idx >= 0) dialogAttachments.splice(idx, 1);
            drawDialogAttachments();
            syncDialogWarnings();
          },
        }, icon('close'));
        if (isText) {
          return el('div', { class: 'compare-attach-pill', title: item.name || 'Text attachment' },
            el('span', { class: 'compare-attach-label' }, item.name || 'Pasted text.txt'),
            removeBtn,
          );
        }
        const tile = el('div', { class: 'compare-attach-thumb', title: item.path || item.name || 'Image' });
        if (item.url) {
          const img = el('img', { src: item.url, alt: item.name || 'Attached image' });
          tile.append(img);
        } else {
          tile.append(el('span', { class: 'compare-attach-fallback' }, item.name || 'IMG'));
          if (item.path && typeof page.app?.thumbnail === 'function') {
            Promise.resolve(page.app.thumbnail(item.path)).then(url => {
              if (url && !item.url && dialogAttachments.includes(item)) {
                item.url = url;
                drawDialogAttachments();
              }
            }, () => {});
          }
        }
        tile.append(removeBtn);
        return tile;
      }));
      syncDialogWarnings();
    }

    async function addImageFiles(files) {
      for (const file of files || []) {
        if (!file || !file.type?.startsWith('image/')) continue;
        try {
          const url = await readAsDataUrl(file);
          dialogAttachments.push({ name: file.name || 'image.png', type: file.type || '', url });
        } catch (error) {
          page.ui.toast(error?.message || `Could not read ${file.name || 'image'}.`, { error: true });
        }
      }
      drawDialogAttachments();
    }

    function insertPromptText(addition) {
      const value = promptInput.value;
      const start = promptInput.selectionStart ?? value.length;
      const end = promptInput.selectionEnd ?? value.length;
      const prefix = start > 0 && !/\s$/.test(value.slice(0, start)) ? ' ' : '';
      const suffix = end < value.length && !/^\s/.test(value.slice(end)) ? ' ' : '';
      promptInput.value = `${value.slice(0, start)}${prefix}${addition}${suffix}${value.slice(end)}`;
      const caret = start + prefix.length + addition.length;
      promptInput.setSelectionRange(caret, caret);
    }

    async function addPathsToDialog(paths, dropped = []) {
      const list = (paths || []).filter(Boolean);
      if (!list.length) return;
      let refused = [];
      try { refused = (await page.post('/api/files/refused', { paths: list }))?.refused || []; }
      catch (error) { page.ui.toast(error?.message || 'Could not attach files.', { error: true }); return; }
      if (refused.length) page.ui.toast(`${refused.map(baseName).join(', ')} can't be attached`, { error: true });
      const taken = list.filter(item => !refused.includes(item));
      const inserted = [];
      const onMac = [];
      for (const path of taken) {
        const file = dropped.find(item => item.name === baseName(path));
        const isImg = file ? file.type?.startsWith('image/') : IMAGE_FILE.test(path);
        if (!isImg) {
          if (connection) onMac.push(path);
          else inserted.push(path);
          continue;
        }
        const item = { name: baseName(path), path, url: '' };
        dialogAttachments.push(item);
        if (file) {
          readAsDataUrl(file).then(url => {
            if (url && dialogAttachments.includes(item)) { item.url = url; drawDialogAttachments(); }
          }, () => {});
        } else if (typeof page.app?.thumbnail === 'function') {
          Promise.resolve(page.app.thumbnail(path)).then(url => {
            if (url && !item.url && dialogAttachments.includes(item)) { item.url = url; drawDialogAttachments(); }
          }, () => {});
        }
      }
      if (onMac.length) {
        try {
          const there = (await page.post(`/api/connections/${enc(connection)}/upload`, { paths: onMac }))?.paths || [];
          inserted.push(...there);
        } catch (error) {
          page.ui.toast(`${onMac.map(baseName).join(', ')} couldn't be copied to the chat's machine. ${error?.message || ''}`.trim(), { error: true });
        }
      }
      if (!promptInput.isConnected) return;
      if (inserted.length) insertPromptText(inserted.map(quotePathForPrompt).join(' '));
      drawDialogAttachments();
    }

    const fileInput = el('input', {
      type: 'file',
      accept: 'image/*',
      multiple: true,
      hidden: true,
      onchange: () => {
        const picked = [...(fileInput.files || [])];
        fileInput.value = '';
        if (picked.length) void addImageFiles(picked);
      },
    });
    const attachBtn = el('button', {
      type: 'button',
      class: 'compare-attach-btn',
      title: 'Attach images',
      onclick: async () => {
        if (typeof page.app?.pickFiles === 'function') {
          try {
            const paths = (await page.app.pickFiles()) || [];
            if (paths.length) await addPathsToDialog(paths);
          } catch (error) {
            page.ui.toast(error?.message || 'Could not pick files.', { error: true });
          }
          return;
        }
        fileInput.click();
      },
    }, icon('plus'), 'Attach');

    promptInput.addEventListener('paste', event => {
      const text = event.clipboardData?.getData('text/plain') || '';
      if (text && new TextEncoder().encode(text).byteLength >= 32 * 1024) {
        event.preventDefault();
        dialogAttachments.push({ name: 'Pasted text.txt', text });
        drawDialogAttachments();
        return;
      }
      const pasted = [...(event.clipboardData?.files || [])];
      if (pasted.some(file => !file.type?.startsWith('image/')) && typeof page.app?.pastedPaths === 'function') {
        event.preventDefault();
        Promise.resolve(page.app.pastedPaths()).then(paths => {
          if (paths?.length) void addPathsToDialog(paths, pasted);
        }, () => {});
        return;
      }
      const images = pasted.filter(file => file.type?.startsWith('image/'));
      if (!images.length) return;
      if (!text) event.preventDefault();
      void addImageFiles(images);
    });

    const promptBox = el('div', { class: 'compare-prompt-box' },
      attachStrip,
      promptInput,
      el('div', { class: 'compare-prompt-bar' }, attachBtn, promptHint),
      fileInput,
    );
    for (const type of ['dragenter', 'dragover']) promptBox.addEventListener(type, event => {
      if (![...(event.dataTransfer?.types || [])].includes('Files')) return;
      event.preventDefault();
      promptBox.classList.add('dropping');
    });
    promptBox.addEventListener('dragleave', event => {
      if (!promptBox.contains(event.relatedTarget)) promptBox.classList.remove('dropping');
    });
    promptBox.addEventListener('drop', event => {
      if (![...(event.dataTransfer?.types || [])].includes('Files')) return;
      event.preventDefault();
      event.stopPropagation();
      promptBox.classList.remove('dropping');
      const dropped = [...(event.dataTransfer?.files || [])];
      if (typeof page.app?.droppedPaths === 'function') {
        Promise.resolve(page.app.droppedPaths()).then(
          paths => (paths?.length ? void addPathsToDialog(paths, dropped) : void addImageFiles(dropped)),
          () => addImageFiles(dropped),
        );
      } else {
        void addImageFiles(dropped);
      }
    });

    drawDialogAttachments();
    const promptField = el('div', { class: 'field' }, el('span', null, 'Prompt'), promptBox, imagelessNotice);

    return await shell.dialog({
      title: 'Compare agents',
      className: 'dialog-wide compare-dialog',
      body: [
        el('div', { class: 'compare-dialog-stack' },
          el('div', { class: 'field' }, el('span', null, 'Agents (2–3)'), slotsHost, addBtn),
          ...(contextField ? [contextField] : []),
          modeField,
          promptField,
        ),
      ],
      submit: 'Compare',
      onOpen: dialogNode => {
        submitBtn = dialogNode?.querySelector('button[type="submit"]') || null;
        renderSlots();
        drawDialogAttachments();
        promptInput.focus();
        promptInput.setSelectionRange(promptInput.value.length, promptInput.value.length);
        promptInput.addEventListener('keydown', event => {
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault();
            if (submitBtn?.disabled) return;
            const form = promptInput.closest('form');
            const primary = form?.querySelector('button[type="submit"]');
            if (form && primary) form.requestSubmit(primary);
          }
        });
      },
      onSubmit: async () => {
        const prompt = [promptInput.value, ...dialogAttachments.filter(item => typeof item.text === 'string').map(item => item.text)]
          .filter(Boolean).join('\n').trim();
        const images = await toCompareImages(dialogAttachments);
        if (!prompt && !images.length) {
          promptInput.focus();
          throw new Error('Enter a prompt or attach an image to send to each agent.');
        }
        const imagelessWarn = imagelessDialogWarning();
        if (imagelessWarn) throw new Error(imagelessWarn);
        // No worktree to be had, and an agent chosen that cannot be kept read-only: said, and nothing is made.
        const reason = isolationMode === 'shared' ? unshared() : '';
        if (reason) throw new Error(`${reason}, so this folder can't be shared read-only. Choose another agent.`);
        const slotLabels = labelsForTargets(slots.map(slot => slot.value), project);
        const targets = slots.map((slot, idx) => {
          const genericAcp = isGenericAcp(slot.value.agent, project);
          let targetOptions = null;
          if (genericAcp) {
            const nextOpts = { ...(slot.value.options || {}) };
            if (isolationMode === 'shared') {
              delete nextOpts.mode;
              delete nextOpts.modes;
            }
            if (contextMode === 'fork' && sourceChatId && slot.value.agent === sourceAgent && sourceOptions) {
              for (const key of Object.keys(sourceOptions)) {
                if (!(key in nextOpts)) nextOpts[key] = null;
              }
            }
            if (Object.keys(nextOpts).length) targetOptions = nextOpts;
          }
          const modeFields = isolationMode === 'shared'
            ? { plan: false }
            : {
              approval: slot.value.approval || 'cli',
              plan: Boolean(slot.value.plan),
            };
          return {
            agent: slot.value.agent,
            model: slot.value.model ?? null,
            effort: slot.value.effort ?? null,
            ...(slot.value.speed ? { speed: slot.value.speed } : {}),
            access: isolationMode === 'shared' ? 'read' : 'edit',
            label: slotLabels[idx],
            // An ACP agent's picks by selector id: its effort, its mode and its other choices.
            ...(targetOptions ? { options: targetOptions } : {}),
            ...modeFields,
          };
        });
        const query = connection ? `?connection=${enc(connection)}` : '';
        const created = await page.post(`/api/compare${query}`, {
          projectId: project.id,
          ...(contextMode === 'fork' && sourceChatId ? { sourceChatId, ...(pickedPoint?.turn ? { turn: pickedPoint.turn } : {}) } : {}),
          targets,
          mode: isolationMode,
          ...(prompt ? { prompt } : {}),
          ...(images.length ? { images } : {}),
          ...(isolationMode === 'worktree' && contextMode === 'fresh' && carryInput.checked ? { carry: true } : {}),
        });
        if (draftSnapshot) sourceComposer?.clearDraftIfMatches?.(draftSnapshot);
        await openCompareLayout(created.chats.map(c => c.id), { group: created.group, connection });
        const failed = Object.entries(created.sends || {}).filter(([, info]) => !info?.ok);
        if (failed.length) {
          const names = failed.map(([id, info]) => {
            const c = created.chats.find(item => item.id === id);
            return `${c?.compare?.label || c?.title || 'Agent'}: ${info.error || 'failed to send'}`;
          }).join('; ');
          page.ui.toast(`Compare started with warnings: ${names}`, { error: true });
        }
        return true;
      },
    }).finally(() => { disposeControls(); });
  } finally {
    openingDialog = false;
  }
}

// ---- Global Entry Points (Header Button, Chat Menu, ⌘K Command) -----------------------------------------------------

function installGlobalEntries() {
  if (globalMounted) return;
  globalMounted = true;

  page.commands.register('chat.compare', {
    title: 'Compare Agents…',
    key: '⌥⌘C',
    run: arg => openCompareDialog(typeof arg === 'object' && arg ? arg : {}),
  });

  // Subtle Compare button in the top-right grid header controls (`.bar-end`), hidden when no project is open.
  const barEnd = document.querySelector('.bar-end');
  if (barEnd && !barEnd.querySelector('.bar-compare')) {
    const compareBtn = el('button', {
      type: 'button',
      class: 'icon-btn bar-compare',
      'aria-label': 'Compare agents',
      onclick: () => openCompareDialog().catch(shell.fail),
    }, compareIcon());
    // Its tooltip names the key in force, as the menus do, again when a shortcut changes.
    const tip = () => { const key = page.commands.keyLabel('chat.compare'); compareBtn.title = key ? `Compare agents… (${key})` : 'Compare agents…'; };
    tip();
    page.on('keys', tip);
    // Shown or hidden only where that changes: the panes measure the window's controls at every such write
    // (`core.js` `watchBar`).
    const syncBarButton = () => { if (compareBtn.hidden !== !page.state.project) compareBtn.hidden = !page.state.project; };
    barEnd.prepend(compareBtn);
    syncBarButton();
    page.on('route', syncBarButton);
    page.on('index', syncBarButton);
  }

  // Add "Compare agents…" to chat menus (chat tab `⋯` and sidebar right-click) via `shell.columns.items`.
  const prevItems = shell.columns.items;
  shell.columns.items = chatId => {
    const base = typeof prevItems === 'function' ? prevItems(chatId) : [];
    const summary = chatId ? shell.chatSummary(chatId) : null;
    if (!summary || summary.sideParent || summary.archived) return base;
    return [
      ...base,
      { label: 'Compare agents…', key: page.commands.keyLabel('chat.compare'), title: 'Run 2–3 agents side by side', run: () => openCompareDialog({ chatId }).catch(shell.fail) },
    ];
  };
}

// ---- Per-Pane Compare Banner & Broadcast Footer ---------------------------------------------------------------------

export function mountCompare(scopePoly, kit = null) {
  installGlobalEntries();
  const column = scopePoly.column;
  if (!column || column.querySelector(':scope > .compare-banner')) return;

  const markHost = el('span', { class: 'compare-banner-mark' });
  const prefixNode = el('span', { class: 'compare-banner-prefix' }, 'Compare · ');
  const nameNode = el('span', { class: 'compare-banner-name' });
  const labelNode = el('span', { class: 'compare-banner-label' }, prefixNode, nameNode);
  const modeBadge = el('span', { class: 'compare-badge' });
  const statusHost = el('span', { class: 'compare-status' });
  const keepFull = el('span', { class: 'compare-keep-full' }, 'Keep this one');
  const keepShort = el('span', { class: 'compare-keep-short' }, 'Keep');
  const keepBusy = el('span', { class: 'compare-keep-busy', hidden: true }, 'Keeping…');
  const keepBtn = el('button', {
    type: 'button',
    class: 'compare-keep-btn',
    'aria-label': 'Keep this one',
    title: 'Keep this chat and archive the other comparison chats',
  }, keepFull, keepShort, keepBusy);
  const moreBtn = el('button', {
    type: 'button',
    class: 'icon-btn compare-more-btn',
    'aria-label': 'Compare actions',
    'aria-haspopup': 'menu',
    title: 'Compare actions',
  }, icon('more'));

  const banner = el('div', { class: 'compare-banner', role: 'region', 'aria-label': 'Agent comparison', hidden: true },
    el('div', { class: 'compare-banner-id' }, markHost, labelNode, modeBadge),
    statusHost,
    el('div', { class: 'compare-banner-actions' }, keepBtn, moreBtn),
  );
  column.prepend(banner);

  // Per-pane broadcast chip mounted into `.composer-footer` once `conversation.js` sets `scopePoly.composer`.
  const imagelessPill = el('span', { class: 'compare-imageless-pill', hidden: true });
  const broadcastFull = el('span', { class: 'compare-broadcast-full' });
  const broadcastShort = el('span', { class: 'compare-broadcast-short' });
  const broadcastBtn = el('button', {
    type: 'button',
    class: 'composer-chip compare-broadcast-chip',
    'aria-pressed': 'true',
  }, compareIcon(), broadcastFull, broadcastShort);
  const footerWrap = el('div', { class: 'compare-broadcast-wrap', hidden: true }, imagelessPill, broadcastBtn);

  let busy = false;
  let lastGroup = null;
  let wasRunning = false;
  let composerAttached = false;
  let composerState = { localOnly: false, localReason: null, hasImages: false, editing: false };
  let lastBroadcastSig = '';

  const syncKeepState = group => {
    const groupBusy = Boolean(group && resolvingGroups.has(group));
    keepBtn.disabled = busy || groupBusy;
    keepFull.hidden = busy;
    keepShort.hidden = busy;
    keepBusy.hidden = !busy;
  };

  const currentChat = () => {
    const id = scopePoly.state.chatId;
    if (!id) return null;
    const live = scopePoly.state.chat && scopePoly.state.chat.id === id ? scopePoly.state.chat : null;
    const summary = shell.chatSummary(id);
    if (!live && !summary) return null;
    return {
      id,
      live,
      summary,
      compare: summary ? (summary.compare ?? null) : (live?.compare ?? null),
      status: live?.status ?? summary?.status ?? 'idle',
      last: summary?.last ?? live?.last?.status ?? null,
      waitingFor: summary?.waitingFor ?? null,
      agent: live?.turn?.agent ?? live?.selection?.agent ?? summary?.agent ?? null,
      model: live?.turn?.model ?? live?.selection?.model ?? null,
      effort: live?.turn?.effort ?? live?.selection?.effort ?? null,
      options: live?.selection?.options ?? null,
      project: scopePoly.state.project || projectForChat(id),
    };
  };

  function broadcastContext(info = currentChat()) {
    if (!info?.compare) return { available: false, count: 0, disconnected: false, on: false, imageless: [] };
    const peers = activePeerIds(info.compare);
    if (peers.length < 2) return { available: false, count: peers.length, disconnected: false, on: false, imageless: [] };
    const disconnected = isHostDisconnected(info.project);
    const on = !disconnected && isBroadcastOn(info.compare.group);
    const imageless = imagelessPeersFor(info);
    return { available: true, count: peers.length, disconnected, on, imageless, group: info.compare.group, connection: info.project?.connection || null };
  }

  function drawBroadcastChip(info = currentChat()) {
    const ctx = broadcastContext(info);
    footerWrap.hidden = !ctx.available;
    if (!ctx.available) {
      imagelessPill.hidden = true;
      return ctx;
    }
    const localOnly = composerState.localOnly;
    const effectiveOn = ctx.on && !localOnly;
    broadcastBtn.disabled = ctx.disconnected;
    broadcastBtn.setAttribute('aria-pressed', String(effectiveOn));
    broadcastBtn.classList.toggle('is-on', effectiveOn);
    broadcastBtn.classList.toggle('is-local-only', ctx.on && localOnly);
    const fullText = ctx.on && localOnly ? 'This pane only' : `Send to all ${ctx.count}`;
    const shortText = ctx.on && localOnly ? 'This pane only' : `All ${ctx.count}`;
    if (broadcastFull.textContent !== fullText) broadcastFull.textContent = fullText;
    if (broadcastShort.textContent !== shortText) broadcastShort.textContent = shortText;
    if (ctx.disconnected) {
      broadcastBtn.title = `${hostNameOf(info.project)} is disconnected`;
    } else if (ctx.on && localOnly) {
      broadcastBtn.title = composerState.localReason || 'Sending to this pane only';
    } else if (ctx.on) {
      broadcastBtn.title = `Enter sends to all ${ctx.count} compare panes · ⇧⌘⏎ sends to this pane only · Click to turn off`;
    } else {
      broadcastBtn.title = `Send to all ${ctx.count} compare panes · ⇧⌘⏎ for one-shot broadcast`;
    }
    broadcastBtn.setAttribute('aria-label', broadcastBtn.title);

    const showImageless = effectiveOn && composerState.hasImages && ctx.imageless.length > 0;
    imagelessPill.hidden = !showImageless;
    if (showImageless) {
      const names = listed(ctx.imageless);
      const pillText = `${names} can’t read images`;
      if (imagelessPill.textContent !== pillText) imagelessPill.textContent = pillText;
      imagelessPill.title = `${names} ${ctx.imageless.length === 1 ? 'doesn’t' : 'don’t'} accept images — remove the image or turn off All ${ctx.count}`;
    }
    return ctx;
  }

  broadcastBtn.addEventListener('click', () => {
    const info = currentChat();
    const ctx = broadcastContext(info);
    if (!ctx.available || ctx.disconnected || !ctx.group) return;
    setGroupBroadcast(ctx.group, !isBroadcastOn(ctx.group));
  });

  function peerDisplayName(chatId, info) {
    const cached = info?.compare?.group ? groupStatusCache.get(info.compare.group)?.data?.peers?.find(p => p.id === chatId) : null;
    const summary = shell.chatSummary(chatId);
    return cached?.label || summary?.compare?.label || summary?.title || agentNameOf(cached?.agent || summary?.agent, info?.project);
  }

  async function submitBroadcast({ text, attachments, sourceChatId }) {
    const info = currentChat();
    const ctx = broadcastContext(info);
    if (!ctx.available || ctx.disconnected || !ctx.group) {
      throw new Error(ctx.disconnected ? `${hostNameOf(info?.project)} is disconnected.` : 'No active compare peers to send to.');
    }
    const images = await toCompareImages(attachments);
    const query = ctx.connection ? `?connection=${enc(ctx.connection)}` : '';
    const res = await page.post(`/api/compare/${enc(ctx.group)}/send${query}`, {
      ...(text ? { text } : {}),
      ...(images.length ? { images } : {}),
      sourceChatId: sourceChatId || info.id,
    });
    const results = Object.entries(res?.results || {});
    let sent = 0;
    let queuedRunning = 0;
    let queuedPaused = 0;
    const atLimit = [];
    const skippedOther = [];
    const failed = [];
    for (const [chatId, outcome] of results) {
      const name = peerDisplayName(chatId, info);
      if (outcome?.ok && !outcome.queued && !outcome.skipped) {
        sent += 1;
      } else if (outcome?.ok && outcome.queued) {
        if (outcome.reason === 'paused') queuedPaused += 1;
        else queuedRunning += 1;
      } else if (outcome?.skipped) {
        if (outcome.reason === 'limit') atLimit.push(name);
        else skippedOther.push(name);
      } else {
        failed.push(`${name}: ${outcome?.error || 'failed'}`);
      }
    }
    void refreshGroupStatus(ctx.group, ctx.connection, true);
    if (sent === 0 && queuedRunning === 0 && queuedPaused === 0 && atLimit.length === 0 && skippedOther.length === 0 && failed.length > 0) {
      throw new Error(failed.join('; '));
    }
    const summaryParts = [];
    if (queuedRunning > 0 || queuedPaused > 0 || atLimit.length > 0 || skippedOther.length > 0 || failed.length > 0) {
      if (sent > 0) summaryParts.push(`Sent to ${sent}`);
      if (queuedRunning > 0) summaryParts.push(`queued on ${queuedRunning} running`);
      if (queuedPaused > 0) summaryParts.push(`queued (${queuedPaused} paused)`);
      if (atLimit.length > 0) summaryParts.push(`${listed(atLimit)} at usage limit`);
      if (skippedOther.length > 0) summaryParts.push(`skipped ${listed(skippedOther)}`);
      if (failed.length > 0) summaryParts.push(failed.join('; '));
      page.ui.toast(summaryParts.join(' · '), { error: failed.length > 0 || atLimit.length > 0 });
    }
    return true;
  }

  // `workbench.js` mounts before `conversation.js`, so attach to `scopePoly.composer` lazily once ready.
  function attachComposer() {
    if (composerAttached || !scopePoly.composer?.setCompareFooter || !scopePoly.composer?.setBroadcastHandler) return false;
    composerAttached = true;
    scopePoly.composer.setCompareFooter(footerWrap);
    scopePoly.composer.setBroadcastHandler({
      isActive: () => broadcastContext().on,
      canBroadcast: () => {
        const ctx = broadcastContext();
        return ctx.available && !ctx.disconnected;
      },
      peerCount: () => broadcastContext().count,
      imagelessPeers: () => broadcastContext().imageless,
      onSubmit: submitBroadcast,
      onStateChange: next => {
        const changed = next.localOnly !== composerState.localOnly
          || next.localReason !== composerState.localReason
          || next.hasImages !== composerState.hasImages
          || next.editing !== composerState.editing;
        composerState = next;
        if (changed) drawBroadcastChip();
      },
    });
    return true;
  }

  keepBtn.addEventListener('click', async () => {
    const info = currentChat();
    if (!info?.compare || busy || resolvingGroups.has(info.compare.group)) return;
    busy = true;
    syncKeepState(info.compare.group);
    try {
      const cached = groupStatusCache.get(info.compare.group)?.data || null;
      const peerStatus = cached?.peers?.find(p => p.id === info.id) || null;
      const winnerLabel = liveBannerLabel(info, peerStatus);
      await resolveCompare(info.compare.group, info.id, {
        disposition: 'archive',
        connection: info.project?.connection || null,
        winnerLabel,
        peers: info.compare.peers,
      });
    } catch (error) {
      shell.fail(error);
    } finally {
      busy = false;
      syncKeepState(currentChat()?.compare?.group || null);
    }
  });

  moreBtn.addEventListener('click', event => {
    const info = currentChat();
    if (!info?.compare) return;
    const group = info.compare.group;
    const connection = info.project?.connection || null;
    const peers = (info.compare.peers || []).filter(id => shell.chatSummary(id) && !shell.chatSummary(id).archived);
    const missingFromScreen = peers.filter(id => !shell.chatTabs.onScreen(id));
    page.ui.menu(event.currentTarget, [
      ...(missingFromScreen.length ? [{
        label: 'Show all compare panes',
        run: () => openCompareLayout(peers, { group, connection }).catch(shell.fail),
      }] : []),
      { label: 'Refresh status', run: () => { void refreshGroupStatus(group, connection, true); } },
      '-',
      {
        label: 'End compare (keep all)',
        disabled: resolvingGroups.has(group),
        run: () => resolveCompare(group, info.id, {
          disposition: 'keep-all',
          connection,
          winnerLabel: info.compare.label || 'all chats',
          peers: info.compare.peers,
        }).catch(shell.fail),
      },
    ]);
  });

  function drawStatus(info, peerStatus) {
    statusHost.replaceChildren();
    if (info.status === 'running') {
      const spinner = el('span', { class: 'compare-spinner', 'aria-hidden': 'true' });
      const text = info.waitingFor === 'approval' ? 'Waiting for approval'
        : info.waitingFor === 'question' ? 'Needs answer'
        : info.waitingFor === 'setup' ? 'Needs setup'
        : info.waitingFor === 'limit' ? 'At usage limit'
        : 'Working…';
      statusHost.append(spinner, el('span', null, text));
      return;
    }
    if (info.compare.mode === 'worktree') {
      const dirty = peerStatus?.dirtyFiles;
      const ahead = peerStatus?.aheadCommits;
      const parts = [];
      if (typeof ahead === 'number' && ahead > 0) parts.push(plural(ahead, 'commit'));
      if (typeof dirty === 'number' && dirty > 0) parts.push(plural(dirty, 'file'));
      const hasEdits = parts.length > 0;
      const gitUnknown = Boolean(peerStatus?.hasUnreviewedWork && (dirty === null || ahead === null) && !hasEdits);
      const label = hasEdits ? parts.join(' · ')
        : info.waitingFor === 'setup' ? 'Needs setup'
        : info.waitingFor === 'limit' ? 'At usage limit'
        : info.last === 'failed' ? 'Failed'
        : gitUnknown ? 'Status unknown'
        : 'Clean';
      const tone = info.waitingFor === 'setup' || info.last === 'failed' ? 'danger'
        : info.waitingFor === 'limit' ? 'warn'
        : hasEdits ? 'ok'
        : gitUnknown ? 'warn'
        : '';
      const tip = peerStatus?.changedPaths?.length
        ? `Open Changes\n${peerStatus.changedPaths.join('\n')}`
        : 'Open Changes for this worktree';
      const btn = el('button', {
        type: 'button',
        class: 'compare-status-btn',
        title: tip,
        ...(tone ? { 'data-tone': tone } : {}),
        onclick: () => { scopePoly.workbench?.review?.(); },
      }, label);
      statusHost.append(btn);
      return;
    }
    const word = info.waitingFor === 'setup' ? 'Needs setup'
      : info.waitingFor === 'limit' ? 'At usage limit'
      : info.last === 'failed' ? 'Failed'
      : info.last === 'stopped' ? 'Stopped'
      : info.last === 'completed' ? 'Done'
      : 'Ready';
    const toneClass = info.waitingFor === 'setup' || info.last === 'failed' ? 'compare-status-danger'
      : info.waitingFor === 'limit' ? 'compare-status-warn'
      : '';
    statusHost.append(el('span', toneClass ? { class: toneClass } : null, word));
  }

  function syncComposerBroadcast(ctx) {
    const sig = `${ctx.available}:${ctx.on}:${ctx.count}:${ctx.disconnected}:${ctx.imageless.join(',')}`;
    if (sig === lastBroadcastSig) return;
    lastBroadcastSig = sig;
    scopePoly.composer?.refreshBroadcast?.();
  }

  function draw() {
    attachComposer();
    const info = currentChat();
    if (!info?.compare) {
      banner.hidden = true;
      lastGroup = null;
      wasRunning = false;
      syncKeepState(null);
      const ctx = drawBroadcastChip(null);
      syncComposerBroadcast(ctx);
      return;
    }
    banner.hidden = false;
    const group = info.compare.group;
    const connection = info.project?.connection || null;
    const cached = groupStatusCache.get(group)?.data || null;
    const peerStatus = cached?.peers?.find(p => p.id === info.id) || null;

    if (lastGroup !== group) {
      lastGroup = group;
      void refreshGroupStatus(group, connection, !cached);
    } else if (wasRunning && info.status !== 'running') {
      void refreshGroupStatus(group, connection, true);
    }
    wasRunning = info.status === 'running';

    const agentId = info.agent || peerStatus?.agent || 'claude';
    const label = liveBannerLabel(info, peerStatus);
    markHost.replaceChildren(agentMark(agentId, agentNameOf(agentId, info.project)));
    nameNode.textContent = label;
    labelNode.title = `Compare · ${label}`;

    const isWorktree = info.compare.mode === 'worktree';
    modeBadge.textContent = isWorktree ? 'Worktree' : 'Shared';
    modeBadge.title = isWorktree
      ? `Isolated worktree${peerStatus?.branch ? ` (${peerStatus.branch})` : ''}`
      : 'Shared folder (Read-only)';

    syncKeepState(group);
    drawStatus(info, peerStatus);
    const ctx = drawBroadcastChip(info);
    syncComposerBroadcast(ctx);
  }

  const entry = {
    scopePoly,
    group: () => currentChat()?.compare?.group || null,
    draw,
  };
  banners.add(entry);

  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(entries => {
      const width = entries[0]?.contentRect?.width || 0;
      column.classList.toggle('pane-body-narrow', width > 0 && width < 460);
    }).observe(column);
  }

  // Refresh worktree diff status automatically when files change on disk or are saved in an editor.
  if (kit && typeof kit.on === 'function') {
    const onDiskOrSaved = () => {
      const info = currentChat();
      if (info?.compare?.mode === 'worktree' && info.compare.group) {
        scheduleGroupDiffRefresh(info.compare.group, info.project?.connection || null);
      }
    };
    kit.on('disk', onDiskOrSaved);
    kit.on('saved', onDiskOrSaved);
  }

  scopePoly.on('chat', draw);
  scopePoly.on('route', draw);
  page.on('connection', draw);
  page.on('summary', summary => {
    const info = currentChat();
    if (summary?.id && (summary.id === scopePoly.state.chatId || info?.compare?.peers?.includes(summary.id))) draw();
  });
  queueMicrotask(() => { if (attachComposer()) draw(); });
  draw();
}
