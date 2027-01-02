// Side-by-side agent output comparisons: started from a message box in compare mode (`composer.js` `compareOn`, its
// entry points here: ⌥⌘C, the header's Compare, the chat menus), split-pane layout placement via Poly's unified
// `placeTab` (`shell.chatTabs.openToSide`), per-pane compare banner with live status/diff summary, group-synced broadcast
// follow-ups in `.composer-footer`, and safe "Keep this one" resolution.
import { closeByOwner, el, icon, isGenericAcp as coreIsGenericAcp, plural, poly as page, settingsForHost, shell, tabRecords } from '../core.js';
import { agentMark, agentName } from '../marks.js';

const enc = encodeURIComponent;
const DIFF_DEBOUNCE_MS = 400;

let globalMounted = false;
const banners = new Set();
const groupStatusCache = new Map();
const groupFetches = new Map();
const groupRefetchQueued = new Map();
const resolvingGroups = new Set();
// Group-synced broadcast toggle: ON by default for every active compare group (ChatHub / OpenRouter / LibreChat convention).
const broadcastState = new Map();
const groupDiffTimers = new Map();

function agentsForProject(project) {
  return project ? page.agentsOf(project.id) : page.state.agents;
}

function agentNameOf(id, project = null) {
  return agentName(id, agentsForProject(project).find(item => item.id === id)?.name);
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
const isGenericAcp = (id, project = null) => coreIsGenericAcp(id, agentsForProject(project));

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

function labelForTarget(target, project = null) {
  const name = agentNameOf(target.agent, project);
  const model = cleanModel(target.model);
  return model ? `${name} · ${model}` : name;
}

function liveBannerLabel(info, peerStatus) {
  const agentId = info.agent || peerStatus?.agent || 'claude';
  const model = info.model ?? peerStatus?.model ?? null;
  const liveBase = labelForTarget({ agent: agentId, model }, info.project);
  const saved = info.compare?.label || '';
  const hasLiveSelection = Boolean(info.live?.selection || info.live?.turn || peerStatus);
  if (!saved) return liveBase;
  if (!hasLiveSelection) {
    const name = agentNameOf(agentId, info.project);
    return saved === name || saved.startsWith(`${name} · `) || saved.startsWith(`${name} (`) ? saved : liveBase;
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

function liveChatFor(chatId) {
  if (!chatId) return null;
  for (const entry of banners) {
    if (entry.scopePoly?.state?.chatId === chatId && entry.scopePoly.state.chat?.id === chatId) {
      return entry.scopePoly.state.chat;
    }
  }
  return page.state.chat?.id === chatId ? page.state.chat : null;
}

// The page's part that shows a chat (its own `poly`, `core.js` `createScope`), the one in focus for none named; null where
// the chat is on screen nowhere.
function scopeForChat(chatId) {
  if (chatId) {
    for (const entry of banners) {
      if (entry.scopePoly?.state?.chatId === chatId && entry.scopePoly.composer) return entry.scopePoly;
    }
  }
  return !chatId || page.state.chatId === chatId ? page : null;
}

// Convert composer attachments (all 4 Poly shapes: engine-saved copy, local path, inline data URL, or text) into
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

async function openCompareLayout(chatIds, { group = null, connection = null } = {}) {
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

  // Each at the grid's right edge, the panes sharing its width evenly (`placeTab`).
  for (const id of ids.slice(1)) shell.chatTabs.openToSide(id, { focus: false, target: { type: 'root', side: 'right' } });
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

async function resolveCompare(group, winnerId, { disposition, connection, winnerLabel, peers }) {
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
      if (effectiveDisposition === 'archive') {
        const knownPeers = [
          ...activeLosers.map(peer => peer.id),
          ...(peers || []),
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

// ---- Starting a Comparison from the Message Box ---------------------------------------------------------------------

// A chat of the comparison as it starts: its agent's Settings default model and effort (Settings › Agents), an ACP
// agent's Settings picks; its permissions are its CLI's own, or read-only in the shared folder (`src/compare.ts`).
function defaultSlotFor(project, agent) {
  const def = settingsForHost(project?.connection || null)?.agentDefaults?.[agent];
  return withOptions({ agent, model: def?.model ?? null, effort: def?.effort ?? null }, defaultOptionsFor(agent, project));
}

// A slot given another model of its agent, as the model menu does (`model-picker.js` `createModelControl`): the effort
// kept where that model offers it (an ACP agent's, in `options` under its effort's id), else its default.
function slotWithModel(slot, model, picker) {
  const next = { ...slot, model: model || null };
  const allowed = picker.supportedEfforts(next.agent, next.model);
  if (next.effort && Array.isArray(allowed) && !allowed.includes(next.effort)) next.effort = null;
  const key = picker.effortKey(next.agent, next.model);
  if (key && next.options?.[key] && Array.isArray(allowed) && !allowed.includes(next.options[key])) {
    const options = { ...next.options };
    delete options[key];
    next.options = Object.keys(options).length ? options : undefined;
  }
  if (!next.options) delete next.options;
  return next;
}

// The model menu's ticks (`model-picker.js` `comparePicks`, each `{ agent, model }`, `model` '' for an agent's Default
// row, its CLI's own model as the row says), each on its agent's Settings defaults with the model ticked.
const slotsFromPicks = (project, picks, picker) => picks.map(pick => slotWithModel(defaultSlotFor(project, pick.agent), pick.model, picker));

// The agent compare mode ticks beside the box's own (`composer.js` `compareOn`): the first other installed one in
// Settings order, as the Compare dialog took; null for none.
export function secondAgentFor(project, first) {
  const host = settingsForHost(project?.connection || null);
  const order = host?.order || ['claude', 'codex'];
  const hidden = new Set(host?.hidden || []);
  const rank = id => (order.includes(id) ? order.indexOf(id) : order.length);
  return agentsForProject(project).filter(item => item.installed && !hidden.has(item.id) && item.id !== first)
    .sort((a, b) => rank(a.id) - rank(b.id))[0]?.id || null;
}

// The shared folder runs each agent read-only, which Poly keeps only where the agent has a read-only mode: Claude Code's
// and Codex's own, Antigravity's plan mode (`src/acp.ts` `antigravityModeFor`), another ACP agent's `AgentInfo.modes.read`.
const readsOnly = (id, project) => id === 'claude' || id === 'codex' || id === 'antigravity'
  || Boolean(agentsForProject(project).find(item => item.id === id)?.modes?.read);
// The agents of `rows` with no read-only mode, in words ("Kilo has no read-only mode"); '' for none.
function unsharedOf(rows, project) {
  const lacking = [...new Set(rows.map(row => row.agent).filter(id => !readsOnly(id, project)))];
  return lacking.length ? `${listed(lacking.map(id => agentNameOf(id, project)))} ${lacking.length === 1 ? 'has' : 'have'} no read-only mode` : '';
}

// Where the compared agents run, in the message box's footer while it compares (`composer.js`): a menu ("Worktrees ⌄",
// "This folder ⌄"), or the words alone ("This folder") where no worktree can be made. A worktree each, unless This folder
// (read-only) is chosen (`picker.comparePlace`) and every ticked agent has a read-only mode.
export function createPlaceChip({ poly, make, button, svg, enc }, picker, { locked, update }) {
  const chip = button('composer-chip where compare-place', '', open);
  chip.setAttribute('aria-haspopup', 'menu');
  const words = make('span', 'composer-chip where compare-place');
  const nodes = [chip, words];
  for (const node of nodes) node.hidden = true;
  // Whether a comparison here can have worktrees: the engine's answer for the project's folder (`GET …/worktree`), asked
  // again each time compare mode comes on in a chat (dropped while it is off, `draw`).
  let asked = null;
  function ask() {
    const project = poly.state.project;
    if (!project) return null;
    const key = `${project.id}:${picker.compareKey()}`;
    if (asked?.key === key) return asked;
    const mine = asked = { key, answer: project.standalone ? false : null, promise: null };
    if (mine.answer === null) {
      mine.promise = poly.get(`/api/projects/${enc(project.id)}/worktree`).then(answer => answer?.available === true, () => false)
        .then(answer => { mine.answer = answer; if (asked === mine) update(); });
    }
    return mine;
  }
  // `can`: a worktree can be made; `unshared`: the ticked agents with no read-only mode, in words. Null until known.
  function now(picks) {
    const answer = picks ? ask()?.answer ?? null : null;
    if (answer === null) return null;
    const unshared = unsharedOf(picks, poly.state.project);
    return { can: answer, unshared, place: answer && (picker.comparePlace() !== 'shared' || unshared) ? 'worktree' : 'shared' };
  }
  let drawnAs = '';
  function draw(picks) {
    if (!picks) asked = null;
    const at = now(picks);
    chip.hidden = !at?.can;
    words.hidden = !at || at.can;
    if (!at) { drawnAs = ''; return; }
    const node = at.can ? chip : words;
    const shared = at.place === 'shared';
    const key = `${at.can}:${at.place}`;
    if (key !== drawnAs) {
      drawnAs = key;
      node.replaceChildren(svg(shared ? 'folder' : 'branch'), make('span', 'where-word', shared ? 'This folder' : 'Worktrees'), ...(at.can ? [svg('chevron-down')] : []));
    }
    // A disabled menu row shows no tooltip (`final-frame/hand.js` `menu`), so the chip's names why a row is off.
    node.title = [shared ? 'All agents in this folder, read-only' : 'Each agent in its own worktree',
      at.can ? '' : 'Worktrees need a Git repo with a commit', at.unshared].filter(Boolean).join('\n');
    chip.disabled = locked();
  }
  function open() {
    const at = now(picker.comparePicks());
    if (!at?.can || chip.disabled) return;
    poly.ui.menu(chip, [
      { label: 'Worktrees', checked: at.place === 'worktree', run: () => picker.setComparePlace('worktree') },
      { label: 'This folder, read-only', checked: at.place === 'shared', disabled: Boolean(at.unshared), run: () => picker.setComparePlace('shared') },
    ]);
  }
  // Where Send runs `picks`, once the engine has said whether a worktree can be made.
  return { nodes, draw, settled: async picks => { await ask()?.promise; return now(picks); } };
}

// The rows as `/api/compare` takes them. An ACP agent's picks: no mode of its own in the shared folder (the engine sets
// its read-only one), and those of the source chat's it does not set cleared, so that it starts on its Settings defaults.
function targetsOf(rows, { project, place, sourceSel }) {
  const sourceOptions = sourceSel?.options && Object.keys(sourceSel.options).length ? sourceSel.options : null;
  return rows.map(row => {
    let options = null;
    if (isGenericAcp(row.agent, project)) {
      const next = { ...(row.options || {}) };
      if (place === 'shared') {
        delete next.mode;
        delete next.modes;
      }
      if (sourceOptions && row.agent === sourceSel.agent) {
        for (const key of Object.keys(sourceOptions)) if (!(key in next)) next[key] = null;
      }
      if (Object.keys(next).length) options = next;
    }
    return { agent: row.agent, model: row.model ?? null, effort: row.effort ?? null, label: labelForTarget(row, project), ...(options ? { options } : {}) };
  });
}

// The one send of a comparison: the chats made and their first messages sent (`POST /api/compare`), the box's draft
// cleared where unchanged and its menu's ticks ended (`pickKey`), the chats opened side by side, and any chat whose message
// did not go named.
async function createComparison({ project, chatId, start, place, targets, prompt, images, draft, box, pickKey }) {
  const connection = project.connection || null;
  const query = connection ? `?connection=${enc(connection)}` : '';
  const created = await page.post(`/api/compare${query}`, {
    projectId: project.id,
    ...(chatId ? { sourceChatId: chatId, ...(start?.turn ? { turn: start.turn } : start?.before ? { before: start.before } : {}) } : {}),
    targets,
    mode: place,
    ...(prompt ? { prompt } : {}),
    ...(images.length ? { images } : {}),
  });
  box.clearDraft(draft);
  // The draft went to the comparison: the box starts on its own pick again, as VS Code's after Run N Attempts.
  box.picker.endCompare(pickKey);
  await openCompareLayout(created.chats.map(c => c.id), { group: created.group, connection });
  const failed = Object.entries(created.sends || {}).filter(([, info]) => !info?.ok);
  if (failed.length) {
    const names = failed.map(([id, info]) => {
      const c = created.chats.find(item => item.id === id);
      return `${c?.compare?.label || c?.title || 'Agent'}: ${info.error || 'failed to send'}`;
    }).join('; ');
    page.ui.toast(`Compare started with warnings: ${names}`, { error: true });
  }
}

// Send from a message box in compare mode (`composer.js` `sendCompare`): the ticked agents (`picks`), from `start` (`{ turn }`
// a reply, `{ before }` the reply before a message, null the latest; a chat without one, fresh chats) in `place`
// (`worktree`, a worktree each; `shared`, this folder read-only), the box's draft their prompt. Throws, leaving the draft
// and ticks, where the comparison cannot start or no agent takes the prompt.
export async function startCompare({ chatId, project, selection, picks, pickKey, draft, box, start, place }) {
  if (isHostDisconnected(project)) throw new Error(`${hostNameOf(project)} is disconnected.`);
  if (picks.length < 2 || picks.length > 3) throw new Error('Choose 2 or 3 agents to compare.');
  const { prompt } = draft;
  const sourceSel = chatId ? liveChatFor(chatId)?.selection || selection : null;
  const rows = slotsFromPicks(project, picks, box.picker);
  const images = await toCompareImages(draft.items);
  if (!prompt && !images.length) throw new Error('Enter a prompt or attach an image to send to each agent.');
  const imageless = images.length ? [...new Set(rows.map(row => imagelessName(row.agent, project)).filter(Boolean))] : [];
  if (imageless.length) throw new Error(`${listed(imageless)} ${imageless.length === 1 ? 'doesn’t' : 'don’t'} take images`);
  const reason = place === 'shared' ? unsharedOf(rows, project) : '';
  if (reason) throw new Error(`${reason}, so this folder can't be shared read-only. Choose another agent.`);
  const targets = targetsOf(rows, { project, place, sourceSel });
  await createComparison({ project, chatId, start, place, targets, prompt, images, draft, box, pickKey });
}

// ---- Global Entry Points (Header Button, Chat Menu, ⌘K Command) -----------------------------------------------------

// Compare mode in a chat's message box (`composer.js` `compareOn`): the box of the chat named (opened first where it is
// on screen nowhere), else the box in focus, where it goes off again if on; its chat's tab to the front, as ⌘L's
// (`conversation.js` `composer.focus`).
async function compareInBox(arg = null) {
  const chatId = typeof arg?.chatId === 'string' ? arg.chatId : null;
  if (!chatId && !page.state.project) {
    page.ui.toast('Open a project to compare agents.');
    return false;
  }
  let scope = scopeForChat(chatId);
  if (!scope) {
    await page.openChat(chatId);
    scope = page;
  }
  scope.tabs.front('chat');
  const box = scope.composer;
  if (!chatId && box?.picker.comparing()) { box.picker.endCompare(); box.focus(); return true; }
  return box?.compareOn() ?? false;
}

function installGlobalEntries() {
  if (globalMounted) return;
  globalMounted = true;

  page.commands.register('chat.compare', {
    title: 'Compare Agents…',
    key: '⌥⌘C',
    run: arg => compareInBox(arg),
  });

  // First-class Compare button in the top tab bar (`.bar-end`), hidden when no project is open.
  const barEnd = document.querySelector('.bar-end');
  if (barEnd && !barEnd.querySelector('.bar-compare')) {
    const compareBtn = el('button', {
      type: 'button',
      class: 'bar-compare',
      'aria-label': 'Compare agents',
      onclick: () => compareInBox().catch(shell.fail),
    }, icon('compare'), el('span', { class: 'bar-compare-label' }, 'Compare'));
    // Its tooltip names the key in force, as the menus do, again when a shortcut changes.
    const tip = () => { const key = page.commands.keyLabel('chat.compare'); compareBtn.title = key ? `Compare agents… (${key})` : 'Compare agents…'; };
    tip();
    page.on('keys', tip);
    // Shown or hidden only where that changes: the panes measure the window's controls at every such write
    // (`core.js` `watchBar`). Pressed while the box in focus compares.
    const syncBarButton = () => {
      if (compareBtn.hidden !== !page.state.project) compareBtn.hidden = !page.state.project;
      compareBtn.setAttribute('aria-pressed', String(Boolean(page.composer?.picker.comparing())));
    };
    barEnd.prepend(compareBtn);
    syncBarButton();
    for (const name of ['route', 'index', 'compare']) page.on(name, syncBarButton);
  }

  // Add "Compare agents…" to chat menus (chat tab `⋯` and sidebar right-click) via `shell.columns.items`.
  const prevItems = shell.columns.items;
  shell.columns.items = chatId => {
    const base = typeof prevItems === 'function' ? prevItems(chatId) : [];
    const summary = chatId ? shell.chatSummary(chatId) : null;
    if (!summary || summary.sideParent || summary.archived) return base;
    return [
      ...base,
      { label: 'Compare agents…', key: page.commands.keyLabel('chat.compare'), title: 'Run 2–3 agents side by side', run: () => compareInBox({ chatId }).catch(shell.fail) },
    ];
  };
}

// ---- Per-Pane Compare Banner & Broadcast Footer ---------------------------------------------------------------------

export function mountCompare(scopePoly, kit) {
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
  }, icon('compare'), broadcastFull, broadcastShort);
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
      // A phone shows one chat at a time.
      ...(missingFromScreen.length && !shell.phone ? [{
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
    scopePoly.composer?.update();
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

  new ResizeObserver(([entry]) => {
    const { width } = entry.contentRect;
    column.classList.toggle('pane-body-narrow', width > 0 && width < 460);
  }).observe(column);

  // Refresh worktree diff status automatically when files change on disk or are saved in an editor.
  const onDiskOrSaved = () => {
    const info = currentChat();
    if (info?.compare?.mode === 'worktree') scheduleGroupDiffRefresh(info.compare.group, info.project?.connection || null);
  };
  kit.on('disk', onDiskOrSaved);
  kit.on('saved', onDiskOrSaved);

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
