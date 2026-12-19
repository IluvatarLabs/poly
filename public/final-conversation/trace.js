// Opt-in Trace View & Live Reasoning Monitor (`final-conversation/trace.js`).
// Zero auxiliary LLM calls: renders every agent's structured reasoning stream, tool calls, files read/edited,
// failed commands, same-turn retries, sub-agents, switch provenance, and per-turn token/context deltas.
// Hover or click-lock any file, error, retry, sub-agent, reasoning block, or switch badge to illuminate connected
// turns and `.message-rail` ticks across the full session.

import { effortWord } from '../model-picker.js';

if (!document.getElementById('conversation-trace-style')) {
  const sheet = Object.assign(document.createElement('link'), {
    id: 'conversation-trace-style', rel: 'stylesheet', href: './final-conversation/trace.css',
  });
  document.head.append(sheet);
}

const turnTokens = usage => {
  if (!usage) return null;
  const reported = [usage.input, usage.output, usage.cacheRead, usage.cacheWrite].filter(Number.isFinite);
  return reported.length ? reported.reduce((total, count) => total + count, 0) : null;
};

const fmtTokens = n => {
  if (!Number.isFinite(n)) return '';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 10_000) return `${Math.round(n / 1_000)}k`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
};

const fmtSpan = ms => {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  return min < 60 ? `${min}m ${String(sec % 60).padStart(2, '0')}s` : `${Math.floor(min / 60)}h ${String(min % 60).padStart(2, '0')}m`;
};

const VERB_TONE = {
  Read: 'read', Find: 'read', Search: 'read', 'View image': 'read',
  Run: 'run', 'You ran': 'run',
  Edit: 'edit', Write: 'edit', Create: 'add', Delete: 'delete',
  Fetch: 'web', 'Search the web': 'web', Agent: 'agent',
};

const normPath = (view, raw) => {
  if (!raw || typeof raw !== 'string') return '';
  const cleaned = raw.trim().replace(/\/+$/, '');
  const short = view.shortPath?.(cleaned) || cleaned;
  return short.replace(/^\.\//, '');
};

const CALL_SIG_FIELDS = [
  ['command', 240],
  ['cmd', 240],
  ['file_path', 160],
  ['notebook_path', 160],
  ['path', 160],
  ['pattern', 120],
  ['query', 120],
  ['url', 160],
  ['glob', 120],
  ['description', 120],
  ['old_string', 80],
  ['new_string', 80],
];
const CALL_SIG_SKIP_KEYS = new Set(['content', 'new_string', 'old_string']);

// Matches `src/services/chat-index.ts` `stepCallSignature` 1:1 so Trace View and rail retry counts always agree.
const callSignature = step => {
  if (step.kind === 'reasoning' || step.kind === 'plan' || step.kind === 'agent') return '';
  let inputPart = '';
  const raw = step.input;
  if (typeof raw === 'string') {
    inputPart = raw.slice(0, 240);
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const picked = [];
    for (const [key, max] of CALL_SIG_FIELDS) {
      const val = raw[key];
      if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
        picked.push(`${key}=${String(val).slice(0, max)}`);
      }
    }
    if (picked.length) {
      inputPart = picked.join('|');
    } else {
      const parts = [];
      let left = 240;
      let seen = 0;
      for (const key in raw) {
        if (!Object.hasOwn(raw, key)) continue;
        if (seen >= 16 || left <= 0) break;
        seen += 1;
        if (CALL_SIG_SKIP_KEYS.has(key)) continue;
        const val = raw[key];
        if (typeof val !== 'string' && typeof val !== 'number' && typeof val !== 'boolean') continue;
        const piece = `${key}=${String(val).slice(0, Math.min(80, left))}`.slice(0, left);
        parts.push(piece);
        left -= piece.length + 1;
      }
      inputPart = parts.join('|');
    }
  } else if (Array.isArray(raw)) {
    const parts = [];
    let left = 240;
    for (let index = 0; index < raw.length && index < 8 && left > 0; index += 1) {
      const val = raw[index];
      if (typeof val !== 'string' && typeof val !== 'number' && typeof val !== 'boolean') continue;
      const piece = String(val).slice(0, Math.min(80, left));
      parts.push(piece);
      left -= piece.length + 1;
    }
    inputPart = parts.join(',');
  } else if (typeof raw === 'number' || typeof raw === 'boolean') {
    inputPart = String(raw).slice(0, 240);
  }
  const filesPart = step.files?.length
    ? step.files.slice(0, 8).map(file => file.to || file.path).filter(Boolean).join(',').slice(0, 240)
    : '';
  return `${step.kind}:${step.title}:${inputPart}${filesPart ? `|files=${filesPart}` : ''}`;
};

const errorSignature = step => {
  const input = step.input && typeof step.input === 'object' ? step.input : null;
  const cmd = typeof input?.command === 'string' ? input.command.trim().split('\n')[0].slice(0, 80) : '';
  const firstLine = String(step.output || '').split('\n').map(l => l.trim()).find(Boolean)?.slice(0, 80) || '';
  return [step.title, cmd || firstLine, Number.isInteger(step.exitCode) ? `exit ${step.exitCode}` : ''].filter(Boolean).join(': ');
};

const stepFileTouches = (view, step) => {
  const touches = [];
  const seen = new Set();
  const push = (raw, role) => {
    const key = normPath(view, raw);
    if (!key) return;
    const tag = `${role}:${key}`;
    if (seen.has(tag)) return;
    seen.add(tag);
    touches.push({ key, raw, role });
  };
  if (step.status === 'ok' || step.kind === 'agent') for (const file of step.files || []) push(file.to || file.path, 'write');
  if (step.status === 'ok') for (const src of step.sourceReads || []) push(src, 'read');
  const input = step.input && typeof step.input === 'object' ? step.input : null;
  const pathArg = typeof input?.file_path === 'string' ? input.file_path
    : typeof input?.notebook_path === 'string' ? input.notebook_path
      : typeof input?.path === 'string' ? input.path : '';
  if (pathArg) {
    const isWrite = step.kind === 'file-change' || /^(Edit|MultiEdit|Write|edit_file|write_file|NotebookEdit)$/.test(step.title || '');
    const isRead = step.kind === 'image' || /^(Read|NotebookRead|read_file)$/.test(step.title || '');
    if (isWrite && step.status === 'ok') push(pathArg, 'write');
    else if (isRead && step.status === 'ok') push(pathArg, 'read');
  }
  return touches;
};

/**
 * Deterministic O(N) causal index over ALL loaded turns AND full-chat `ConversationNavigation` rows so hover/click
 * linking connects turns across the entire session (even turns outside the bounded DOM window or not yet paged in).
 */
