// Plan usage, read and rendered consistently wherever shown: shared readings (`poly.state.usage`, `ask`, `refresh`,
// initial readings), window labels/levels/bars, and per-machine agent groups rendered by `drawGroups` (shared by the
// composer's usage popup and the right panel's lower Usage section). Each window follows `PlanUsage.windows`
// (`src/contract.ts`: `used` percentage 0–100, `resetsAt` ISO timestamp or null). Healthy readings auto-refresh every
// 2 minutes while the window is visible and online, plus on window focus / visibility return when older than 60 seconds
// (no polling while hidden or offline). Unreachable reads preserve the last reading with its timestamp under a plain
// error line + Retry + raw tooltip, retrying on `online` and exponential backoff while visible (30s doubling to 15m).
// The composer ring and model menu render the tightest window using `level`, `leftText`, and `tightest`.
import { poly, settingsForHost, shell } from './core.js';
import { agentMark } from './marks.js';
import { STATE_WORDS } from './projects.js';
import { connectionMark } from './final-sidebar/shared.js';

const { el, icon } = poly.ui;
const enc = encodeURIComponent;
const known = window => typeof window?.used === 'number' && Number.isFinite(window.used);
const left = window => known(window) ? Math.max(0, Math.min(100, Math.round(100 - window.used))) : null;
// 25% left or less is low, 10% or less is critical.
export function level(window) {
  if (!known(window)) return 'unknown';
  const share = left(window);
  return share <= 10 ? 'critical' : share <= 25 ? 'low' : 'ok';
}
export const leftText = window => known(window) ? `${left(window)}% left` : 'Not reported';
// Format reset time: clock time if today, otherwise weekday and clock time.
function resetTime(window) {
  const at = new Date(window?.resetsAt || '');
  if (Number.isNaN(at.getTime())) return '';
  const today = at.toDateString() === new Date().toDateString();
  return at.toLocaleString(undefined, today ? { hour: 'numeric', minute: '2-digit' } : { weekday: 'short', hour: 'numeric', minute: '2-digit' });
}
export const resetText = window => { const time = resetTime(window); return time ? `resets ${time}` : ''; };
// The one bar: what is left, in the level's colour (`.usage-bar`, styles.css).
export const usageBar = window => el('span', { class: 'usage-bar', dataset: { level: level(window) }, role: 'img', 'aria-label': leftText(window) },
  known(window) ? el('i', { style: { width: `${left(window)}%` } }) : null);
// The window with the most used, or null for none.
export const tightest = windows => (windows || []).filter(known)
  .reduce((most, window) => (!most || window.used > most.used ? window : most), null);

// ---- The readings ------------------------------------------------------------------------------------------------------
// Shared store of readings in `poly.state.usage` (core.js `keepUsage`, remote hosts keyed as `{agent}@{connection}`),
// plus per-answer metadata (plan, pay-per-token, CLI reason, failed refreshes), kept once for the page.
const keyOf = (agent, connection) => (connection ? `${agent}@${connection}` : agent);
const reading = (agent, connection = null) => poly.state.usage?.[keyOf(agent, connection)] || null;
const windowsOf = (agent, connection) => (reading(agent, connection)?.windows || []).filter(known);
const answers = new Map();
const refreshing = new Set();
// Track unreachable usage reads per agent@connection with plain message, raw tooltip detail, and exponential backoff
// (30s doubling up to 15m, resetting on reconnect or manual retry).
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 15 * 60 * 1000;
// Background auto-refresh cadence for healthy quota readings while visible and online.
const AUTO_REFRESH_MS = 120_000;
const AUTO_CHECK_MS = 15_000;
const FOCUS_STALE_MS = 60_000;
const failures = new Map();
const FALLBACK_NAMES = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' };
const agentLabel = agent => (poly.state.agents || []).find(item => item.id === agent)?.name || FALLBACK_NAMES[agent] || agent;
const unreachableLine = agent => `Couldn't reach ${agentLabel(agent)}'s usage.`;
const KNOWN_NON_ERRORS = new Set([
  'Not reported',
  'No reading yet.',
  'This agent does not report plan usage.',
  'Not available for this account',
  'This Claude Code version does not report plan usage.',
]);
const isUnstructuredError = reason => typeof reason === 'string' && reason.trim().length > 0
  && !KNOWN_NON_ERRORS.has(reason.trim()) && !/^Install .+ first\.$/i.test(reason.trim());
