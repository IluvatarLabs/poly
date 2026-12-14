// Side-by-side agent output comparisons: Compare… dialog, split-pane layout placement via Poly's unified `placeTab`
// (`shell.chatTabs.openToSide`), per-pane compare banner with live status/diff summary, and safe "Keep this one"
// resolution (asking before archiving losing worktrees with uncommitted edits, new commits, or running turns).
import { closeByOwner, el, icon, poly as page, settingsForHost, shell, tabRecords } from '../core.js';
import { agentMark } from '../marks.js';

const enc = encodeURIComponent;
const SVG_NS = 'http://www.w3.org/2000/svg';
const COMPARE_ICON_PATH = 'M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 18.5zM12 4v16M7 9h2.5M14.5 9H17M7 13h2.5M14.5 13H17';

let globalMounted = false;
let openingDialog = false;
const banners = new Set();
const groupStatusCache = new Map();
const groupFetches = new Map();
const groupRefetchQueued = new Map();
const resolvingGroups = new Set();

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

function activeChatId() {
  const activeBody = document.querySelector('.tab-body.tab-chat:not(.chat-away):not(.behind)');
  if (activeBody?.dataset.chatId) return activeBody.dataset.chatId;
  return page.state.chatId || null;
}

function activeComposerDraft() {
  const field = document.querySelector('.tab-body.tab-chat:not(.chat-away):not(.behind) .composer textarea')
    || document.querySelector('.composer textarea');
  return typeof field?.value === 'string' ? field.value.trim() : '';
}