export function buildCausalIndex(view, entries, records, navRows) {
  const seqToTurn = new Map();
  for (const rec of records || []) {
    if (rec.turn && Number.isSafeInteger(rec.seq)) seqToTurn.set(rec.seq, rec.turn);
  }
  const entities = new Map();
  const register = (kind, key, label, turnId, role, extra = {}) => {
    if (!key || !turnId) return;
    const id = `${kind}:${key}`;
    let entry = entities.get(id);
    if (!entry) {
      entry = { id, kind, key, label, turns: new Map(), stepIds: new Set(), ...(extra.rawPath ? { rawPath: extra.rawPath } : {}) };
      entities.set(id, entry);
    }
    const prev = entry.turns.get(turnId);
    // Write/error takes precedence over read/match for visual emphasis on the turn and rail.
    if (!prev || role === 'error' || (role === 'write' && prev !== 'error')) entry.turns.set(turnId, role);
    if (extra.rawPath && !entry.rawPath) entry.rawPath = extra.rawPath;
    if (extra.stepIds) for (const sid of extra.stepIds) entry.stepIds.add(sid);
  };

  // Seed from server-side full-log navigation rows first so earlier unloaded turns participate.
  for (const row of navRows || []) {
    for (const file of row.files || []) {
      const k = normPath(view, file);
      if (k) register('file', k, k, row.turn, 'write', { rawPath: file });
    }
    for (const file of row.reads || []) {
      const k = normPath(view, file);
      if (k) register('file', k, k, row.turn, 'read', { rawPath: file });
    }
    for (const err of row.errors || []) register('error', err, err, row.turn, 'error');
    for (const sub of row.subagents || []) register('agent', sub.id, sub.name || 'Sub-agent', row.turn, 'match');
    if (row.reasoningCount > 0) register('reasoning', 'all', 'Turns with reasoning', row.turn, 'match');
    if (row.retries > 0) register('retry', 'all', 'Repeated calls', row.turn, 'error');
    if (row.switched || row.briefTurns?.length) {
      for (const srcTurn of row.briefTurns || []) {
        if (srcTurn && srcTurn !== row.turn) register('switch', row.turn, 'Carried into switch brief', srcTurn, 'match');
      }
      register('switch', row.turn, 'Switch brief handoff', row.turn, 'write');
    }
  }

  // Collect per-turn identical tool calls so only genuine same-turn retries (not re-reading a file turns later) flag as Retry.
  const turnCalls = new Map();
  for (const entry of entries || []) {
    if (entry.loose) continue;
    for (const item of entry.items || []) {
      if (item.type !== 'step') continue;
      const sig = callSignature(item);
      if (sig) {
        const key = `${entry.id}\0${sig}`;
        let arr = turnCalls.get(key);
        if (!arr) { arr = []; turnCalls.set(key, arr); }
        arr.push({ turnId: entry.id, sig, step: item });
      }
    }
  }

  for (const entry of entries || []) {
    if (entry.loose) continue;
    for (const item of entry.items || []) {
      if (item.type !== 'step') continue;
      if (item.kind === 'reasoning') {
        register('reasoning', 'all', 'Turns with reasoning', entry.id, 'match', { stepIds: [item.id] });
      }
      if (item.kind === 'agent') {
        const input = item.input && typeof item.input === 'object' ? item.input : null;
        const name = String(item.title || input?.description || input?.type || 'Sub-agent').trim();
        register('agent', item.id, name, entry.id, 'match', { stepIds: [item.id] });
      }
      for (const touch of stepFileTouches(view, item)) {
        register('file', touch.key, touch.key, entry.id, touch.role, { rawPath: touch.raw, stepIds: [item.id] });
      }
      if (item.status === 'failed') {
        const err = errorSignature(item);
        if (err) register('error', err, err, entry.id, 'error', { stepIds: [item.id] });
      }
    }
    if (entry.end?.status === 'failed' && entry.end.error?.message) {
      const err = entry.end.error.message.split('\n')[0].slice(0, 80);
      register('error', err, err, entry.id, 'error');
    }
    if (entry.switched) {
      register('switch', entry.id, `Switch to ${view.agentName(entry.agent)}`, entry.id, 'write');
    }
  }

  // Register repeated identical tool calls within a turn (2+ identical calls in one turn).
  const retryStepIds = new Set();
  const retryCounts = new Map();
  for (const [turnCallKey, list] of turnCalls.entries()) {
    if (list.length < 2) continue;
    const { sig, step: sample } = list[0];
    const shown = view.stepView?.(sample);
    const label = `${shown?.verb || sample.title}${shown?.detail ? ` ${String(shown.detail).slice(0, 50)}` : ''}`;
    retryCounts.set(turnCallKey, list.length);
    for (const { turnId, step } of list) {
      retryStepIds.add(step.id);
      register('retry', sig, `Retry: ${label}`, turnId, 'error', { stepIds: [step.id] });
      // Every repeated call at once, for the header's retries count.
      register('retry', 'all', 'Repeated calls', turnId, 'error', { stepIds: [step.id] });
    }
  }

  return { entities, retryStepIds, retryCounts, seqToTurn };
}

const RETRY_ALL = 'retry:all';

// Pinned excerpts painted on Trace View's cards, in every chat pane showing it: `CSS.highlights` is the document's, so
// one highlight holds every shown view's ranges. Only Trace View paints them; a chat at rest shows no pin.
const pinViews = new Set();
function syncPinHighlights() {
  if (typeof Highlight !== 'function' || typeof CSS === 'undefined' || !CSS.highlights) return;
  const ranges = [];
  for (const rangesOf of pinViews) ranges.push(...rangesOf());
  if (ranges.length) {
    const highlight = new Highlight(...ranges);
    highlight.priority = 0;
    CSS.highlights.set('poly-brief-pin', highlight);
  } else CSS.highlights.delete('poly-brief-pin');
}
const pinBytes = text => new TextEncoder().encode(text).length;