function clearFailure(key) {
  const prev = failures.get(key);
  if (!prev) return;
  if (prev.timer) clearTimeout(prev.timer);
  failures.delete(key);
}
// Orca `service-result-policy.ts` (`applyStalePolicy`): keep a prior reading across transient/unreachable failures,
// but drop it when the account refuses usage or moves off a plan so the real status replaces stale bars.
function dropReading(key) {
  if (!poly.state.usage?.[key]) return;
  const next = { ...poly.state.usage };
  delete next[key];
  poly.state.usage = next;
  poly.store.set('usage', next);
}
function scheduleFailure(agent, connection, message, detail, resetStreak = false) {
  const key = keyOf(agent, connection);
  const prev = failures.get(key);
  if (prev?.timer) clearTimeout(prev.timer);
  const streak = resetStreak ? 1 : (prev?.streak || 0) + 1;
  const delay = Math.min(RETRY_BASE_MS * (2 ** (streak - 1)), RETRY_MAX_MS);
  const nextRetryAt = Date.now() + delay;
  const timer = setTimeout(() => maybeAutoRetry(key), delay);
  failures.set(key, { agent, connection, message, detail: detail || message, streak, nextRetryAt, timer });
}
function connectionReady(connection) {
  if (!connection) return true;
  const status = (poly.state.connections || []).find(item => item.id === connection);
  return status?.state === 'connected' && (poly.state.projects || []).some(project => project.connection === connection);
}
function maybeAutoRetry(key, force = false) {
  const fail = failures.get(key);
  if (!fail || refreshing.has(key)) return;
  if (document.hidden || navigator.onLine === false) return;
  if (!connectionReady(fail.connection)) return;
  const wait = fail.nextRetryAt - Date.now();
  if (!force && wait > 0) {
    if (fail.timer) clearTimeout(fail.timer);
    fail.timer = setTimeout(() => maybeAutoRetry(key), wait);
    return;
  }
  ask(fail.agent, fail.connection, 'refresh=1');
}
const leftOf = used => Math.max(0, Math.min(100, Math.round(100 - used)));
const amount = value => (typeof value === 'number' ? value.toLocaleString(undefined, { maximumFractionDigits: 2 }) : '');
// Format Codex credit balance using Codex's own conventions; null when no credits are present.
function creditWords(credits) {
  if (!credits) return null;
  if (credits.unlimited) return 'Unlimited';
  if (!credits.hasCredits) return null;
  const value = Number(String(credits.balance ?? '').trim());
  return Number.isFinite(value) && value > 0 && String(credits.balance).trim() ? `${Math.round(value)} credits` : 'Available';
}
// Non-window usage lines reported by CLIs: Claude extra usage (minor currency units converted to whole units) and Codex
// credits.
export function lines(agent, connection = null) {
  const now = reading(agent, connection);
  const out = [];
  const extra = now?.extra;
  if (extra) {
    const share = typeof extra.utilization === 'number' ? leftOf(extra.utilization) : null;
    const units = value => (typeof value === 'number' ? amount(value / 100) : '');
    const spent = units(extra.used);
    const limit = units(extra.limit);
    const detail = spent ? `${spent}${limit ? ` of ${limit}` : ''}${extra.currency ? ` ${extra.currency}` : ''}` : '';
    out.push({ name: 'Extra usage', left: share, detail });
  }
  const credits = creditWords(now?.credits);
  if (credits) out.push({ name: 'Credits', left: null, detail: credits });
  return out;
}
export const checked = (agent, connection = null) => reading(agent, connection)?.at || null;
export const isRefreshing = (agent, connection = null) => refreshing.has(keyOf(agent, connection));
export const unreachable = (agent, connection = null) => {
  const fail = failures.get(keyOf(agent, connection));
  return fail ? { message: fail.message, detail: fail.detail } : null;
};
export const usageError = (agent, connection = null) => failures.get(keyOf(agent, connection))?.message || null;
export const runsOn = (agent, connection = null) => answers.get(keyOf(agent, connection))?.runsOn || null;
export const offPlan = (agent, connection = null) => Boolean(answers.get(keyOf(agent, connection))?.offPlan);
// Fallback status line when no windows or unreachable error are shown: "Refreshing…", "Pay per token", the CLI's own
// non-error reason ("Not available for this account"), or "Not reported".
export function note(agent, connection = null) {
  if (windowsOf(agent, connection).length) return null;
  const key = keyOf(agent, connection);
  if (failures.has(key)) return null;
  if (refreshing.has(key)) return 'Refreshing…';
  const answer = answers.get(key);
  if (answer?.offPlan) return 'Pay per token';
  return answer?.reason || 'Not reported';
}
// Serialize usage reads per agent and host (shared by Refresh, Retry, and initial reads): the engine queries the CLI
// without sending a prompt (remote hosts route through a project on that host). Successful readings are stored by
// core.js `get`; failed reads preserve any prior reading. Emits `usage` on start and finish.
async function ask(agent, connection, query, { resetStreak = false } = {}) {
  const key = keyOf(agent, connection);
  if (refreshing.has(key)) return;
  const projectId = connection ? (poly.state.projects || []).find(project => project.connection === connection)?.id : null;
  if (connection && !projectId) return;
  const told = { type: 'usage', agent, ...(connection ? { connection } : {}) };
  refreshing.add(key);
  shell.emit('usage', told);
  try {
    const result = await poly.get(`/api/providers/${enc(agent)}/usage?${query}${projectId ? `&projectId=${enc(projectId)}` : ''}`);
    const prev = answers.get(key);
    const isUnreachable = result?.errorKind === 'unreachable'
      || (result?.available === false && !result?.offPlan && result?.errorKind !== 'account' && isUnstructuredError(result?.reason));
    answers.set(key, {
      reason: result?.available === false ? (isUnreachable ? null : result.reason || 'Not reported') : null,
      detail: typeof result?.detail === 'string' ? result.detail : null,
      // What it runs on, as this answer says; an earlier answer's only where this one could not reach the CLI, so that a
      // change of provider (to a maker and back) never leaves the heading naming what it no longer runs on.
      runsOn: isUnreachable ? prev?.runsOn || null : result?.runsOn || null,
      offPlan: Boolean(result?.offPlan),
      at: Date.now(),
    });
    if (isUnreachable) {
      const plain = result?.errorKind === 'unreachable' && result.reason ? result.reason : unreachableLine(agent);
      scheduleFailure(agent, connection, plain, result?.detail || result?.reason || plain, resetStreak);
    } else {
      clearFailure(key);
      if (result?.available === false && (result?.errorKind === 'account' || result?.offPlan)) dropReading(key);
    }
  } catch (error) {
    scheduleFailure(agent, connection, unreachableLine(agent), error?.message || '', resetStreak);
  } finally {
    refreshing.delete(key);
    shell.emit('usage', told);
  }
}
export const refresh = (agent, connection = null) => ask(agent, connection, 'refresh=1');
export function retry(agent, connection = null) {
  const key = keyOf(agent, connection);
  const fail = failures.get(key);
  if (fail?.timer) clearTimeout(fail.timer);
  return ask(agent, connection, 'refresh=1', { resetStreak: true });
}
// Initial usage reading after startup, once per installed native agent per machine.
const firstAsked = new Set();
function firstReadings(agents, connection = null) {
  if (connection && !(poly.state.projects || []).some(project => project.connection === connection)) return;
  for (const agent of agents) {
    const key = keyOf(agent, connection);
    if (firstAsked.has(key)) continue;
    firstAsked.add(key);
    ask(agent, connection, 'first=1');
  }
}
// Antigravity exposes plan usage (`agy usage --json`) alongside Claude and Codex.
const reportsPlanUsage = agent => agent.kind === 'native' || agent.id === 'antigravity';
const usageIds = list => (list || []).filter(agent => reportsPlanUsage(agent) && agent.installed).map(agent => agent.id);
function remoteFirstReadings() {
  for (const status of poly.state.connections || []) {
    if (status?.state !== 'connected') continue;
    const listed = poly.state.remoteAgents?.[status.id] || [];
    firstReadings(listed.length ? usageIds(listed) : ['claude', 'codex'], status.id);
  }
}
function retryFailuresFor(connection = null, reset = false) {
  for (const [key, fail] of failures) {
    if (connection !== null && fail.connection !== connection) continue;
    if (reset) {
      fail.streak = 0;
      fail.nextRetryAt = 0;
      if (fail.timer) clearTimeout(fail.timer);
    }
    maybeAutoRetry(key, reset);
  }
}
// Refresh stale healthy usage readings periodically while visible and online, and on focus/visibility return when older
// than `FOCUS_STALE_MS`. Never polls while hidden or offline, and skips agents already in-flight or in failure backoff.
function autoTargets() {
  const targets = usageIds(poly.state.agents).map(agent => ({ agent, connection: null }));
  for (const status of poly.state.connections || []) {
    if (!status?.id || !connectionReady(status.id)) continue;
    const listed = poly.state.remoteAgents?.[status.id];
    if (!listed?.length) continue;
    for (const agent of usageIds(listed)) targets.push({ agent, connection: status.id });
  }
  return targets;
}
function lastCheckedAt(agent, connection) {
  const readMs = Date.parse(reading(agent, connection)?.at || '');
  const answerMs = answers.get(keyOf(agent, connection))?.at ?? 0;
  return Math.max(Number.isFinite(readMs) ? readMs : 0, answerMs);
}
export function refreshStale(minAgeMs = AUTO_REFRESH_MS) {
  if (document.hidden || navigator.onLine === false) return 0;
  const now = Date.now();
  let started = 0;
  for (const { agent, connection } of autoTargets()) {
    const key = keyOf(agent, connection);
    if (!firstAsked.has(key) || refreshing.has(key) || failures.has(key)) continue;
    if (now - lastCheckedAt(agent, connection) < minAgeMs) continue;
    ask(agent, connection, 'refresh=1');
    started += 1;
  }
  return started;
}
let autoTimer = 0;
function syncAutoRefresh() {
  const active = !document.hidden && navigator.onLine !== false;
  if (!active) {
    if (autoTimer) { clearInterval(autoTimer); autoTimer = 0; }
    return;
  }
  if (!autoTimer) autoTimer = setInterval(() => refreshStale(AUTO_REFRESH_MS), AUTO_CHECK_MS);
}
// Until the engine has listed the agents, nothing is said of them (not "No agents installed").
let agentsListed = false;
poly.on('agents', agents => { agentsListed = true; firstReadings(usageIds(agents)); remoteFirstReadings(); syncAutoRefresh(); });
poly.on('connection', status => {
  remoteFirstReadings();
  if (status?.state === 'connected' && status.id) retryFailuresFor(status.id, true);
});
poly.on('index', remoteFirstReadings);
// A live reading arriving with a turn clears any unreachable state for that agent on that host.
poly.on('usage', event => { if (event?.reading && event.agent) clearFailure(keyOf(event.agent, event.connection || null)); });
// Auto-retry unreachable reads and auto-refresh stale healthy readings on reconnect, visibility return, and window focus.
window.addEventListener('online', () => { retryFailuresFor(null, true); refreshStale(FOCUS_STALE_MS); syncAutoRefresh(); });
window.addEventListener('offline', syncAutoRefresh);
window.addEventListener('focus', () => { refreshStale(FOCUS_STALE_MS); syncAutoRefresh(); });
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) { retryFailuresFor(null, false); refreshStale(FOCUS_STALE_MS); }
  syncAutoRefresh();
});
syncAutoRefresh();
// Shared usage helpers exposed on `poly.usage` (also read by Settings for `runsOn`).
Object.assign(poly.usage, { lines, checked, note, error: usageError, unreachable, retry, refresh, refreshing: isRefreshing, runsOn });