function clearActiveComposerIfMatches(promptText) {
  const trimmed = String(promptText || '').trim();
  if (!trimmed) return;
  const field = document.querySelector('.tab-body.tab-chat:not(.chat-away):not(.behind) .composer textarea')
    || document.querySelector('.composer textarea');
  if (field && field.value.trim() === trimmed) {
    if (typeof page.composer?.fill === 'function') {
      page.composer.fill('');
    } else {
      field.value = '';
      field.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }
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

// ---- Shared Compare Group Status Sync -------------------------------------------------------------------------------

function notifyBanners(group = null) {
  for (const banner of banners) {
    if (!group || banner.group() === group) banner.draw();
  }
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

function defaultTargetsFor(project, sourceChatId) {
  const host = settingsForHost(project?.connection || null);
  const order = host?.order || ['claude', 'codex'];
  const hidden = new Set(host?.hidden || []);
  const installed = agentsForProject(project).filter(item => item.installed && !hidden.has(item.id));
  const rank = id => (order.includes(id) ? order.indexOf(id) : order.length);
  const sorted = [...installed].sort((a, b) => rank(a.id) - rank(b.id));
  const fallback = sorted.length ? sorted.map(item => item.id) : ['claude', 'codex'];

  const activeSel = sourceChatId && page.state.chat?.id === sourceChatId ? page.state.chat.selection : null;
  const firstAgent = activeSel?.agent || host?.start?.agent || fallback[0] || 'claude';
  // An ACP agent's picks come as its model and effort do: the chat's, else its Settings defaults.
  const ownOptions = activeSel?.options && Object.keys(activeSel.options).length && isGenericAcp(firstAgent, project) ? activeSel.options : null;
  const first = withOptions({
    agent: firstAgent,
    model: activeSel?.model ?? (host?.start?.agent === firstAgent ? host.start.model : null) ?? null,
    effort: activeSel?.effort ?? (host?.start?.agent === firstAgent ? host.start.effort : null) ?? null,
  }, ownOptions || defaultOptionsFor(firstAgent, project));
  const secondAgent = fallback.find(id => id !== firstAgent) || firstAgent;
  const secondDef = host?.agentDefaults?.[secondAgent];
  const second = withOptions({
    agent: secondAgent,
    model: secondDef?.model ?? null,
    effort: secondDef?.effort ?? null,
  }, defaultOptionsFor(secondAgent, project));
  return { targets: [first, second], orderedAgents: fallback, agentDefaults: host?.agentDefaults || {} };
}

export async function openCompareDialog(options = {}) {
  if (openingDialog) return false;
  const opts = options && typeof options === 'object' ? options : {};
  const sourceChatId = typeof opts.chatId === 'string' ? opts.chatId : activeChatId();
  const project = projectForChat(sourceChatId);
  if (!project) {
    page.ui.toast('Open a project to compare agents.');
    return false;
  }
  const connection = project.connection || null;
  if (connection) {
    const conn = (page.state.connections || []).find(item => item.id === connection) || null;
    if (conn?.state !== 'connected') {
      page.ui.toast(`${conn?.name || connection} is disconnected.`);
      return false;
    }
  }
  const initialPrompt = typeof opts.prompt === 'string' && opts.prompt.trim()
    ? opts.prompt.trim()
    : activeComposerDraft();
  const activeSel = sourceChatId && page.state.chat?.id === sourceChatId ? page.state.chat.selection : null;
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

    const { targets: initialTargets, orderedAgents, agentDefaults } = defaultTargetsFor(project, sourceChatId);
    const slots = initialTargets.map(target => ({ value: { ...target }, control: null }));

    let contextMode = hasHistory ? 'fork' : 'fresh';
    let isolationMode = worktreeAvailable ? 'worktree' : 'shared';

    const slotsHost = el('div', { class: 'compare-slots' });
    const addBtn = el('button', { type: 'button', class: 'compare-add-btn', onclick: () => addSlot() }, icon('plus'), 'Add 3rd agent');

    function disposeControls() {
      for (const slot of slots) {
        slot.control?.dispose?.();
        slot.control = null;
      }
    }

    function syncSharedUi() {
      slotsHost.classList.toggle('compare-mode-shared', isolationMode === 'shared');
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
          // `acpOptions`, `modes`: an ACP agent's own effort and mode, picked into `options` with its other picks; `full`: its
          // launch Full access (OpenCode's, Kilo's) in the mode menu, sent as the target's `approval`.
          slot.control = page.models.control(pickerHost, {
            value: slot.value,
            connection,
            projectId: project.id,
            acpOptions: true,
            modes: true,
            full: true,
            onChange: next => {
              // Another agent starts on its Settings picks where "When switching agents" says Settings defaults, as a side
              // chat's switch does (`side.js` `selectModel`); the control starts it on none.
              const seeded = next.agent !== slot.value.agent && page.store.get('switch-defaults', 'settings') !== 'cli' ? defaultOptionsFor(next.agent, project) : null;
              slot.value = withOptions({ ...next }, seeded);
              if (seeded) slot.control?.set(slot.value);
              syncShared();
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
    }

    function addSlot() {
      if (slots.length >= 3) return;
      const used = new Set(slots.map(s => s.value.agent));
      const nextAgent = orderedAgents.find(id => !used.has(id)) || orderedAgents[0] || 'claude';
      const def = agentDefaults?.[nextAgent];
      slots.push({ value: withOptions({ agent: nextAgent, model: def?.model ?? null, effort: def?.effort ?? null }, defaultOptionsFor(nextAgent, project)), control: null });
      renderSlots();
    }

    // Optional context toggle (Fork vs Fresh) shown only when starting from a chat with history.
    const contextRadios = [];
    let contextField = null;
    const carryInput = el('input', { type: 'checkbox' });
    const carryRow = el('label', { class: 'pick-row compare-carry-row', title: 'Copy uncommitted edits from the project folder into each new worktree' },
      carryInput, el('span', { class: 'pick-name' }, 'Carry uncommitted local changes'));

    function syncCarryVisibility() {
      carryRow.hidden = !(isolationMode === 'worktree' && contextMode === 'fresh' && worktreeAvailable);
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

    const promptInput = el('textarea', {
      class: 'input compare-prompt',
      rows: 3,
      placeholder: 'Prompt to send to all selected agents simultaneously…',
      'aria-label': 'Comparison prompt',
    });
    promptInput.value = initialPrompt;

    const promptField = el('div', { class: 'field' }, el('span', null, 'Prompt'), promptInput);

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
      onOpen: () => {
        renderSlots();
        promptInput.focus();
        promptInput.setSelectionRange(promptInput.value.length, promptInput.value.length);
        promptInput.addEventListener('keydown', event => {
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
            event.preventDefault();
            const form = promptInput.closest('form');
            const primary = form?.querySelector('button[type="submit"]');
            if (form && primary) form.requestSubmit(primary);
          }
        });
      },
      onSubmit: async () => {
        const prompt = promptInput.value.trim();
        if (!prompt) {
          promptInput.focus();
          throw new Error('Enter a prompt to send to each agent.');
        }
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
          return {
            agent: slot.value.agent,
            model: slot.value.model ?? null,
            effort: slot.value.effort ?? null,
            access: isolationMode === 'shared' ? 'read' : 'edit',
            label: slotLabels[idx],
            // An ACP agent's picks by selector id: its effort, its mode and its other choices.
            ...(targetOptions ? { options: targetOptions } : {}),
            ...(isolationMode !== 'shared' && genericAcp && slot.value.approval === 'full' ? { approval: 'full' } : {}),
          };
        });
        const query = connection ? `?connection=${enc(connection)}` : '';
        const created = await page.post(`/api/compare${query}`, {
          projectId: project.id,
          ...(contextMode === 'fork' && sourceChatId ? { sourceChatId, ...(pickedPoint?.turn ? { turn: pickedPoint.turn } : {}) } : {}),
          targets,
          mode: isolationMode,
          prompt,
          ...(isolationMode === 'worktree' && contextMode === 'fresh' && carryInput.checked ? { carry: true } : {}),
        });
        clearActiveComposerIfMatches(initialPrompt);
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
    const keyHint = page.commands.keyLabel('chat.compare');
    const compareBtn = el('button', {
      type: 'button',
      class: 'icon-btn bar-compare',
      'aria-label': 'Compare agents',
      title: keyHint ? `Compare agents… (${keyHint})` : 'Compare agents…',
      onclick: () => openCompareDialog().catch(shell.fail),
    }, compareIcon());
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
      { label: 'Compare agents…', title: 'Run 2–3 agents side by side', run: () => openCompareDialog({ chatId }).catch(shell.fail) },
    ];
  };
}

// ---- Per-Pane Compare Banner ----------------------------------------------------------------------------------------

export function mountCompare(scopePoly) {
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

  let busy = false;
  let lastGroup = null;
  let wasRunning = false;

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
    const style = info.waitingFor === 'setup' || info.last === 'failed' ? 'color: var(--danger)'
      : info.waitingFor === 'limit' ? 'color: var(--warn)'
      : '';
    statusHost.append(el('span', { ...(style ? { style } : {}) }, word));
  }

  function draw() {
    const info = currentChat();
    if (!info?.compare) {
      banner.hidden = true;
      lastGroup = null;
      wasRunning = false;
      syncKeepState(null);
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
  }

  const entry = {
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

  scopePoly.on('chat', draw);
  scopePoly.on('route', draw);
  page.on('summary', summary => {
    if (summary?.id && summary.id === scopePoly.state.chatId) draw();
  });
  draw();
}