export function createTraceView(view, { onClose, onFocus, onOpenRewind, onOpenBrief, onRevealMessage, onCardsDrawn, onPage, hasEarlier, hasLater, menu, rangeOf }) {
  const { poly, make, button, svg } = view;
  const root = make('div', 'trace-root');
  root.setAttribute('aria-label', 'Trace View');
  root.hidden = true;
  // The cards drawn again: their pinned excerpts painted again, then the chat's own follow-ups (Find).
  const cardsDrawn = () => { syncPinHighlights(); onCardsDrawn?.(); };

  let activeFilter = 'all';
  let currentIndex = null;
  let currentFocus = null;
  let suppressHoverUntil = 0;
  let expandedSteps = new Set();
  let expandedThoughts = new Set();
  let expandedReplies = new Set();
  let expandedPrompts = new Set();
  let stepOutputs = new Map();
  let liveStopBusy = false;
  let liveTimer = 0;

  let lastEntries = [];
  let lastChat = null;
  let lastRecords = [];
  let lastLive = null;
  let lastLiveTurnId = null;
  let lastLiveStartedAt = null;
  let lastNavRows = [];
  let lastNavRowsRef = null;
  let navRev = 0;
  const ordinal = new Map();
  const switches = new Map();
  function takeNavigation(rows) {
    if (rows !== lastNavRowsRef) {
      lastNavRowsRef = rows;
      navRev += 1;
      ordinal.clear();
      switches.clear();
      for (const row of rows) {
        if (!ordinal.has(row.turn)) ordinal.set(row.turn, ordinal.size + 1);
        if (row.switchedFrom) switches.set(row.turn, row.switchedFrom);
      }
    }
    lastNavRows = rows;
    // The first turn on a page may have switched from an agent no longer in the window.
    for (const entry of lastEntries) if (switches.has(entry.id)) entry.switched = switches.get(entry.id);
  }
  let lastRenderSig = '';
  let lastLiveStreamSig = '';
  let lastLiveCardSig = '';
  let lastStatsInputSig = '';

  // Persistent DOM scaffolding so live updates and hover/click focus never thrash scroll or selection.
  const bar = make('header', 'trace-bar');
  const barTop = make('div', 'trace-bar-top');
  const barTitle = make('span', 'trace-bar-title');
  barTitle.append(svg('trace'), make('span', '', 'Trace View'));
  const statsHost = make('div', 'trace-stats');
  // The counts are kept and updated in place (`drawStats`): a live turn redraws them on every step, and WebKit fires no
  // click on a button replaced between its press and release. Only a count appearing or going adds or removes a node.
  const metricsNode = make('span', 'trace-metrics');
  metricsNode.append(document.createTextNode(''));
  statsHost.append(metricsNode);
  const pillNodes = new Map();
  const PILL_ORDER = ['errors', 'retries', 'pinned', 'thoughts'];
  const setText = (node, text) => {
    const words = node.firstChild;
    if (words?.nodeType === Node.TEXT_NODE && !words.nextSibling) { if (words.data !== text) words.data = text; } else node.textContent = text;
  };
  const barControls = make('div', 'trace-bar-controls');
  const filtersHost = make('div', 'trace-filters');
  filtersHost.setAttribute('role', 'group');
  filtersHost.setAttribute('aria-label', 'Filter turns');
  const exitBtn = button('btn btn-small', 'Exit Trace', () => onClose?.());
  // The key in force, as the chat bar's button shows it (`shell.js` `drawTrace`); read again each time the view shows.
  const drawExitTitle = () => {
    const key = poly.commands.keyLabel?.('chat.trace');
    exitBtn.title = key ? `Return to normal chat (${key})` : 'Return to normal chat';
  };
  drawExitTitle();
  barControls.append(filtersHost, exitBtn);
  barTop.append(barTitle, statsHost, barControls);

  const focusBar = make('div', 'trace-focus-bar');
  focusBar.hidden = true;
  const focusBadge = make('span', 'trace-focus-badge');
  const focusLabel = make('span', 'trace-focus-label');
  const focusCount = make('span', 'trace-focus-count');
  const focusActions = make('div', 'trace-focus-actions');
  focusBar.append(focusBadge, focusLabel, focusCount, focusActions);
  bar.append(barTop, focusBar);

  const cardsHost = make('div', 'trace-cards');

  // Persistent Live Reasoning Monitor (no duplicate composer — Poly's full composer stays directly below).
  const livePanel = make('section', 'trace-live-panel');
  livePanel.hidden = true;
  livePanel.setAttribute('aria-label', 'Live reasoning monitor');
  const liveHead = make('div', 'trace-live-head');
  const livePulse = make('span', 'trace-live-pulse');
  const livePhase = make('span', 'trace-live-phase');
  const liveWho = make('span', 'trace-live-who');
  const liveTime = make('span', 'trace-live-time');
  const stopRewindBtn = button('btn btn-small trace-stop-rewind', 'Stop & Rewind', () => {
    if (liveStopBusy || !lastLiveTurnId) return;
    liveStopBusy = true;
    stopRewindBtn.disabled = true;
    stopRewindBtn.textContent = 'Stopping…';
    Promise.resolve(stopAndRewind(lastLiveTurnId, stopRewindBtn))
      .finally(() => {
        liveStopBusy = false;
        stopRewindBtn.disabled = false;
        stopRewindBtn.textContent = 'Stop & Rewind';
      });
  });
  stopRewindBtn.title = 'Stop this turn and open Rewind';
  // Stops the running turn by the chat's own Stop, waits for it to end, then opens Rewind for that turn.
  async function stopAndRewind(turnId, anchor) {
    const chatId = view.chat()?.id;
    if (!chatId || !turnId || view.chat()?.turn?.id !== turnId) return;
    let fallbackPoint = null;
    if (anchor instanceof Element) {
      const r = anchor.getBoundingClientRect();
      if (r.width > 0 || r.height > 0) fallbackPoint = { x: r.left, y: r.top };
    }
    try {
      await poly.post(view.chatPath(chatId, 'stop'), {});
      view.announce('Stopping turn to rewind…');
      await new Promise(resolve => {
        if (view.chat()?.status !== 'running') { resolve(); return; }
        let done = false;
        const finish = () => { if (done) return; done = true; clearTimeout(timer); off?.(); resolve(); };
        const off = poly.on('chat', () => { if (poly.state.chatId !== chatId || view.chat()?.status !== 'running') finish(); });
        const timer = setTimeout(finish, 10_000);
      });
      if (poly.state.chatId !== chatId) return;
      if (view.chat()?.status === 'running') { view.fail('Turn is still stopping — click Rewind once it finishes.'); return; }
      const cardBtn = cardsHost.querySelector(`.trace-card[data-turn="${CSS.escape(turnId)}"] .trace-head-btn`);
      const cardRect = cardBtn ? cardBtn.getBoundingClientRect() : null;
      const anchorRect = anchor instanceof Element && anchor.isConnected ? anchor.getBoundingClientRect() : null;
      const resolvedAnchor = (cardRect && (cardRect.width > 0 || cardRect.height > 0) ? cardBtn : null)
        || (anchorRect && (anchorRect.width > 0 || anchorRect.height > 0) ? anchor : fallbackPoint || anchor);
      await onOpenRewind?.(resolvedAnchor, turnId);
    } catch (error) { view.fail(error); }
  }
  const liveEnd = make('div', 'trace-live-end');
  liveEnd.append(liveTime, stopRewindBtn);
  liveHead.append(livePulse, livePhase, liveWho, liveEnd);
  const liveStream = make('div', 'trace-live-stream markdown');
  livePanel.append(liveHead, liveStream);

  root.append(bar, cardsHost, livePanel);

  // ---- Pinning, Trace View's alone: right-click on text selected in a card --------------------------------------------
  async function pinSelection({ chatId, recordSeq, quote, role }) {
    try {
      await poly.post(view.chatPath(chatId, 'brief-pins'), { recordSeq, quote, role });
      poly.ui.toast('Pinned to switch brief', { action: 'Open Brief', run: () => poly.brief.open() });
      view.announce('Pinned to switch brief');
    } catch (error) { view.fail(error); }
  }
  async function unpinSelection(chatId, pinId) {
    try {
      await poly.post(view.chatPath(chatId, 'brief-unpin'), { id: pinId });
      poly.ui.toast('Unpinned from switch brief');
      view.announce('Unpinned from switch brief');
    } catch (error) { view.fail(error); }
  }
  // Copy, Pin to (or Unpin from) the switch brief, and on a reply the chat's own Add to chat and Ask in side chat.
  root.addEventListener('contextmenu', event => {
    if (event.defaultPrevented || !menu) return;
    const targetEl = event.target instanceof Element ? event.target : null;
    if (!targetEl) return;
    const rawSeqBox = targetEl.closest('[data-seq]');
    const seqBox = rawSeqBox && root.contains(rawSeqBox) ? rawSeqBox : null;
    const rawReply = targetEl.closest('.message-reply');
    const reply = rawReply && root.contains(rawReply) ? rawReply : null;
    if (!seqBox && !reply) return;
    const replyText = reply ? menu.selection(event, reply) : '';
    const seqText = seqBox ? (seqBox === reply ? replyText : menu.selection(event, seqBox)) : '';
    const text = seqText || replyText;
    if (!text.trim()) return;
    const chat = view.chat();
    const quote = seqText.trim();
    const quoteBytes = quote ? pinBytes(quote) : 0;
    const recordSeq = seqBox ? Number(seqBox.dataset.seq) : NaN;
    const record = seqBox ? menu.record(recordSeq) : null;
    const pinnable = (record?.type === 'message' && !record.displayOnly && (!record.autoReview || record.autoReview.approved))
      || (record?.type === 'step' && record.kind !== 'plan') || (record?.type === 'turn' && typeof record.words === 'string');
    const canPin = Boolean(chat && !chat.archived && pinnable && quoteBytes > 0);
    const hasReplyActions = Boolean(replyText.trim());
    if (!canPin && !hasReplyActions) return;
    event.preventDefault();
    const items = [menu.copy(text)];
    if (canPin) {
      const role = record.type === 'step' ? 'step' : record.type === 'turn' || record.role === 'user' ? 'user' : 'assistant';
      const existing = (chat.briefPins || []).find(pin => pin.recordSeq === recordSeq && pin.quote === quote);
      items.push('-', existing
        ? { label: 'Unpin from switch brief', run: () => unpinSelection(chat.id, existing.id) }
        : { label: 'Pin to switch brief', disabled: quoteBytes > 2000, title: quoteBytes > 2000 ? 'Select up to 2 KB of text' : '', run: () => pinSelection({ chatId: chat.id, recordSeq, quote, role }) });
    }
    if (hasReplyActions) items.push('-', { label: 'Add to chat', run: () => menu.addToChat(replyText) }, { label: 'Ask in side chat', run: () => menu.askInSide(replyText) });
    poly.ui.menu(event, items);
  });
  // This view's pinned excerpts as ranges, while it shows on screen.
  function pinRanges() {
    if (root.hidden || !root.isConnected || !rangeOf) return [];
    if (poly.tabs?.isShown && !poly.tabs.isShown('chat')) return [];
    const out = [];
    for (const pin of view.chat()?.briefPins || []) {
      if (!Number.isSafeInteger(pin.recordSeq)) continue;
      const container = cardsHost.querySelector(`[data-seq="${pin.recordSeq}"]`);
      if (!container) continue;
      const words = container.querySelector('.message-text') || container;
      const match = rangeOf(words, pin.quote) || rangeOf(words, pin.quote.split('\n').map(line => line.trim()).find(Boolean) || '');
      if (match) out.push(match);
    }
    return out;
  }
  pinViews.add(pinRanges);

  const FILTERS = [
    { id: 'all', label: 'All' },
    { id: 'reasoning', label: 'Reasoning' },
    { id: 'errors', label: 'Errors' },
    { id: 'files', label: 'Files' },
    { id: 'switches', label: 'Switches' },
  ];

  function setFilter(id) {
    activeFilter = id;
    drawFilters();
    drawCards();
    lastRenderSig = computeRenderSignature(lastEntries, lastChat, lastRecords, lastLive, lastNavRows);
    applyCausal(currentFocus);
    cardsDrawn();
  }

  function drawFilters() {
    filtersHost.replaceChildren(...FILTERS.map(item => {
      const btn = button('trace-filter', item.label, () => {
        if (activeFilter !== item.id) setFilter(item.id);
      });
      btn.setAttribute('aria-pressed', String(activeFilter === item.id));
      return btn;
    }));
  }
  drawFilters();

  function triggerHover(entityId) {
    if (currentFocus?.locked) return;
    if (entityId && Date.now() < suppressHoverUntil) return;
    if (!entityId) { onFocus?.(null); return; }
    const entity = currentIndex?.entities.get(entityId);
    if (!entity) return;
    onFocus?.({ ...entity, locked: false });
  }

  function triggerLock(entityId) {
    if (currentFocus?.locked && currentFocus.id === entityId) {
      suppressHoverUntil = Date.now() + 250;
      onFocus?.(null);
      return;
    }
    const entity = currentIndex?.entities.get(entityId);
    if (!entity) return;
    onFocus?.({ ...entity, locked: true });
  }

  function bindChip(node, entityId) {
    node.dataset.causalId = entityId;
    node.addEventListener('mouseenter', () => triggerHover(entityId));
    node.addEventListener('mouseleave', () => triggerHover(null));
    node.addEventListener('click', event => {
      event.stopPropagation();
      triggerLock(entityId);
    });
  }

  // A lock follows its entity, never the set of turns that happened to exist at click time.
  // Publish a replacement to both the cards and the rail whenever the index changes.
  function syncFocus(focus) {
    if (!focus?.locked) return applyCausal(focus);
    const entity = currentIndex.entities.get(focus.id);
    if (entity?.turns === focus.turns) return applyCausal(focus);
    onFocus(entity ? { ...entity, locked: true } : null);
  }

  function applyCausal(focus) {
    if (currentFocus?.locked && !focus) suppressHoverUntil = Date.now() + 250;
    currentFocus = focus || null;
    pillNodes.get('retries')?.setAttribute('aria-pressed', String(Boolean(focus?.locked && focus.id === RETRY_ALL)));
    const hasFocus = Boolean(focus && focus.turns?.size);
    // Only reveal the Focus Banner on click-lock so hovering a chip never shifts cards vertically under the pointer.
    focusBar.hidden = !(hasFocus && focus.locked);
    if (hasFocus && focus.locked) {
      const kindNames = { file: 'File', error: 'Error', retry: 'Retry', agent: 'Sub-agent', switch: 'Switch', reasoning: 'Reasoning' };
      focusBadge.textContent = `${kindNames[focus.kind] || 'Focus'} · Locked`;
      focusBadge.dataset.kind = focus.kind;
      focusLabel.textContent = focus.label;
      focusLabel.title = focus.rawPath || focus.label;
      const n = focus.turns.size;
      const writes = [...focus.turns.values()].filter(v => v === 'write').length;
      const reads = [...focus.turns.values()].filter(v => v === 'read').length;
      const detail = focus.kind === 'file' ? ` (${[reads ? `${reads} read` : '', writes ? `${writes} edit` : ''].filter(Boolean).join(' · ')})` : '';
      focusCount.textContent = `${n} connected ${n === 1 ? 'turn' : 'turns'}${detail}`;
      const actions = [];
      if (focus.kind === 'file' && focus.rawPath && view.openReference) {
        actions.push(button('btn btn-small', 'Open file', () => view.openReference(focus.rawPath)));
      }
      if (focus.kind === 'switch' && focus.key) {
        actions.push(button('btn btn-small', 'Inspect Brief', () => onOpenBrief?.(focus.key)));
      }
      const clearBtn = button('btn btn-small', 'Clear', () => onFocus?.(null));
      clearBtn.title = 'Clear lock (Esc)';
      actions.push(clearBtn);
      focusActions.replaceChildren(...actions);
    }

    for (const card of cardsHost.querySelectorAll('.trace-card')) {
      const tid = card.dataset.turn;
      if (!hasFocus) {
        card.classList.remove('is-causal-hit', 'is-causal-dim');
        delete card.dataset.causalRole;
      } else {
        const role = focus.turns.get(tid);
        card.classList.toggle('is-causal-hit', Boolean(role));
        card.classList.toggle('is-causal-dim', !role);
        if (role) card.dataset.causalRole = role; else delete card.dataset.causalRole;
      }
    }
    for (const chip of cardsHost.querySelectorAll('[data-causal-id]')) {
      chip.classList.toggle('is-active', Boolean(hasFocus && chip.dataset.causalId === focus.id));
    }
    for (const stepNode of cardsHost.querySelectorAll('.trace-step[data-step-id]')) {
      const hit = Boolean(hasFocus && focus.stepIds?.has(stepNode.dataset.stepId));
      stepNode.classList.toggle('is-causal-step', hit);
    }
  }

  function stepDetailRow(step, turn) {
    const shown = view.stepView?.(step) || { verb: step.title || step.kind, detail: '', output: step.output || '' };
    if (shown.skip) return null;
    const isRetry = Boolean(currentIndex?.retryStepIds.has(step.id));
    const sig = callSignature(step);
    const retryCount = sig && turn?.id ? currentIndex?.retryCounts.get(`${turn.id}\0${sig}`) || 0 : 0;
    const isFailed = step.status === 'failed';
    const box = make('div', `trace-step${isFailed ? ' is-failed' : ''}`);
    box.dataset.stepId = step.id;
    if (Number.isSafeInteger(step.seq)) {
      box.dataset.seq = String(step.seq);
      box.dataset.pinRole = 'step';
    }
    const tone = VERB_TONE[shown.verb] || (step.kind === 'agent' ? 'agent' : '');
    if (tone) box.dataset.tone = tone;

    const iconName = step.kind === 'command' ? 'terminal'
      : step.kind === 'file-change' ? 'pencil'
        : step.kind === 'agent' ? 'agent'
          : step.kind === 'search' ? 'globe'
            : shown.verb === 'Read' ? 'file' : 'tool';

    const expandable = Boolean(shown.output || step.output);
    const isOpen = expandedSteps.has(step.seq);
    const row = make('div', 'trace-step-row');
    const main = make(expandable ? 'button' : 'div', expandable ? 'trace-step-toggle' : 'trace-step-main');
    if (expandable) {
      main.type = 'button';
      main.setAttribute('aria-expanded', String(isOpen));
    }
    main.append(svg(iconName), make('span', 'trace-step-verb', shown.verb || step.title || 'Step'));
    const detailText = shown.files?.length
      ? shown.files.map(f => view.shortPath?.(f.path) || f.path).join(', ')
      : shown.cmd || shown.detail || '';
    if (detailText) {
      const detail = make('span', 'trace-step-detail', detailText);
      detail.title = shown.title || detailText;
      main.append(detail);
    }
    row.append(main);
    if (isRetry && retryCount >= 2) {
      const retryChip = button('trace-chip', '', null);
      retryChip.dataset.kind = 'retry';
      retryChip.append(make('span', 'trace-chip-name', `Retry ×${retryCount}`));
      retryChip.title = 'Repeated tool call in this turn — click to highlight all occurrences';
      bindChip(retryChip, `retry:${sig}`);
      row.append(retryChip);
    }
    if (isFailed) {
      const errSig = errorSignature(step);
      const errBadge = button('trace-chip', '', null);
      errBadge.dataset.kind = 'error';
      errBadge.append(make('span', 'trace-chip-name', Number.isInteger(step.exitCode) ? `exit ${step.exitCode}` : 'failed'));
      errBadge.title = `Error: ${errSig}\nClick to highlight matching failures`;
      if (errSig) bindChip(errBadge, `error:${errSig}`);
      row.append(errBadge);
    }
    if (Number.isFinite(step.ms)) row.append(make('span', 'trace-time', fmtSpan(step.ms)));
    if (step.kind === 'agent') {
      const openSub = button('btn btn-small', 'Open', event => {
        event.stopPropagation();
        poly.background?.open?.({ id: step.id, kind: 'agent', agent: step.agent || turn.agent, title: step.title || 'Sub-agent', state: step.status === 'failed' ? 'failed' : 'done' });
      });
      row.append(openSub);
    }
    box.append(row);

    if (expandable) {
      const outputNode = make('pre', 'trace-step-output');
      outputNode.hidden = !isOpen;
      const fillOutput = target => {
        const full = stepOutputs.get(step.seq) ?? shown.output ?? step.output ?? '';
        target.textContent = full || '(no output)';
      };
      if (isOpen) fillOutput(outputNode);
      main.addEventListener('click', async () => {
        if (expandedSteps.has(step.seq)) {
          expandedSteps.delete(step.seq);
          main.setAttribute('aria-expanded', 'false');
          outputNode.hidden = true;
          return;
        }
        expandedSteps.add(step.seq);
        main.setAttribute('aria-expanded', 'true');
        outputNode.hidden = false;
        fillOutput(outputNode);
        if (Number.isSafeInteger(step.seq) && Number.isSafeInteger(step.outputLength) && step.outputLength > String(step.output || '').length && !stepOutputs.has(step.seq)) {
          try {
            const chatId = poly.state.chatId;
            if (chatId) {
              const res = await poly.get(`${view.chatPath(chatId, 'output')}?seq=${step.seq}`);
              if (typeof res?.output === 'string' && poly.state.chatId === chatId) {
                stepOutputs.set(step.seq, res.output);
                if (expandedSteps.has(step.seq)) {
                  const liveOut = cardsHost.querySelector(`.trace-step[data-step-id="${CSS.escape(step.id)}"] > .trace-step-output`);
                  if (liveOut) liveOut.textContent = res.output;
                }
              }
            }
          } catch (error) { view.fail(error); }
        }
      });
      box.append(outputNode);
    }
    return box;
  }

  // A message the person sent while the turn ran, where the chat draws it among the steps, labelled as the chat does.
  function noteRow(message) {
    const words = String(message.from?.text ?? message.text ?? '');
    if (!words.trim()) return null;
    const box = make('div', 'trace-note');
    box.dataset.pinRole = 'user';
    if (Number.isSafeInteger(message.seq)) box.dataset.seq = String(message.seq);
    if (message.id) box.dataset.traceNote = message.id;
    const label = message.steer ? 'Added while working' : message.from ? `From ${message.from.name}` : '';
    if (label) box.append(make('div', 'trace-note-label', label));
    const body = make('div', 'message-text markdown');
    view.markdown(body, words);
    box.append(body);
    return box;
  }

  // An agent's reply: the card's last one, or each of an imported session's in its place (`turnParts`).
  function replyRow(reply, turn) {
    const text = String(reply.text || '');
    if (!text.trim()) return null;
    const repBox = make('div', 'trace-reply message-reply');
    repBox.dataset.pinRole = 'assistant';
    if (Number.isSafeInteger(reply.seq)) repBox.dataset.seq = String(reply.seq);
    const repHead = make('div', 'trace-reply-head');
    repHead.append(make('span', '', `${view.agentName(reply.agent || turn.agent)} reply`));
    const isLong = text.length > 260 || text.split('\n').length > 4;
    const repBody = make('div', `trace-reply-body message-text markdown${isLong && !expandedReplies.has(reply.id) ? ' is-clamped' : ''}`);
    if (isLong) {
      const toggle = button('link-btn', expandedReplies.has(reply.id) ? 'Collapse' : 'Show full reply', () => {
        if (expandedReplies.has(reply.id)) expandedReplies.delete(reply.id); else expandedReplies.add(reply.id);
        repBody.classList.toggle('is-clamped', !expandedReplies.has(reply.id));
        toggle.textContent = expandedReplies.has(reply.id) ? 'Collapse' : 'Show full reply';
      });
      repHead.append(toggle);
    }
    view.markdown(repBody, text);
    repBox.append(repHead, repBody);
    return repBox;
  }

  function turnParts(turn, live) {
    const running = live?.id === turn.id;
    const items = turn.items || [];
    const reasoning = items.filter(item => item.type === 'step' && item.kind === 'reasoning');
    const liveReasoning = running ? (live.steps || []).filter(s => s.kind === 'reasoning') : [];
    const allReasoning = [...reasoning, ...liveReasoning.map(s => ({ ...s, status: 'running', isLive: true }))];
    const toolSteps = items.filter(item => item.type === 'step' && item.kind !== 'reasoning' && item.kind !== 'plan');
    const said = item => item.type === 'message' && item.role === 'assistant' && !item.displayOnly;
    // An imported session's turn is that session's whole exchange, which the chat draws in order (`conversation.js`
    // `turnsOf`, `drawTurn`): each of its replies takes its place among its messages and steps, and none is the card's
    // one reply. Any other turn: its last reply, after the steps.
    const imported = turn.cause === 'import';
    const reply = imported ? null : items.findLast(said) || null;
    const replies = imported ? items.filter(said) : reply ? [reply] : [];
    // The steps and the messages the person sent while the turn ran, in the order the chat draws them.
    const timeline = items.filter(item => (item.type === 'step' && item.kind !== 'reasoning' && item.kind !== 'plan')
      || (item.type === 'message' && item.role === 'user') || (imported && said(item)));
    return { running, allReasoning, toolSteps, reply, replies, timeline };
  }

  function matchesFilter(turn, steps, reasoning) {
    if (activeFilter === 'all') return true;
    if (activeFilter === 'reasoning') return reasoning.length > 0;
    if (activeFilter === 'errors') return turn.end?.status === 'failed' || steps.some(s => s.status === 'failed');
    if (activeFilter === 'files') return turn.files.size > 0 || steps.some(s => stepFileTouches(view, s).length > 0);
    if (activeFilter === 'switches') return Boolean(turn.switched);
    return true;
  }

  function drawStats(entries, pins) {
    const turns = entries.filter(e => !e.loose);
    let thoughts = 0;
    let tools = 0;
    let errors = 0;
    let retries = 0;
    let subagents = 0;
    let totalTokens = null;
    const files = new Set();
    for (const t of turns) {
      if (t.end?.status === 'failed') errors += 1;
      for (const f of t.files.keys()) files.add(normPath(view, f));
      for (const item of t.items || []) {
        if (item.type !== 'step') continue;
        if (item.kind === 'reasoning') thoughts += 1;
        else if (item.kind === 'agent') subagents += 1;
        else if (item.kind !== 'plan') {
          tools += 1;
          if (item.status === 'failed') errors += 1;
          for (const touch of stepFileTouches(view, item)) files.add(touch.key);
        }
      }
      const tokens = turnTokens(t.end?.usage);
      if (tokens !== null) totalTokens = (totalTokens ?? 0) + tokens;
    }
    for (const count of currentIndex?.retryCounts?.values() || []) retries += Math.max(0, count - 1);

    // Compact inline metrics readout for neutral counts; semantic badges reserved for notable signals.
    const metrics = [
      `${turns.length} ${turns.length === 1 ? 'turn' : 'turns'}${hasEarlier() || hasLater() ? ' on this page' : ''}`,
      ...(tools ? [`${tools} ${tools === 1 ? 'tool' : 'tools'}`] : []),
      ...(files.size ? [`${files.size} ${files.size === 1 ? 'file' : 'files'}`] : []),
      ...(subagents ? [`${subagents} ${subagents === 1 ? 'sub-agent' : 'sub-agents'}`] : []),
      ...(totalTokens !== null ? [`${fmtTokens(totalTokens)} tok`] : []),
    ];
    // The notable counts are buttons: errors and thoughts toggle their filter, retries locks focus on every repeated
    // call (click again or Esc clears), and pinned opens the Brief tab, where the pins are listed.
    const flip = id => setFilter(activeFilter === id ? 'all' : id);
    const badges = [
      ...(errors ? [{ id: 'errors', text: `${errors} ${errors === 1 ? 'error' : 'errors'}`, tone: 'danger', tip: 'Show only turns with errors',
        pressed: activeFilter === 'errors', run: () => flip('errors') }] : []),
      ...(retries ? [{ id: 'retries', text: `${retries} ${retries === 1 ? 'retry' : 'retries'}`, tone: 'warn', tip: 'Highlight repeated calls',
        pressed: Boolean(currentFocus?.locked && currentFocus.id === RETRY_ALL), run: () => triggerLock(RETRY_ALL) }] : []),
      ...(pins.length ? [{ id: 'pinned', text: `${pins.length} pinned`, tone: 'accent', tip: 'Show pinned excerpts', run: () => poly.brief.open() }] : []),
      ...(thoughts ? [{ id: 'thoughts', text: `${thoughts} ${thoughts === 1 ? 'thought' : 'thoughts'}`, tip: 'Show only turns with reasoning',
        pressed: activeFilter === 'reasoning', run: () => flip('reasoning') }] : []),
    ];
    setText(metricsNode, metrics.join(' · '));
    const wanted = new Map(badges.map(b => [b.id, b]));
    for (const [at, id] of PILL_ORDER.entries()) {
      const b = wanted.get(id);
      let node = pillNodes.get(id);
      if (!b) { node?.remove(); pillNodes.delete(id); continue; }
      if (!node) {
        node = button('trace-stat-badge', b.text, b.run);
        node.dataset.pill = id;
        node.title = b.tip;
        if (b.tone) node.dataset.tone = b.tone;
        // In its place among the others, which stay where they are.
        statsHost.insertBefore(node, PILL_ORDER.slice(at + 1).map(other => pillNodes.get(other)).find(Boolean) || null);
        pillNodes.set(id, node);
      }
      setText(node, b.text);
      if (b.pressed !== undefined && node.getAttribute('aria-pressed') !== String(b.pressed)) node.setAttribute('aria-pressed', String(b.pressed));
    }
  }

  function buildTurnCard(turn, turnNum, chat, live, pins) {
    const { running, allReasoning, toolSteps, reply, timeline } = turnParts(turn, live);
    const turnPins = pins.filter(pin => currentIndex?.seqToTurn.get(pin.recordSeq) === turn.id);
    const failed = turn.end?.status === 'failed' || toolSteps.some(s => s.status === 'failed');
    const card = make('article', `trace-card${running ? ' is-live' : ''}${failed ? ' is-failed' : ''}${turn.switched ? ' is-switched' : ''}`);
    card.dataset.turn = turn.id;
    // Use data attribute rather than DOM id so Compare/Split panes never collide on duplicate ids.
    if (turn.prompt?.id) card.dataset.traceMsg = turn.prompt.id;

    // Header
    const head = make('div', 'trace-card-head');
    const idBadge = turnNum ? make('span', 'trace-turn-id', `#${turnNum}`) : null;
    const who = make('span', 'trace-turn-agent');
    if (turn.agent) who.append(view.mark(turn.agent), make('span', '', view.agentName(turn.agent)));
    const model = turn.model || (running ? live?.model : turn.end?.effectiveModel) || null;
    const modelLabel = model ? view.composer?.picker?.modelName?.(turn.agent, model) || model : '';
    // The chat's own word for the effort (`effortWord`: low is "Light"), one name per thing.
    const effortLabel = turn.effort ? effortWord(turn.effort) : '';
    const modelSpan = modelLabel ? make('span', 'trace-turn-model', `${modelLabel}${effortLabel ? ` · ${effortLabel}` : ''}`) : null;
    if (idBadge) head.append(idBadge);
    head.append(who, ...(modelSpan ? [modelSpan] : []));

    if (turn.switched) {
      const sw = button('trace-switch-badge', `Switched from ${view.agentName(turn.switched)}`, null);
      sw.title = 'Hover or click to highlight turns carried into this switch brief';
      bindChip(sw, `switch:${turn.id}`);
      const inspect = button('link-btn trace-switch-brief', 'Brief', event => {
        event.stopPropagation();
        onOpenBrief?.(turn.id);
      });
      inspect.title = 'Inspect the switch brief sent on this turn';
      head.append(sw, inspect);
    }

    const meta = make('div', 'trace-card-meta');
    if (turn.end?.usage) {
      const u = turn.end.usage;
      const total = turnTokens(u);
      if (total !== null) {
        const ctxPct = turn.end.context?.percent;
        const ctxWord = turn.end.context?.sense === 'left' ? 'left' : 'ctx';
        const label = `+${fmtTokens(total)} tok${Number.isFinite(ctxPct) ? ` · ${Math.round(ctxPct)}% ${ctxWord}` : ''}`;
        const delta = make('span', 'trace-delta-badge', label);
        const tipLines = [
          Number.isFinite(u.input) ? `Input: ${u.input.toLocaleString()}` : null,
          Number.isFinite(u.output) ? `Output: ${u.output.toLocaleString()}` : null,
          Number.isFinite(u.cacheRead) ? `Cache read: ${u.cacheRead.toLocaleString()}` : null,
          Number.isFinite(u.cacheWrite) ? `Cache write: ${u.cacheWrite.toLocaleString()}` : null,
          Number.isFinite(u.reasoning) ? `Reasoning: ${u.reasoning.toLocaleString()}` : null,
          Number.isFinite(u.costUSD) ? `Cost: $${u.costUSD.toFixed(4)}` : null,
        ].filter(Boolean).join('\n');
        if (tipLines) delta.title = tipLines;
        meta.append(delta);
      }
    }
    const started = Date.parse(turn.at || turn.prompt?.at || '');
    const ended = Date.parse(turn.end?.at || '');
    if (Number.isFinite(started) && Number.isFinite(ended) && ended >= started) {
      meta.append(make('span', 'trace-time', fmtSpan(ended - started)));
    }
    if (turn.end?.status === 'failed') {
      const st = make('span', 'trace-status-badge', 'Failed');
      st.dataset.tone = 'danger';
      meta.append(st);
    } else if (turn.end?.status === 'interrupted') {
      const st = make('span', 'trace-status-badge', 'Stopped');
      st.dataset.tone = 'warn';
      meta.append(st);
    } else if (running) {
      const st = make('span', 'trace-status-badge', 'Running');
      st.dataset.tone = 'warn';
      meta.append(st);
    }
    if (!running && turn.end && chat?.status !== 'running' && !chat?.archived && ['send', 'continue'].includes(turn.cause)) {
      const rw = button('icon-btn trace-head-btn', '', () => onOpenRewind?.(rw, turn.id));
      rw.title = 'Rewind to before this turn';
      rw.setAttribute('aria-label', turnNum ? `Rewind to before turn ${turnNum}` : rw.title);
      rw.append(svg('undo'));
      meta.append(rw);
    }
    head.append(meta);
    card.append(head);

    // Prompt
    if (turn.prompt && (turn.prompt.text || turn.prompt.from?.text)) {
      const promptText = turn.prompt.from?.text ?? turn.prompt.text;
      const pBox = make('div', `trace-prompt${expandedPrompts.has(turn.id) ? ' is-expanded' : ''}`);
      pBox.dataset.pinRole = 'user';
      if (Number.isSafeInteger(turn.prompt.seq)) pBox.dataset.seq = String(turn.prompt.seq);
      const pBody = make('div', 'message-text markdown');
      view.markdown(pBody, promptText);
      pBox.append(pBody);
      if (promptText.length > 220 || promptText.split('\n').length > 3) {
        const toggle = button('link-btn trace-prompt-toggle', expandedPrompts.has(turn.id) ? 'Show less' : 'Show full prompt', () => {
          if (expandedPrompts.has(turn.id)) expandedPrompts.delete(turn.id); else expandedPrompts.add(turn.id);
          pBox.classList.toggle('is-expanded', expandedPrompts.has(turn.id));
          toggle.textContent = expandedPrompts.has(turn.id) ? 'Show less' : 'Show full prompt';
        });
        pBox.append(toggle);
      }
      card.append(pBox);
    }

    // Reasoning stream (prominent & open by default in Trace View)
    if (allReasoning.length) {
      const sec = make('div', 'trace-section');
      for (let idx = 0; idx < allReasoning.length; idx += 1) {
        const r = allReasoning[idx];
        const rKey = r.id || `${turn.id}:r:${idx}`;
        const rBox = make('div', 'trace-reasoning');
        rBox.dataset.pinRole = 'step';
        if (Number.isSafeInteger(r.seq)) rBox.dataset.seq = String(r.seq);
        if (r.isLive && r.id) rBox.dataset.liveStep = r.id;
        const rHead = make('div', 'trace-reasoning-head');
        const rLabel = r.isLive ? 'Thinking now…' : Number.isFinite(r.ms) ? `Thought for ${fmtSpan(Math.max(1000, r.ms))}` : 'Reasoning';
        rHead.append(svg('sparkle'), make('span', 'trace-reasoning-title', rLabel));
        const rChip = button('trace-chip', 'Reasoning', null);
        rChip.title = 'Click to highlight all turns with reasoning';
        bindChip(rChip, 'reasoning:all');
        rHead.append(rChip);
        const text = String(r.output || '').trim();
        const longThought = text.length > 700 || text.split('\n').length > 10;
        const rBody = make('div', `trace-reasoning-body message-text markdown${longThought && !expandedThoughts.has(rKey) ? ' is-clamped' : ''}`);
        if (text) view.markdown(rBody, text);
        else rBody.textContent = r.isLive ? 'Streaming reasoning…' : 'No reasoning text reported.';
        rBox.append(rHead, rBody);
        if (longThought) {
          const toggle = button('link-btn', expandedThoughts.has(rKey) ? 'Collapse reasoning' : 'Expand full reasoning', () => {
            if (expandedThoughts.has(rKey)) expandedThoughts.delete(rKey); else expandedThoughts.add(rKey);
            rBody.classList.toggle('is-clamped', !expandedThoughts.has(rKey));
            toggle.textContent = expandedThoughts.has(rKey) ? 'Collapse reasoning' : 'Expand full reasoning';
          });
          rBox.append(toggle);
        }
        sec.append(rBox);
      }
      card.append(sec);
    }

    // Tool calls, file changes, failures, retries, sub-agents, and each message sent while the turn ran in its place
    if (timeline.length) {
      const list = make('div', 'trace-steps');
      for (const item of timeline) {
        const row = item.type === 'step' ? stepDetailRow(item, turn) : item.role === 'assistant' ? replyRow(item, turn) : noteRow(item);
        if (row) list.append(row);
      }
      if (list.childElementCount) card.append(list);
    }

    // Causal entity chips bar (deduped files touched + sub-agents)
    const chips = make('div', 'trace-chips');
    const seenChip = new Set();
    const fileRoles = new Map();
    for (const file of turn.files.values()) {
      const key = normPath(view, file.to || file.path);
      if (key) fileRoles.set(key, 'write');
    }
    for (const step of toolSteps) {
      for (const touch of stepFileTouches(view, step)) {
        if (fileRoles.get(touch.key) !== 'write') fileRoles.set(touch.key, touch.role);
      }
    }
    for (const [key, role] of fileRoles.entries()) {
      const id = `file:${key}`;
      if (seenChip.has(id)) continue;
      seenChip.add(id);
      const entity = currentIndex?.entities.get(id);
      const turnsHit = entity?.turns.size || 1;
      const chip = button('trace-chip', '', null);
      chip.dataset.kind = 'file';
      chip.dataset.role = role;
      chip.title = `${role === 'write' ? 'Edited' : 'Read'} ${key}${turnsHit > 1 ? ` · touched in ${turnsHit} turns` : ''}\nHover to preview · Click to lock`;
      chip.append(
        make('span', 'trace-chip-tag-badge', role === 'write' ? 'E' : 'R'),
        make('span', 'trace-chip-name', key.split('/').slice(-2).join('/')),
        ...(turnsHit > 1 ? [make('span', 'trace-chip-count', `${turnsHit} turns`)] : []),
      );
      bindChip(chip, id);
      chips.append(chip);
    }
    for (const step of toolSteps) {
      if (step.kind === 'agent') {
        const id = `agent:${step.id}`;
        if (seenChip.has(id)) continue;
        seenChip.add(id);
        const input = step.input && typeof step.input === 'object' ? step.input : null;
        const label = String(step.title || input?.description || input?.type || 'Sub-agent').trim();
        const chip = button('trace-chip', '', null);
        chip.dataset.kind = 'agent';
        chip.append(make('span', 'trace-chip-tag-badge', 'SUB'), make('span', 'trace-chip-name', label));
        chip.title = `Sub-agent: ${label}\nClick to lock focus`;
        bindChip(chip, id);
        chips.append(chip);
      }
    }
    if (chips.childElementCount) card.append(chips);

    // Assistant reply excerpt
    const repBox = reply ? replyRow(reply, turn) : null;
    if (repBox) card.append(repBox);

    // Turn Switch Brief pins
    if (turnPins.length) {
      const pinRow = make('div', 'trace-turn-pins');
      for (const pin of turnPins) {
        const chip = button('trace-pin-badge', '', () => {
          poly.brief.open();
          onRevealMessage?.(pin.recordSeq, pin.quote.slice(0, 60));
        });
        chip.title = `Pinned to switch brief:\n${pin.quote}`;
        chip.append(svg('pin'), make('span', '', pin.quote.replace(/\s+/g, ' ').trim()));
        pinRow.append(chip);
      }
      card.append(pinRow);
    }

    return card;
  }

  function matchingTurns(entries, live) {
    const turns = entries.filter(e => !e.loose);
    const matched = [];
    for (let i = 0; i < turns.length; i += 1) {
      const turn = turns[i];
      const { allReasoning, toolSteps } = turnParts(turn, live);
      if (matchesFilter(turn, toolSteps, allReasoning)) matched.push({ turn, turnNum: ordinal.get(turn.id) });
    }
    return matched;
  }

  function computeStatsInputSignature(entries, records, pins) {
    const turns = entries.filter(e => !e.loose);
    const tail = turns.at(-1);
    return `${turns.length}:${records.length}:${records[0]?.seq || 0}:${records.at(-1)?.seq || 0}:${tail?.items?.length || 0}:${tail?.files?.size || 0}:${tail?.end?.seq || 0}:${pins.length}`;
  }

  // Use the conversation's rolling window for both surfaces. Explicit page controls also work
  // when a filter leaves the page too short to scroll.
  function pageButton(older) {
    const label = older ? 'Load earlier turns' : 'Load later turns';
    const btn = button('btn btn-small trace-earlier-btn', label, async () => {
      btn.disabled = true;
      try { await onPage(older); } finally { btn.disabled = false; }
    });
    return btn;
  }

  function drawCards() {
    const pins = lastChat?.briefPins || [];
    drawStats(lastEntries, pins);
    lastStatsInputSig = computeStatsInputSignature(lastEntries, lastRecords, pins);
    const nodes = [];
    if (hasEarlier()) nodes.push(pageButton(true));
    const matched = matchingTurns(lastEntries, lastLive);
    if (!matched.length) {
      const partial = hasEarlier() || hasLater();
      const scope = partial ? 'on this page' : 'in this chat';
      const message = activeFilter === 'all' ? `No turns ${scope}.` : `No turns ${scope} match the “${activeFilter}” filter.`;
      nodes.push(make('p', 'trace-empty', message));
    }
    for (const { turn, turnNum } of matched) nodes.push(buildTurnCard(turn, turnNum, lastChat, lastLive, pins));
    if (hasLater()) nodes.push(pageButton(false));
    cardsHost.replaceChildren(...nodes);
  }

  function tickLiveClock() {
    clearTimeout(liveTimer);
    liveTimer = 0;
    if (root.hidden || livePanel.hidden || !lastLiveStartedAt) return;
    const ms = Date.now() - Date.parse(lastLiveStartedAt);
    if (Number.isFinite(ms) && ms >= 0) liveTime.textContent = fmtSpan(ms);
    liveTimer = setTimeout(tickLiveClock, 1000);
  }

  function updateLivePanel(chat, live, entries) {
    const active = Boolean(live && chat?.status === 'running');
    livePanel.hidden = !active;
    if (!active) {
      lastLiveTurnId = null;
      lastLiveStartedAt = null;
      lastLiveStreamSig = '';
      clearTimeout(liveTimer);
      return;
    }
    lastLiveTurnId = live.id;
    lastLiveStartedAt = live.startedAt || null;
    const name = view.agentName(live.agent);
    const phaseLabel = { reasoning: 'Thinking', responding: 'Writing reply', tool: 'Running tools', compacting: 'Compacting context', starting: `Starting ${name}` }[live.phase] || 'Working';
    livePhase.textContent = `Live · ${phaseLabel}`;
    liveWho.textContent = `${name}${live.model ? ` · ${view.composer?.picker?.modelName?.(live.agent, live.model) || live.model}` : ''}`;
    tickLiveClock();

    // Find live streaming reasoning steps, falling back to latest recorded reasoning in this turn or active tool/text.
    const streamingReasoning = (live.steps || []).filter(s => s.kind === 'reasoning' && String(s.output || '').trim());
    const runningTurn = entries.find(e => !e.loose && e.id === live.id);
    const recordedReasoning = (runningTurn?.items || []).filter(i => i.type === 'step' && i.kind === 'reasoning' && String(i.output || '').trim());
    const activeTools = (live.steps || []).filter(s => s.kind !== 'reasoning');

    let mode = 'empty';
    let payload = '';
    if (streamingReasoning.length) {
      mode = 'md';
      payload = streamingReasoning.map(s => String(s.output || '')).join('\n\n');
    } else if (live.phase === 'responding' && live.text?.text) {
      mode = 'md';
      payload = live.text.text;
    } else if (recordedReasoning.length) {
      mode = 'md';
      const latest = recordedReasoning.at(-1);
      const toolHint = activeTools.length ? `\n\n_Next: ${activeTools.map(t => t.title || t.kind).join(', ')}…_` : '';
      payload = `${String(latest.output || '')}${toolHint}`;
    } else if (activeTools.length) {
      mode = 'text';
      payload = `Running ${activeTools.map(t => t.title || t.kind).join(', ')}…`;
    } else if (live.text?.text) {
      mode = 'md';
      payload = live.text.text;
    } else {
      mode = 'text';
      payload = `Waiting for ${name}’s reasoning stream…`;
    }

    const streamSig = `${mode}:${payload}`;
    if (streamSig === lastLiveStreamSig) return;
    lastLiveStreamSig = streamSig;
    const wasAtBottom = liveStream.scrollHeight - liveStream.scrollTop - liveStream.clientHeight < 28;
    liveStream.replaceChildren();
    if (mode === 'md') view.markdown(liveStream, payload, false, true);
    else liveStream.append(make('p', 'trace-live-stream-empty', payload));
    if (wasAtBottom) liveStream.scrollTop = liveStream.scrollHeight;
  }

  function liveCardSignature(turn, live) {
    if (!turn || !live) return '';
    const liveR = (live.steps || []).filter(s => s.kind === 'reasoning');
    return [
      turn.id,
      turn.items.length,
      turn.items.at(-1)?.seq || 0,
      turn.files.size,
      live.model || '',
      liveR.map(s => `${s.id}:${String(s.output || '').length}`).join(','),
      (live.steps || []).length,
    ].join('\0');
  }

  function computeRenderSignature(entries, chat, records, live, navRows) {
    const turns = entries.filter(e => !e.loose);
    const pins = Array.isArray(chat?.briefPins) ? chat.briefPins.map(p => p.id).join(',') : '';
    const running = live ? turns.find(t => t.id === live.id) : null;
    const namesSig = view.composer?.picker?.names?.() || '';
    return [
      chat?.id || '',
      chat?.status || '',
      Boolean(chat?.archived),
      turns.length,
      records.length,
      records[0]?.seq || 0,
      records.at(-1)?.seq || 0,
      hasEarlier(),
      hasLater(),
      turns[0]?.id || '',
      turns.at(-1)?.id || '',
      activeFilter,
      pins,
      navRows.length,
      navRev,
      live?.id || '',
      running ? liveCardSignature(running, live) : '',
      namesSig,
    ].join('|');
  }

  function render({ entries, chat, records, live, navRows, focus }) {
    lastEntries = entries || [];
    lastChat = chat || null;
    lastRecords = records || [];
    lastLive = live || null;
    takeNavigation(navRows || []);
    const sig = computeRenderSignature(lastEntries, lastChat, lastRecords, lastLive, lastNavRows);
    if (sig !== lastRenderSig) {
      currentIndex = buildCausalIndex(view, lastEntries, lastRecords, lastNavRows);
      // Full tool output can be large. Drop it when its page leaves the window.
      for (const seq of stepOutputs.keys()) if (!currentIndex.seqToTurn.has(seq)) stepOutputs.delete(seq);
      drawCards();
      lastRenderSig = sig;
      const running = lastLive ? lastEntries.find(e => !e.loose && e.id === lastLive.id) : null;
      lastLiveCardSig = running ? liveCardSignature(running, lastLive) : '';
      cardsDrawn();
    }
    updateLivePanel(lastChat, lastLive, lastEntries);
    syncFocus(focus);
  }

  // O(1) incremental live update during streaming ticks: updates the Live Reasoning Monitor and patches only the
  // running turn's card in place without rebuilding historical cards or disrupting text selection.
  function updateLive({ entries, chat, records, live, navRows, focus }) {
    lastEntries = entries || [];
    lastChat = chat || null;
    lastRecords = records || [];
    lastLive = live || null;
    takeNavigation(navRows || []);
    updateLivePanel(lastChat, lastLive, lastEntries);
    if (!lastLive) return;

    const turns = lastEntries.filter(e => !e.loose);
    const turnIdx = turns.findIndex(t => t.id === lastLive.id);
    const running = turnIdx >= 0 ? turns[turnIdx] : null;
    if (!running) return;

    const cardSig = liveCardSignature(running, lastLive);
    if (cardSig === lastLiveCardSig) return;

    const existingCard = cardsHost.querySelector(`.trace-card[data-turn="${CSS.escape(lastLive.id)}"]`);
    const prevParts = lastLiveCardSig.split('\0');
    const nextParts = cardSig.split('\0');
    // Fast-path: same turn, same completed items/files/model, only streaming reasoning text grew.
    const reasoningDeltaOnly = Boolean(
      existingCard
      && prevParts.length === 7
      && prevParts[0] === nextParts[0]
      && prevParts[1] === nextParts[1]
      && prevParts[2] === nextParts[2]
      && prevParts[3] === nextParts[3]
      && prevParts[4] === nextParts[4],
    );
    if (reasoningDeltaOnly) {
      const liveR = (lastLive.steps || []).filter(s => s.kind === 'reasoning');
      const existingLiveNodes = existingCard.querySelectorAll('.trace-reasoning[data-live-step]');
      let allPatched = liveR.length > 0 && existingLiveNodes.length === liveR.length;
      if (allPatched) {
        for (const r of liveR) {
          const body = r.id ? existingCard.querySelector(`.trace-reasoning[data-live-step="${CSS.escape(r.id)}"] > .trace-reasoning-body`) : null;
          if (!body) { allPatched = false; break; }
          const text = String(r.output || '').trim();
          body.replaceChildren();
          if (text) view.markdown(body, text, false, true);
          else body.textContent = 'Streaming reasoning…';
        }
      }
      if (allPatched) {
        lastLiveCardSig = cardSig;
        lastRenderSig = computeRenderSignature(lastEntries, lastChat, lastRecords, lastLive, lastNavRows);
        return;
      }
    }

    const { allReasoning, toolSteps } = turnParts(running, lastLive);
    const matches = matchesFilter(running, toolSteps, allReasoning);
    if (existingCard && !matches) {
      render({ entries, chat, records, live, navRows, focus });
      return;
    }
    if (existingCard) {
      const pins = Array.isArray(lastChat?.briefPins) ? lastChat.briefPins : [];
      currentIndex = buildCausalIndex(view, lastEntries, lastRecords, lastNavRows);
      drawStats(lastEntries, pins);
      lastStatsInputSig = computeStatsInputSignature(lastEntries, lastRecords, pins);
      const replacement = buildTurnCard(running, ordinal.get(running.id), lastChat, lastLive, pins);
      existingCard.replaceWith(replacement);
      lastLiveCardSig = cardSig;
      lastRenderSig = computeRenderSignature(lastEntries, lastChat, lastRecords, lastLive, lastNavRows);
      syncFocus(focus ?? currentFocus);
      cardsDrawn();
      return;
    }

    // Running turn is not rendered (e.g. hidden by active filter): check if it matches before rebuilding DOM.
    if (!matches) {
      const pins = Array.isArray(lastChat?.briefPins) ? lastChat.briefPins : [];
      const statsSig = computeStatsInputSignature(lastEntries, lastRecords, pins);
      if (statsSig !== lastStatsInputSig) {
        currentIndex = buildCausalIndex(view, lastEntries, lastRecords, lastNavRows);
        drawStats(lastEntries, pins);
        lastStatsInputSig = statsSig;
        syncFocus(focus ?? currentFocus);
      }
      lastLiveCardSig = cardSig;
      lastRenderSig = computeRenderSignature(lastEntries, lastChat, lastRecords, lastLive, lastNavRows);
      return;
    }

    render({ entries: lastEntries, chat: lastChat, records: lastRecords, live: lastLive, navRows: lastNavRows, focus: focus ?? currentFocus });
  }

  function ensureTurnVisible(turnId) {
    const turn = lastEntries.find(e => !e.loose && e.id === turnId);
    if (!turn) return false;
    const { allReasoning, toolSteps } = turnParts(turn, lastLive);
    if (!matchesFilter(turn, toolSteps, allReasoning)) {
      activeFilter = 'all';
      drawFilters();
      drawCards();
      lastRenderSig = computeRenderSignature(lastEntries, lastChat, lastRecords, lastLive, lastNavRows);
      applyCausal(currentFocus);
      cardsDrawn();
    }
    return true;
  }

  // Offline Find probes match the same messages and reasoning that this view draws.
  // They never retain a turn or fetch a tool's full output.
  function findNode(item, entry) {
    if (entry.loose || (item.type !== 'message' && item.kind !== 'reasoning')) return null;
    const { allReasoning, toolSteps, replies } = turnParts(entry, null);
    if (!entry.switched && switches.has(entry.id)) entry.switched = switches.get(entry.id);
    if (!matchesFilter(entry, toolSteps, allReasoning)) return null;
    const words = item === entry.prompt || (item.type === 'message' && item.role === 'user') ? item.from?.text ?? item.text
      : replies.includes(item) ? item.text : item.type === 'step' && item.kind === 'reasoning' ? item.output : null;
    if (!words) return null;
    const node = make('div', 'message-text');
    view.markdown(node, words);
    return node;
  }

  function ensureSeqVisible(seq, turnId = null) {
    const resolvedTurnId = turnId || currentIndex?.seqToTurn.get(seq) || null;
    if (!resolvedTurnId) return false;
    const turn = lastEntries.find(e => !e.loose && e.id === resolvedTurnId);
    let expanded = false;
    if (turn) {
      if (turn.prompt?.seq === seq && !expandedPrompts.has(turn.id)) {
        expandedPrompts.add(turn.id);
        expanded = true;
      }
      const items = turn.items || [];
      const step = items.find(item => item.type === 'step' && item.kind !== 'reasoning' && item.seq === seq);
      if (step && !expandedSteps.has(seq)) { expandedSteps.add(seq); expanded = true; }
      const reasoning = items.filter(i => i.type === 'step' && i.kind === 'reasoning');
      reasoning.forEach((r, idx) => {
        if (r.seq === seq) {
          const rKey = r.id || `${turn.id}:r:${idx}`;
          if (!expandedThoughts.has(rKey)) { expandedThoughts.add(rKey); expanded = true; }
        }
      });
      const reply = turnParts(turn, null).replies.find(r => r.seq === seq);
      if (reply && !expandedReplies.has(reply.id)) {
        expandedReplies.add(reply.id);
        expanded = true;
      }
    }
    const visible = ensureTurnVisible(resolvedTurnId);
    if (visible && expanded) {
      drawCards();
      lastRenderSig = computeRenderSignature(lastEntries, lastChat, lastRecords, lastLive, lastNavRows);
      applyCausal(currentFocus);
      cardsDrawn();
    }
    return visible;
  }

  function resetForChat() {
    activeFilter = 'all';
    cardsHost.replaceChildren();
    lastEntries = [];
    lastChat = null;
    lastRecords = [];
    lastLive = null;
    lastNavRows = [];
    lastNavRowsRef = null;
    navRev = 0;
    ordinal.clear();
    switches.clear();
    currentIndex = null;
    currentFocus = null;
    focusBar.hidden = true;
    lastRenderSig = '';
    lastLiveStreamSig = '';
    lastLiveCardSig = '';
    lastStatsInputSig = '';
    lastLiveTurnId = null;
    lastLiveStartedAt = null;
    expandedSteps.clear();
    expandedThoughts.clear();
    expandedReplies.clear();
    expandedPrompts.clear();
    stepOutputs.clear();
    clearTimeout(liveTimer);
    liveTimer = 0;
    livePanel.hidden = true;
    liveStream.replaceChildren();
    drawFilters();
    syncPinHighlights();
  }

  function show(on) {
    if (on && root.hidden) drawExitTitle();
    const was = !root.hidden;
    root.hidden = !on;
    if (!on) clearTimeout(liveTimer);
    else tickLiveClock();
    // Leaving Trace View takes its pinned excerpts' paint with it.
    if (was !== on) syncPinHighlights();
  }

  function dispose() {
    clearTimeout(liveTimer);
    pinViews.delete(pinRanges);
    root.remove();
    syncPinHighlights();
  }

  return {
    node: root,
    render,
    updateLive,
    show,
    applyCausal,
    filtered: () => activeFilter !== 'all',
    findNode,
    ensureTurnVisible,
    ensureSeqVisible,
    resetForChat,
    isShown: () => !root.hidden,
    syncPins: syncPinHighlights,
    dispose,
  };
}