// ---- Per-machine agent groups ------------------------------------------------------------------------------------------
// This Mac first, then each remote host from Settings › Connections in order; within each host, agents follow the
// configured order (host settings `order`, falling back to local): local installed native agents plus any ACP agent
// reporting usage, and remote installed native agents. Disconnected hosts or hosts without a project display their
// connection status (`STATE_WORDS`) with no stale figures, since remote usage is queried through a project on that host.
function ranked(list, connection) {
  const order = settingsForHost(connection)?.order || settingsForHost(null)?.order || [];
  const rank = id => { const at = order.indexOf(id); return at < 0 ? Infinity : at; };
  return list.map((agent, at) => ({ agent, at })).sort((a, b) => (rank(a.agent.id) - rank(b.agent.id)) || (a.at - b.at)).map(({ agent }) => agent);
}
export function usageGroups(chat = null) {
  const reports = id => Boolean(chat?.agents?.[id]?.spend || chat?.agents?.[id]?.context) || (reading(id)?.windows || []).length > 0;
  const mac = ranked((poly.state.agents || []).filter(agent => agent.installed && (reportsPlanUsage(agent) || reports(agent.id))), null)
    .map(agent => ({ agent: agent.id, name: agent.name, native: reportsPlanUsage(agent), connection: null }));
  const groups = [{ id: null, name: 'This Mac', words: mac.length || !agentsListed ? null : 'No agents installed', entries: mac }];
  for (const status of poly.state.connections || []) {
    const group = { id: status.id, name: status.name || status.id, words: null, entries: [] };
    groups.push(group);
    if (status.state !== 'connected') group.words = STATE_WORDS[status.state] || status.state || 'Not connected';
    else if (!(poly.state.projects || []).some(project => project.connection === status.id)) group.words = 'No project on this machine';
    else {
      const listed = poly.state.remoteAgents?.[status.id];
      group.entries = ranked((listed || []).filter(agent => agent.installed && reportsPlanUsage(agent)), status.id)
        .map(agent => ({ agent: agent.id, name: agent.name, native: true, connection: status.id }));
      if (!group.entries.length) group.words = listed ? 'No agents installed' : 'Not reported';
    }
  }
  return groups;
}
// The native agents shown whose usage can be read: what Refresh asks again and "Checked" dates.
const readable = groups => groups.flatMap(group => (group.words ? [] : group.entries.filter(entry => entry.native)));
// "Checked {time}" of the oldest reading shown, or nothing where none has been read.
export function checkedWords(groups) {
  const times = readable(groups).map(entry => Date.parse(checked(entry.agent, entry.connection) || '')).filter(Number.isFinite);
  return times.length ? `Checked ${poly.ui.time(new Date(Math.min(...times)).toISOString())}` : '';
}
export const canRefresh = groups => readable(groups).length > 0;
export const busy = groups => readable(groups).some(entry => isRefreshing(entry.agent, entry.connection));
export function refreshAll(groups) {
  for (const entry of readable(groups)) if (!isRefreshing(entry.agent, entry.connection)) refresh(entry.agent, entry.connection);
}
// Shared icon-only refresh button for both the usage popup and the right-panel section.
export function refreshButton(run) {
  return el('button', { type: 'button', class: 'icon-btn usage-refresh', title: 'Refresh usage', 'aria-label': 'Refresh usage', onclick: run }, icon('refresh'));
}
export function drawRefresh(button, groups) {
  const working = busy(groups);
  button.hidden = !canRefresh(groups);
  button.disabled = working;
  button.setAttribute('aria-busy', String(working));
}

// ---- The rows -----------------------------------------------------------------------------------------------------------
// An agent row: logo, name, and plan on one line (similar to Orca's `UsageRosterPanel.tsx`), followed by each quota
// window (name, remaining percentage, reset time, and progress bar). Non-window figures (extra usage, credits) get
// their own row; fallback notes ("Not reported", "Pay per token", or a CLI reason) appear inline when no plan is shown
// or on a line below; failed refreshes render an error block above stale bars.
function windowRow(window) {
  const time = resetTime(window);
  const name = window.label || window.name || 'Limit';
  const share = left(window);
  return el('div', { class: 'usage-window', title: `${name}: ${[leftText(window), resetText(window)].filter(Boolean).join(', ')}` },
    el('div', { class: 'usage-window-head' },
      el('span', { class: 'usage-window-name' }, name),
      el('span', { class: 'usage-window-meta' },
        el('span', { class: 'usage-window-left', dataset: { level: level(window) } }, `${share}%`),
        time ? el('span', { class: 'usage-window-reset' }, time) : null)),
    usageBar(window));
}
function figureRow(item) {
  const share = typeof item.left === 'number' ? { used: 100 - item.left } : null;
  if (share) {
    return el('div', { class: 'usage-window', title: [item.name, leftText(share), item.detail].filter(Boolean).join(', ') },
      el('div', { class: 'usage-window-head' },
        el('span', { class: 'usage-window-name' }, item.name),
        el('span', { class: 'usage-window-meta' },
          el('span', { class: 'usage-window-left', dataset: { level: level(share) } }, `${left(share)}%`),
          item.detail ? el('span', { class: 'usage-window-reset' }, item.detail) : null)),
      usageBar(share));
  }
  return el('div', { class: 'usage-figure-row', title: [item.name, item.detail].filter(Boolean).join(', ') },
    el('span', { class: 'usage-window-name' }, item.name),
    el('span', { class: 'usage-window-detail' }, item.detail));
}
const SHORT_NOTES = new Set(['Not reported', 'Refreshing…', 'Pay per token']);
function errorRow(entry, failed, stale) {
  const working = isRefreshing(entry.agent, entry.connection);
  const retryBtn = el('button', {
    type: 'button',
    class: 'usage-retry',
    disabled: working,
    'aria-busy': String(working),
    onclick: () => retry(entry.agent, entry.connection),
  }, working ? 'Retrying…' : 'Retry');
  const at = stale ? checked(entry.agent, entry.connection) : null;
  const stamped = at ? `Last checked ${poly.ui.time(at)}` : null;
  return el('div', { class: 'usage-error-block' },
    el('div', { class: 'usage-error-row' },
      el('span', { class: 'usage-error-text', title: failed.detail || failed.message }, failed.message),
      retryBtn),
    stamped ? el('div', { class: 'usage-stale-time' }, stamped) : null);
}
function entryNode(entry) {
  const plan = entry.native ? runsOn(entry.agent, entry.connection) : null;
  const windows = windowsOf(entry.agent, entry.connection);
  const extraLines = lines(entry.agent, entry.connection);
  const hasData = windows.length > 0 || extraLines.length > 0;
  const failed = entry.native ? unreachable(entry.agent, entry.connection) : null;
  const answer = answers.get(keyOf(entry.agent, entry.connection));
  const said = hasData || failed ? null : entry.native ? note(entry.agent, entry.connection) : 'Not reported';
  // Poly's own short words fit the line's end; a CLI's reason, of any length, gets a line of its own and is never cut.
  const end = plan || (SHORT_NOTES.has(said) ? said : null);
  const noteTitle = answer?.detail && answer.detail !== said ? answer.detail : null;
  const rows = [
    ...(failed ? [errorRow(entry, failed, hasData)] : []),
    ...windows.map(windowRow),
    ...(said && said !== end ? [el('p', { class: 'usage-note', ...(noteTitle ? { title: noteTitle } : {}) }, said)] : []),
    ...extraLines.map(figureRow),
  ];
  return el('section', { class: `usage-agent${failed ? ' is-error' : ''}${failed && hasData ? ' is-stale' : ''}`, 'aria-label': entry.name },
    el('div', { class: 'usage-agent-head' }, agentMark(entry.agent, entry.name), el('span', { class: 'usage-agent-name' }, entry.name),
      end ? el('span', { class: 'usage-agent-end', title: end }, end) : null),
    rows.length ? el('div', { class: 'usage-windows' }, rows) : null);
}
// A machine's heading folds its agents on its own, a chevron before its colour and name, as a tree's row folds in VS Code
// (Enter or Space, ← to fold and → to open: `paneview.ts`, `Pane.render`). With no other machine, no heading: one that
// tells nothing apart is a label nobody needs, and the agents stand as they did.
// A disconnected machine shows its state word as a button opening Settings › Connections at that machine.
function groupNode(group, folded, onFold) {
  const key = group.id || '';
  const shut = Boolean(folded[key]);
  const away = group.id && (poly.state.connections || []).find(status => status.id === group.id)?.state !== 'connected';
  const words = !group.words ? null : away
    ? el('button', { type: 'button', class: 'usage-note usage-machine-state', title: 'Connections', onclick: () => poly.settings.open('connections', group.id) }, group.words)
    : el('p', { class: 'usage-note' }, group.words);
  const body = words ? [words] : group.entries.map(entryNode);
  const toggle = el('button', {
    type: 'button', class: 'usage-machine-toggle', 'aria-expanded': String(!shut),
    onclick: () => onFold(key, !shut),
    onkeydown: event => { if (event.key === 'ArrowLeft' && !shut) onFold(key, true); else if (event.key === 'ArrowRight' && shut) onFold(key, false); },
  }, icon('chevron-down'), group.id ? connectionMark(group.id) : null, el('span', { class: 'usage-machine-name' }, group.name));
  return el('section', { class: 'usage-machine', 'aria-label': group.name }, toggle, shut ? null : el('div', { class: 'usage-machine-body' }, body));
}
// Draws `groups` into `container`, replacing nothing where nothing changed, so a reading that
// changes nothing on screen moves no node and keeps the focus where it was. `folded` is the place's own record of the
// machines it folds, `onFold(key, shut)` its keeper.
const drawn = new WeakMap();
export function drawGroups(container, groups, { folded = {}, onFold = () => {} } = {}) {
  const nodes = groups.length > 1 ? groups.map(group => groupNode(group, folded, onFold))
    : groups[0].words ? [el('p', { class: 'usage-note' }, groups[0].words)] : groups[0].entries.map(entryNode);
  container.classList.add('usage-list');
  const scratch = document.createElement('div');
  scratch.append(...nodes);
  const markup = scratch.innerHTML;
  if (drawn.get(container) === markup) return;
  drawn.set(container, markup);
  const buttons = () => [...container.querySelectorAll('button')];
  const focused = buttons().indexOf(document.activeElement);
  container.replaceChildren(...scratch.childNodes);
  if (focused >= 0) buttons()[Math.min(focused, buttons().length - 1)]?.focus({ preventScroll: true });
}

// ---- Right panel lower Usage section -----------------------------------------------------------------------------------
// At the panel's foot under whichever tab is in front, the same in every chat (one for the panel's place, `host`, which
// every chat's panel shares: core.js `makePanel` keeps its tabs above it). Drawn as VS Code draws a section at the foot of
// its side bar, the Explorer's Outline and Timeline (`paneview.ts` `Pane`, `viewPane.ts` `ViewPane.renderHeader`): its
// heading a chevron and its name, folding it on a click anywhere on it, Enter or Space, ← and →; when it was checked
// after the name while open (VS Code's description); its action, Refresh, at the right end, shown while the pointer or
// the focus is on the section (`.pane:hover > .pane-header.expanded > .actions`). Open or folded, and which machines
// are folded, are kept across restarts as the panel keeps its own (page storage, `panel.right.usage`). As tall as its
// rows up to 40 % of the panel, then its own scroll, as the sidebar's lower part (Orca's `max-h-[40%]`), so the tab above
// it keeps the rest. Drawn again at each reading, as the popup is, and when the panel shows.
const SECTION = 'panel.right.usage';
export function mountSection(host) {
  const saved = poly.store.get(SECTION, null) || {};
  let open = saved.open !== false;
  const folded = { ...(saved.folded || {}) };
  const keep = () => poly.store.set(SECTION, { open, folded: { ...folded } });
  let groups = [];
  const when = el('span', { class: 'usage-foot-checked' });
  const toggle = el('button', {
    type: 'button', class: 'usage-foot-toggle', 'aria-expanded': String(open),
    onclick: () => setOpen(!open),
    onkeydown: event => { if (event.key === 'ArrowLeft' && open) setOpen(false); else if (event.key === 'ArrowRight' && !open) setOpen(true); },
  }, icon('chevron-down'), el('span', { class: 'usage-foot-title' }, 'Usage remaining'), when);
  const refreshIcon = refreshButton(() => refreshAll(groups));
  const body = el('div', { class: 'usage-foot-body', hidden: !open });
  const node = el('section', { class: 'panel-foot usage-foot', 'aria-label': 'Usage remaining' }, el('div', { class: 'usage-foot-head' }, toggle, refreshIcon), body);
  host.append(node);
  function setOpen(value) {
    open = value;
    keep();
    draw();
  }
  const onFold = (key, shut) => {
    if (shut) folded[key] = true; else delete folded[key];
    keep();
    draw();
  };
  const onScreen = () => (poly.state.chat && poly.state.chat.id === poly.state.chatId ? poly.state.chat : null);
  function draw() {
    if (host.hidden) return;
    groups = usageGroups(onScreen());
    toggle.setAttribute('aria-expanded', String(open));
    body.hidden = !open;
    const words = open ? checkedWords(groups) : '';
    if (when.textContent !== words) when.textContent = words;
    drawRefresh(refreshIcon, groups);
    if (!open) refreshIcon.hidden = true;
    if (open) drawGroups(body, groups, { folded, onFold });
  }
  for (const type of ['usage', 'agents', 'connection', 'index', 'settings', 'route', 'chat', 'layout']) poly.on(type, draw);
  draw();
  return { draw };
}
