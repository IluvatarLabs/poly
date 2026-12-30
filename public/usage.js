// Plan usage, read and rendered consistently wherever shown: shared readings (`poly.state.usage`, `ask`, `refresh`,
// initial readings), window labels/levels/bars, and per-machine agent groups rendered by `drawGroups` (the right panel's
// lower Usage section). Each window follows `PlanUsage.windows`
// (`src/contract.ts`: `used` percentage 0–100, `resetsAt` ISO timestamp or null). Healthy readings auto-refresh every
// 2 minutes while a usage surface is open (or every 5 minutes for only the active chat's host + agent when closed), plus
// on window focus / visibility return when older than 3 minutes (no polling while hidden, offline, or on silent hosts).
// Unreachable reads preserve the last reading with its timestamp under a plain error line + Retry + raw tooltip, retrying
// on `online` and exponential backoff while visible (30s doubling to 15m). The composer ring and model menu render the
// tightest window using `level`, `leftText`, and `tightest`.
import { poly, settingsForHost, shell } from './core.js';
import { agentMark, agentName } from './marks.js';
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
export const leftText = window => known(window) ? `${left(window)}% left` : '';
// Format reset time: clock time if today, otherwise weekday and clock time (used in banners and /status).
function resetTime(window) {
  const at = new Date(window?.resetsAt || '');
  if (Number.isNaN(at.getTime())) return '';
  const today = at.toDateString() === new Date().toDateString();
  return at.toLocaleString(undefined, today ? { hour: 'numeric', minute: '2-digit' } : { weekday: 'short', hour: 'numeric', minute: '2-digit' });
}
export const resetText = window => { const time = resetTime(window); return time ? `resets ${time}` : ''; };
// Compact time-left countdown shown next to quota bars by default (`38m`, `4h 12m`, `5d 18h`, `resetting`).
export function resetCountdown(window) {
  const ms = Date.parse(window?.resetsAt || '');
  if (!Number.isFinite(ms)) return '';
  const diff = ms - Date.now();
  if (diff <= 0) return 'resetting';
  if (diff < 60_000) return '<1m';
  const totalMins = Math.round(diff / 60_000);
  if (totalMins < 60) return `${totalMins}m`;
  if (totalMins < 24 * 60) {
    const hours = Math.floor(totalMins / 60);
    const mins = totalMins % 60;
    return mins ? `${hours}h ${mins}m` : `${hours}h`;
  }
  const totalHours = Math.round(diff / 3_600_000);
  const days = Math.floor(totalHours / 24);
  const hours = totalHours % 24;
  return hours ? `${days}d ${hours}h` : `${days}d`;
}
// Exact human-readable reset timestamp for detail popovers and tooltips.
function exactResetDate(iso) {
  const at = new Date(iso || '');
  if (Number.isNaN(at.getTime())) return '';
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const target = new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
  const dayDiff = Math.round((target - today) / 86_400_000);
  const clock = at.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (dayDiff === 0) return `Today, ${clock}`;
  if (dayDiff === 1) return `Tomorrow, ${clock}`;
  return at.toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}
// Session/login expiry formatter (`Claude loginExpiresAt`), with severity level for UI tinting.
function expiryInfo(expiresAt) {
  const ms = Date.parse(expiresAt || '');
  if (!Number.isFinite(ms)) return null;
  const at = new Date(ms);
  const now = new Date();
  const shortDate = at.toLocaleDateString(undefined, at.getFullYear() === now.getFullYear()
    ? { month: 'short', day: 'numeric' }
    : { month: 'short', day: 'numeric', year: 'numeric' });
  const diff = ms - Date.now();
  if (diff <= 0) return { text: `Expired ${shortDate}`, shortDate, level: 'critical', expired: true };
  if (diff <= 7 * 86_400_000) {
    const leftWords = resetCountdown({ resetsAt: expiresAt });
    return { text: `${shortDate} (${leftWords} left)`, shortDate, level: 'low', expired: false };
  }
  const days = Math.round(diff / 86_400_000);
  return { text: `${shortDate} (${days}d left)`, shortDate, level: 'ok', expired: false };
}
const isExpired = acct => Boolean(acct?.expiresAt && expiryInfo(acct.expiresAt)?.expired);
// A count as the message box writes it ("55k", "1.2M"), and a cost in its currency ("$0.42").
export const shortCount = n => (n >= 1e6 ? `${Number((n / 1e6).toFixed(1))}M` : n >= 1e3 ? `${Math.min(999, Math.round(n / 1e3))}k` : String(n));
export const money = ({ amount, currency }) => (String(currency || '').toUpperCase() === 'USD' ? `$${Number(amount).toFixed(2)}` : `${amount} ${currency || ''}`.trim());
/**
 * What an agent with no plan usage of its own (every ACP agent but Antigravity) reported in a chat: its context left
 * (`left`, with its figures), what it runs on where that is a plan (`plan`: the plan's name, never a dollar figure), and
 * its session's cost only where that is a real pay-as-you-go figure (`cost`: more than nothing, on no plan). Null where
 * it reported none of them.
 */
export function reported(chat, agent, connection = null) {
  const state = chat?.agents?.[agent];
  if (!state) return null;
  const reading = state.context;
  let used = null;
  if (typeof reading?.used === 'number' && typeof reading?.window === 'number' && reading.window > 0) used = (reading.used / reading.window) * 100;
  else if (typeof reading?.percent === 'number' && (reading.sense === 'left' || reading.sense === 'used')) used = reading.sense === 'left' ? 100 - reading.percent : reading.percent;
  const share = left({ used });
  const figures = reading && [typeof reading.used === 'number' && `${shortCount(reading.used)} used`, typeof reading.window === 'number' && shortCount(reading.window)].filter(Boolean).join(' / ');
  // The engine's plan for the session's model (`Spend.plan`), else the plan its machine's list names.
  const plan = state.spend?.plan || poly.models.provider(agent, state.model || null, connection)?.plan || null;
  const cost = !plan && state.spend?.cost && Number(state.spend.cost.amount) > 0 ? money(state.spend.cost) : null;
  return share !== null || plan || cost ? { left: share, figures: figures || '', plan, cost } : null;
}
// Duration of a quota window in ms from its label/name, or null when unknown.
function windowDurationMs(window) {
  const label = String(window?.label || window?.name || '');
  if (!label) return null;
  if (/\b(?:5[\s-]*(?:h|hrs?|hours?)|five_hour)\b/i.test(label)) return 5 * 60 * 60_000;
  if (/\b(?:daily|24[\s-]*(?:h|hrs?|hours?)|1[\s-]*(?:d|day))\b/i.test(label)) return 24 * 60 * 60_000;
  if (/\b(?:weekly|7[\s-]*(?:d|days?)|seven_day)\b/i.test(label)) return 7 * 24 * 60 * 60_000;
  if (/\b(?:monthly|30[\s-]*(?:d|days?))\b/i.test(label)) return 30 * 24 * 60 * 60_000;
  if (/\b(?:annual|yearly|365[\s-]*(?:d|days?))\b/i.test(label)) return 365 * 24 * 60 * 60_000;
  return null;
}
// Steady-pace mark along the remaining-quota bar: percent of the window remaining before reset (matching the bar's
// left-to-right remaining fill so fill past the mark means under pace and short of it means burning faster than pace).
function paceLeft(window) {
  if (!known(window) || !window?.resetsAt) return null;
  const duration = windowDurationMs(window);
  if (!duration) return null;
  const resetMs = Date.parse(window.resetsAt);
  if (!Number.isFinite(resetMs)) return null;
  const remaining = resetMs - Date.now();
  if (remaining <= 0 || remaining >= duration) return null;
  const pct = Math.round((remaining / duration) * 100);
  return pct > 1 && pct < 99 ? pct : null;
}
// The one bar: what is left, in the level's colour, with a subtle steady-pace tick when window duration is known (`.usage-bar`, styles.css).
export const usageBar = window => {
  const pace = paceLeft(window);
  return el('span', { class: 'usage-bar', dataset: { level: level(window) }, role: 'img', 'aria-label': leftText(window) },
    known(window) ? el('i', { style: { width: `${left(window)}%` } }) : null,
    pace !== null ? el('b', { class: 'usage-pace', 'aria-hidden': 'true', style: { left: `${pace}%` } }) : null);
};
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
// Background auto-refresh cadence for healthy quota readings while visible and online: 2 min while a usage surface is
// open, 5 min for only the active chat's host + agent when closed, and 3 min on focus/visibility return.
const AUTO_REFRESH_MS = 120_000;
const BACKGROUND_REFRESH_MS = 5 * 60_000;
const AUTO_CHECK_MS = 15_000;
const FOCUS_STALE_MS = 3 * 60_000;
const failures = new Map();
let sectionHost = null;
let sectionOpen = false;
let sectionFolded = {};
const sectionVisible = () => Boolean(sectionHost && !sectionHost.hidden && sectionOpen);
const hostShownInSection = connection => {
  if (!sectionVisible()) return false;
  if (!connection) return (poly.state.connections || []).length === 0 || !sectionFolded[''];
  return !sectionFolded[connection];
};
const usageSurfaceOpen = () => {
  if (detailOpen()) return true;
  if (!sectionVisible()) return false;
  if (hostShownInSection(null)) return true;
  return (poly.state.connections || []).some(status => status?.id && hostShownInSection(status.id));
};
const agentLabel = agent => agentName(agent, (poly.state.agents || []).find(item => item.id === agent)?.name);
const unreachableLine = agent => `Couldn't reach ${agentLabel(agent)}'s usage.`;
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
  return status?.state === 'connected' && !status?.silent;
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
function lines(agent, connection = null) {
  const now = reading(agent, connection);
  const out = [];
  const extra = now?.extra;
  if (extra) {
    const share = left({ used: extra.utilization });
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
const isRefreshing = (agent, connection = null) => refreshing.has(keyOf(agent, connection));
export const unreachable = (agent, connection = null) => {
  const fail = failures.get(keyOf(agent, connection));
  return fail ? { message: fail.message, detail: fail.detail } : null;
};
const runsOn = (agent, connection = null) => {
  const key = keyOf(agent, connection);
  const found = answers.get(key)?.runsOn || null;
  if (!found && !firstAsked.has(key) && connectionReady(connection)) {
    const info = agentInfoOn(agent, connection);
    if (info && reportsPlanUsage(info) && info.installed) {
      firstAsked.add(key);
      ask(agent, connection, 'first=1');
    }
  }
  return found;
};
export const offPlan = (agent, connection = null) => Boolean(answers.get(keyOf(agent, connection))?.offPlan);
// Fallback status line when no windows or unreachable error are shown: "Refreshing…", "Pay per token", or the CLI's own
// non-error reason ("Not available for this account"); null where there is nothing to say, the engine's "Not reported"
// included, so that no line says only that.
export function note(agent, connection = null) {
  if (windowsOf(agent, connection).length) return null;
  const key = keyOf(agent, connection);
  if (failures.has(key)) return null;
  if (refreshing.has(key)) return 'Refreshing…';
  const answer = answers.get(key);
  if (answer?.offPlan) return 'Pay per token';
  return answer?.reason && answer.reason !== 'Not reported' ? answer.reason : null;
}
// Serialize usage reads per agent and host (shared by Refresh, Retry, and initial reads): the engine queries the CLI
// without sending a prompt (remote hosts route directly via `?connection=`, with optional `?projectId=` when one exists).
// Successful readings are stored by core.js `get`; failed reads preserve any prior reading. Emits `usage` on start and finish.
async function ask(agent, connection, query, { resetStreak = false } = {}) {
  const key = keyOf(agent, connection);
  if (refreshing.has(key)) return;
  const projectId = connection ? (poly.state.projects || []).find(project => project.connection === connection)?.id : null;
  const told = { type: 'usage', agent, ...(connection ? { connection } : {}) };
  refreshing.add(key);
  shell.emit('usage', told);
  try {
    const result = await poly.get(`/api/providers/${enc(agent)}/usage?${query}${connection ? `&connection=${enc(connection)}` : ''}${projectId ? `&projectId=${enc(projectId)}` : ''}`);
    const prev = answers.get(key);
    const isUnreachable = result?.errorKind === 'unreachable';
    answers.set(key, {
      reason: result?.available === false && !isUnreachable ? result.reason || null : null,
      errorKind: result?.errorKind || null,
      // What it runs on, as this answer says; an earlier answer's only where this one could not reach the CLI, so that a
      // change of provider (to a maker and back) never leaves the heading naming what it no longer runs on.
      runsOn: isUnreachable ? prev?.runsOn || null : result?.runsOn || null,
      offPlan: Boolean(result?.offPlan),
      plan: result?.plan || null,
      // CLI-reported account status kept strictly in memory (never persisted to localStorage).
      account: isUnreachable ? prev?.account || null : result?.account || null,
      at: Date.now(),
    });
    if (isUnreachable) {
      scheduleFailure(agent, connection, result.reason, result.detail, resetStreak);
    } else {
      clearFailure(key);
      if (result?.available === false && (result?.errorKind === 'account' || result?.offPlan || result?.plan)) dropReading(key);
    }
  } catch (error) {
    scheduleFailure(agent, connection, unreachableLine(agent), error?.message || '', resetStreak);
  } finally {
    refreshing.delete(key);
    shell.emit('usage', told);
  }
}
const refresh = (agent, connection = null) => ask(agent, connection, 'refresh=1');
function retry(agent, connection = null) {
  const key = keyOf(agent, connection);
  const fail = failures.get(key);
  if (fail?.timer) clearTimeout(fail.timer);
  return ask(agent, connection, 'refresh=1', { resetStreak: true });
}
// Initial usage reading after startup, once per installed native agent per machine.
const firstAsked = new Set();
function firstReadings(agents, connection = null) {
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
const activeConnection = () => poly.state.project?.connection || null;
let pickedTarget = null;
export function setActiveTarget(agent, connection = null) {
  const next = agent ? { agent, connection: connection || null } : null;
  if (pickedTarget?.agent === next?.agent && pickedTarget?.connection === next?.connection) return;
  pickedTarget = next;
  if (next) demandReadings();
}
function activeTarget() {
  if (!poly.state.project) return null;
  const connection = activeConnection();
  if (!connectionReady(connection)) return null;
  const list = connection ? poly.state.remoteAgents?.[connection] : poly.state.agents;
  const ids = usageIds(list);
  if (!ids.length) return null;
  const chat = poly.state.chat && poly.state.chat.id === poly.state.chatId ? poly.state.chat : null;
  const summary = poly.state.chatId ? shell.chatSummary?.(poly.state.chatId) : null;
  const settings = settingsForHost(connection);
  const picked = pickedTarget && pickedTarget.connection === connection ? pickedTarget.agent : null;
  const agent = picked || chat?.selection?.agent || summary?.agent || settings?.start?.agent || settings?.order?.[0] || ids[0];
  return ids.includes(agent) ? { agent, connection } : null;
}
function remoteFirstReadings() {
  const active = activeTarget();
  for (const status of poly.state.connections || []) {
    if (!status?.id || !connectionReady(status.id)) continue;
    const listed = poly.state.remoteAgents?.[status.id];
    if (!Array.isArray(listed)) continue;
    const ids = usageIds(listed);
    if (!ids.length) continue;
    if (hostShownInSection(status.id)) {
      firstReadings(ids, status.id);
      continue;
    }
    const wanted = [];
    if (active && active.connection === status.id && ids.includes(active.agent)) wanted.push(active.agent);
    if (detailOpen() && detailState?.connection === status.id && ids.includes(detailState.agent) && !wanted.includes(detailState.agent)) {
      wanted.push(detailState.agent);
    }
    if (wanted.length) firstReadings(wanted, status.id);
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
// than `FOCUS_STALE_MS`. When no usage surface is open, only the active chat's host + agent is refreshed (at the calmer
// `BACKGROUND_REFRESH_MS` cadence); opening Usage polls all visible unfolded machines immediately.
function autoTargets() {
  const seen = new Set();
  const targets = [];
  const push = (agent, connection) => {
    const key = keyOf(agent, connection);
    if (seen.has(key)) return;
    seen.add(key);
    targets.push({ agent, connection });
  };
  const active = activeTarget();
  if (active) push(active.agent, active.connection);
  if (!usageSurfaceOpen()) return targets;
  if (sectionVisible()) {
    if (hostShownInSection(null)) {
      for (const agent of usageIds(poly.state.agents)) push(agent, null);
    }
    for (const status of poly.state.connections || []) {
      if (!status?.id || !hostShownInSection(status.id) || !connectionReady(status.id)) continue;
      const listed = poly.state.remoteAgents?.[status.id];
      if (!listed?.length) continue;
      for (const agent of usageIds(listed)) push(agent, status.id);
    }
  }
  if (detailOpen() && detailState?.agent && connectionReady(detailState.connection || null)) {
    const conn = detailState.connection || null;
    const info = agentInfoOn(detailState.agent, conn);
    const isPlan = Boolean(info ? (reportsPlanUsage(info) && info.installed) : (detailState.agent === 'claude' || detailState.agent === 'codex' || detailState.agent === 'antigravity'));
    if (isPlan) push(detailState.agent, conn);
  }
  return targets;
}
function demandReadings({ refresh = false } = {}) {
  for (const { agent, connection } of autoTargets()) {
    const key = keyOf(agent, connection);
    if (firstAsked.has(key)) continue;
    firstAsked.add(key);
    ask(agent, connection, 'first=1');
  }
  if (refresh) refreshStale(AUTO_REFRESH_MS);
}
function lastCheckedAt(agent, connection) {
  const readMs = Date.parse(reading(agent, connection)?.at || '');
  const answerMs = answers.get(keyOf(agent, connection))?.at ?? 0;
  return Math.max(Number.isFinite(readMs) ? readMs : 0, answerMs);
}
function refreshStale(minAgeMs = usageSurfaceOpen() ? AUTO_REFRESH_MS : BACKGROUND_REFRESH_MS) {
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
  if (!autoTimer) autoTimer = setInterval(() => refreshStale(), AUTO_CHECK_MS);
}
// Lightweight 60s local redraw tick while visible so countdowns (`resetCountdown`) stay current without polling CLIs.
const tickListeners = new Set();
let tickTimer = 0;
function syncCountdownTimer() {
  const active = !document.hidden && tickListeners.size > 0;
  if (!active) {
    if (tickTimer) { clearInterval(tickTimer); tickTimer = 0; }
    return;
  }
  if (!tickTimer) tickTimer = setInterval(() => { for (const fn of tickListeners) fn(); }, 60_000);
}
function onCountdownTick(fn) {
  tickListeners.add(fn);
  syncCountdownTimer();
  return () => { tickListeners.delete(fn); syncCountdownTimer(); };
}
// Until the engine has listed the agents, nothing is said of them (not "No agents installed").
let agentsListed = false;
poly.on('agents', agents => { agentsListed = true; firstReadings(usageIds(agents)); remoteFirstReadings(); syncAutoRefresh(); });
poly.on('connection', event => {
  const status = event?.status || event;
  remoteFirstReadings();
  if (status?.state === 'connected' && !status?.silent && status.id) retryFailuresFor(status.id, true);
});
poly.on('index', remoteFirstReadings);
poly.on('route', () => demandReadings());
poly.on('chat', () => demandReadings());
// A live reading arriving with a turn clears any unreachable state for that agent on that host.
poly.on('usage', event => { if (event?.reading && event.agent) clearFailure(keyOf(event.agent, event.connection || null)); });
// Auto-retry unreachable reads and auto-refresh stale healthy readings on reconnect, visibility return, and window focus.
window.addEventListener('online', () => { retryFailuresFor(null, true); refreshStale(FOCUS_STALE_MS); syncAutoRefresh(); });
window.addEventListener('offline', syncAutoRefresh);
window.addEventListener('focus', () => { refreshStale(FOCUS_STALE_MS); syncAutoRefresh(); });
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) { retryFailuresFor(null, false); refreshStale(FOCUS_STALE_MS); }
  syncAutoRefresh();
  syncCountdownTimer();
});
syncAutoRefresh();
// Read by Settings and the model menu.
Object.assign(poly.usage, { refresh, runsOn, refreshEverything: () => refreshAll(usageGroups()) });
// The engine's word that an agent's lists changed (`EngineEvent` `agent-lists`: a sign-in, a provider, its configuration):
// its plan usage read again where it has been read.
poly.on('agent-lists', event => {
  const connection = event?.connection || null;
  if (event?.agent && firstAsked.has(keyOf(event.agent, connection))) refresh(event.agent, connection);
});

// ---- Per-machine agent groups ------------------------------------------------------------------------------------------
// This Mac first, then each remote host from Settings › Connections in order; within each host, agents follow the
// configured order (host settings `order`, falling back to local): local installed native agents plus any ACP agent
// reporting usage, and remote installed native agents. Disconnected hosts display their connection status
// (`STATE_WORDS`) with no stale figures; connected hosts query usage directly via `?connection=` even without a project.
function ranked(list, connection) {
  const order = settingsForHost(connection)?.order || settingsForHost(null)?.order || [];
  const rank = id => { const at = order.indexOf(id); return at < 0 ? Infinity : at; };
  return list.map((agent, at) => ({ agent, at })).sort((a, b) => (rank(a.agent.id) - rank(b.agent.id)) || (a.at - b.at)).map(({ agent }) => agent);
}
function usageGroups() {
  const entry = (agent, machine) => ({ agent: agent.id, name: agent.name, native: reportsPlanUsage(agent), connection: machine });
  const shown = machine => agent => agent.installed && (reportsPlanUsage(agent) || (reading(agent.id, machine)?.windows || []).length > 0);
  const mac = ranked((poly.state.agents || []).filter(shown(null)), null).map(agent => entry(agent, null));
  // "No agents installed" only where none is: one installed with nothing to show (an ACP agent outside a chat) says nothing.
  const none = list => !(list || []).some(agent => agent.installed);
  const groups = [{ id: null, name: 'This Mac', words: mac.length || !agentsListed || !none(poly.state.agents) ? null : 'No agents installed', entries: mac }];
  for (const status of poly.state.connections || []) {
    const group = { id: status.id, name: status.name || status.id, words: null, entries: [] };
    groups.push(group);
    if (status.state !== 'connected') group.words = STATE_WORDS[status.state] || status.state || 'Not connected';
    else {
      const listed = poly.state.remoteAgents?.[status.id];
      group.entries = ranked((listed || []).filter(shown(status.id)), status.id).map(agent => entry(agent, status.id));
      // A machine whose agents are not read yet, or whose agents have nothing to show, is left out until they do.
      if (!group.entries.length && listed && none(listed)) group.words = 'No agents installed';
      else if (!group.entries.length) groups.pop();
    }
  }
  return groups;
}
// The native agents shown whose usage can be read: what Refresh asks again and "Checked" dates.
const readable = groups => groups.flatMap(group => (group.words ? [] : group.entries.filter(entry => entry.native)));
// "Checked {time}" of the oldest reading shown, or nothing where none has been read.
function checkedWords(groups) {
  const times = readable(groups).map(entry => Date.parse(checked(entry.agent, entry.connection) || '')).filter(Number.isFinite);
  return times.length ? `Checked ${poly.ui.time(new Date(Math.min(...times)).toISOString())}` : '';
}
const busy = groups => readable(groups).some(entry => isRefreshing(entry.agent, entry.connection));
function refreshAll(groups) {
  for (const entry of readable(groups)) if (!isRefreshing(entry.agent, entry.connection)) refresh(entry.agent, entry.connection);
}

// ---- The rows -----------------------------------------------------------------------------------------------------------
// An agent row: clickable header (logo, name, plan/status badge, optional truncated account subtitle), followed by each
// quota window (name, remaining percentage, countdown to reset, and progress bar). Non-window figures (extra usage,
// credits) get their own row; failed refreshes render an error block above stale bars.
function windowRow(window, { showExact = false } = {}) {
  const countdown = resetCountdown(window);
  const exact = exactResetDate(window?.resetsAt);
  const name = window.label || window.name || 'Limit';
  const share = left(window);
  const tipParts = [leftText(window)];
  if (countdown) tipParts.push(exact ? `${countdown} (resets ${exact})` : countdown);
  else if (exact) tipParts.push(`resets ${exact}`);
  return el('div', { class: 'usage-window', title: `${name}: ${tipParts.join(' · ')}` },
    el('div', { class: 'usage-window-head' },
      el('span', { class: 'usage-window-name' }, name),
      el('span', { class: 'usage-window-meta' },
        el('span', { class: 'usage-window-left', dataset: { level: level(window) } }, `${share}%`),
        countdown ? el('span', { class: 'usage-window-reset' }, countdown) : null)),
    usageBar(window),
    showExact && exact ? el('div', { class: 'usage-window-date' }, `Resets ${exact}`) : null);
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
const isSignedOut = (answer, acct) => Boolean(acct?.loggedIn === false || (answer?.errorKind === 'account' && answer?.reason === 'Signed out'));
function planDisplay(answer, acct) {
  const base = answer?.runsOn || answer?.plan || (answer?.offPlan ? 'Pay per token' : '');
  const tier = acct?.tier || '';
  if (!base) return tier;
  if (!tier) return base;
  const bLow = base.toLowerCase();
  const tLow = tier.toLowerCase();
  if (bLow.includes(tLow)) return base;
  const lastWord = bLow.split(/\s+/).pop();
  if (lastWord && tLow.startsWith(`${lastWord} `)) return `${base} · ${tier.slice(lastWord.length).trim()}`;
  return `${base} · ${tier}`;
}
function entryNode(entry) {
  const windows = windowsOf(entry.agent, entry.connection);
  const extraLines = lines(entry.agent, entry.connection);
  const hasData = windows.length > 0 || extraLines.length > 0;
  const failed = entry.native ? unreachable(entry.agent, entry.connection) : null;
  const answer = answers.get(keyOf(entry.agent, entry.connection));
  const acct = entry.native ? answer?.account || null : null;
  const expired = entry.native && isExpired(acct);
  const signedOut = entry.native && isSignedOut(answer, acct);
  const needsAuth = entry.native && (signedOut || expired || answer?.errorKind === 'account');
  const end = entry.native ? (answer?.runsOn || answer?.plan || (answer?.offPlan ? 'Pay per token' : null)) : null;
  const hasIdentity = Boolean(entry.native && (acct?.email || acct?.org || end));
  if (!hasData && !failed && !needsAuth && !hasIdentity) return null;
  const rows = [
    ...(failed ? [errorRow(entry, failed, hasData)] : []),
    ...windows.map(w => windowRow(w)),
    ...extraLines.map(figureRow),
  ];
  let head;
  if (entry.native) {
    let badge = null;
    if (expired) badge = el('span', { class: 'usage-agent-badge is-danger' }, 'Expired');
    else if (signedOut) badge = el('span', { class: 'usage-agent-badge is-warn' }, 'Signed out');
    else if (end) badge = el('span', { class: 'usage-agent-end', title: end }, end);
    const expanded = Boolean(detailOpen() && detailState?.placement === 'side' && detailState.agent === entry.agent && (detailState.connection || null) === (entry.connection || null));
    head = el('button', {
      type: 'button',
      class: 'usage-agent-trigger',
      'aria-haspopup': 'dialog',
      'aria-expanded': String(expanded),
      dataset: { agent: entry.agent, connection: entry.connection || '' },
      onclick: event => openDetail({ agent: entry.agent, connection: entry.connection, anchor: event.currentTarget, placement: 'side' }),
    },
      el('span', { class: 'usage-agent-top' },
        agentMark(entry.agent, entry.name),
        el('span', { class: 'usage-agent-name' }, entry.name),
        badge,
        icon('chevron-right')));
  } else {
    head = el('div', { class: 'usage-agent-head' }, agentMark(entry.agent, entry.name), el('span', { class: 'usage-agent-name' }, entry.name));
  }
  return el('section', { class: `usage-agent${failed ? ' is-error' : ''}${failed && hasData ? ' is-stale' : ''}`, 'aria-label': entry.name },
    head,
    rows.length ? el('div', { class: 'usage-windows' }, rows) : null);
}

// ---- Unified per-agent usage & account detail popover ------------------------------------------------------------------
// Shared by right-bar agent header clicks (`placement: 'side'`) and the composer usage ring/figure (`placement: 'above'`,
// scoped to the chat's active/selected harness and machine). Mounted on `document.body` so it is never clipped or hidden
// by container scoping and updates live on `usage`, `agents`, `connection`, `lists`, `chat`, and 60s countdown ticks.
let detailPop = null;
let detailState = null;
let detailUntick = null;
let drawnDetail = null;
let dismissedKey = null;
let dismissedTimer = 0;
const detailOpen = () => Boolean(detailPop?.matches(':popover-open'));
function machineNameOf(connection) {
  if (!connection) return 'This Mac';
  const status = (poly.state.connections || []).find(item => item.id === connection);
  return status?.name || connection;
}
function agentInfoOn(agent, connection) {
  const list = connection ? poly.state.remoteAgents?.[connection] : poly.state.agents;
  return (list || []).find(item => item.id === agent) || null;
}
function liveDetailAnchor() {
  if (!detailState) return null;
  if (detailState.anchor?.isConnected && detailState.anchor.getBoundingClientRect().width > 0) return detailState.anchor;
  if (detailState.placement === 'side') {
    const conn = detailState.connection || '';
    const match = [...document.querySelectorAll('.usage-agent-trigger')].find(btn => btn.dataset.agent === detailState.agent && (btn.dataset.connection || '') === conn);
    if (match) { detailState.anchor = match; return match; }
  }
  return null;
}
function placeDetail() {
  if (!detailPop || !detailOpen() || !detailState) return;
  const width = Math.min(340, window.innerWidth - 24);
  detailPop.style.width = `${width}px`;
  const anchorEl = liveDetailAnchor();
  const rect = anchorEl?.getBoundingClientRect() || null;
  const maxH = Math.min(560, window.innerHeight - 24);
  if (detailState.placement === 'above' && rect) {
    detailPop.style.left = `${Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12))}px`;
    detailPop.style.top = 'auto';
    detailPop.style.bottom = `${window.innerHeight - rect.top + 8}px`;
    detailPop.style.maxHeight = `${Math.max(180, Math.min(maxH, rect.top - 20))}px`;
    return;
  }
  if (rect) {
    let leftPx = rect.left - width - 8;
    if (leftPx < 12) leftPx = rect.right + 8;
    if (leftPx + width > window.innerWidth - 12) leftPx = Math.max(12, window.innerWidth - width - 12);
    detailPop.style.left = `${leftPx}px`;
    detailPop.style.maxHeight = `${maxH}px`;
    const popH = Math.min(detailPop.scrollHeight || 300, maxH);
    const topPx = Math.max(12, Math.min(rect.top, window.innerHeight - popH - 12));
    detailPop.style.top = `${topPx}px`;
    detailPop.style.bottom = 'auto';
    return;
  }
  detailPop.style.left = `${Math.max(12, window.innerWidth - width - 16)}px`;
  detailPop.style.top = 'auto';
  detailPop.style.bottom = '16px';
  detailPop.style.maxHeight = `${maxH}px`;
}
function drawDetail() {
  if (!detailPop || !detailOpen() || !detailState) return;
  const { agent, connection } = detailState;
  const info = agentInfoOn(agent, connection);
  const name = info?.name || agentLabel(agent);
  const isPlanAgent = Boolean(info ? reportsPlanUsage(info) : (agent === 'claude' || agent === 'codex' || agent === 'antigravity'));
  const hostReady = connectionReady(connection);
  const machineName = machineNameOf(connection);
  const showMachine = Boolean(connection) || (poly.state.connections || []).length > 0;
  const working = isRefreshing(agent, connection);
  const answer = answers.get(keyOf(agent, connection));
  const acct = isPlanAgent ? answer?.account || null : null;
  const expiry = acct?.expiresAt ? expiryInfo(acct.expiresAt) : null;
  const expired = Boolean(expiry?.expired);
  const signedOut = isPlanAgent && isSignedOut(answer, acct);
  const windows = windowsOf(agent, connection);
  const extraLines = lines(agent, connection);
  const hasData = windows.length > 0 || extraLines.length > 0;
  const failed = isPlanAgent ? unreachable(agent, connection) : null;
  const spend = detailState.sessionSpend?.();

  detailPop.setAttribute('aria-label', `${name} account and usage`);

  const head = el('div', { class: 'usage-detail-head' },
    agentMark(agent, name),
    el('span', { class: 'usage-detail-title' }, name),
    showMachine ? el('span', { class: 'usage-detail-machine-badge', title: machineName },
      connection ? connectionMark(connection) : null,
      el('span', { class: 'usage-detail-machine-name' }, machineName)) : null,
    isPlanAgent ? el('button', {
      type: 'button',
      class: 'icon-btn usage-refresh',
      dataset: { action: 'refresh' },
      disabled: working || !hostReady,
      'aria-busy': String(working),
      title: hostReady ? `Refresh ${name} usage` : 'Host is not connected',
      'aria-label': `Refresh ${name} usage`,
      onclick: () => refresh(agent, connection),
    }, icon('refresh')) : null);

  const bodyParts = [];
  if (!hostReady) {
    bodyParts.push(el('div', { class: 'usage-detail-banner' }, `${machineName} is not connected.`));
  } else if (failed) {
    bodyParts.push(errorRow({ agent, connection }, failed, hasData));
  } else if (expired) {
    bodyParts.push(el('div', { class: 'usage-detail-banner is-danger' }, `Session expired ${expiry.shortDate}`));
  } else if (signedOut) {
    bodyParts.push(el('div', { class: 'usage-detail-banner is-warn' }, `Not signed in on ${machineName}`));
  }

  const metaRows = [];
  const addMeta = (label, value, { title = value, levelTone = null } = {}) => {
    if (!value) return;
    metaRows.push(el('div', { class: 'usage-detail-meta-row' },
      el('span', { class: 'usage-detail-meta-label' }, label),
      el('span', { class: 'usage-detail-meta-value', title, ...(levelTone ? { dataset: { level: levelTone } } : {}) }, value)));
  };
  if (acct?.email) addMeta('Account', acct.email);
  if (acct?.org) addMeta(agent === 'codex' ? 'Workspace' : 'Organization', acct.org);
  const planText = planDisplay(answer, acct);
  if (planText) addMeta('Plan', planText);
  if (acct?.authMethod && (!planText || !planText.toLowerCase().includes(acct.authMethod.toLowerCase()))) {
    addMeta('Auth', acct.authMethod);
  }
  if (expiry && !expired) addMeta('Expires', expiry.text, { title: exactResetDate(acct.expiresAt) || expiry.text, levelTone: expiry.level });
  if (spend?.text) addMeta('Session', spend.text, { title: spend.title || spend.text });
  if (metaRows.length) bodyParts.push(el('div', { class: 'usage-detail-meta' }, metaRows));

  const quotaRows = [
    ...windows.map(w => windowRow(w, { showExact: true })),
    ...extraLines.map(figureRow),
  ];
  if (quotaRows.length) bodyParts.push(el('div', { class: 'usage-windows' }, quotaRows));

  if (!quotaRows.length && !failed && !signedOut && !expired && hostReady) {
    const fallback = note(agent, connection);
    if (fallback && !(fallback === 'Pay per token' && planText === 'Pay per token')) {
      bodyParts.push(el('p', { class: 'usage-note' }, fallback));
    }
  }

  const at = checked(agent, connection);
  if (at) bodyParts.push(el('div', { class: 'usage-detail-time' }, `Checked ${poly.ui.time(at)}`));

  const body = el('div', { class: 'usage-detail-body' }, bodyParts);

  let actions = null;
  if (!poly.state.remoteSession?.remote) {
    const hasAuth = Boolean(info?.signIn?.command || (info?.installed && isPlanAgent));
    const hasLogout = Boolean(info?.signIn?.logout || (info?.installed && isPlanAgent));
    const buttons = [];
    if (hasAuth) {
      const primaryLabel = expired ? 'Log back in…' : signedOut ? 'Sign in…' : 'Switch account…';
      buttons.push(el('button', {
        type: 'button',
        class: `btn usage-detail-btn${signedOut || expired ? ' btn-primary' : ''}`,
        dataset: { action: 'signin' },
        disabled: !hostReady,
        title: hostReady ? '' : 'Host is not connected',
        onclick: () => { detailPop.hidePopover(); poly.settings.signIn(agent, connection); },
      }, primaryLabel));
    }
    if (hasLogout && !signedOut) {
      buttons.push(el('button', {
        type: 'button',
        class: 'btn usage-detail-btn',
        dataset: { action: 'signout' },
        disabled: !hostReady,
        title: hostReady ? '' : 'Host is not connected',
        onclick: () => { detailPop.hidePopover(); poly.settings.signOut(agent, connection); },
      }, 'Sign out'));
    }
    buttons.push(el('button', {
      type: 'button',
      class: 'btn usage-detail-btn',
      dataset: { action: 'settings' },
      onclick: () => { detailPop.hidePopover(); poly.settings.openAgent(agent, connection); },
    }, 'Settings…'));
    actions = el('div', { class: 'usage-detail-actions' }, buttons);
  }

  const scratch = document.createElement('div');
  scratch.append(head, body, ...(actions ? [actions] : []));
  const markup = scratch.innerHTML;
  if (drawnDetail === markup) {
    placeDetail();
    return;
  }
  const prevScroll = detailPop.querySelector('.usage-detail-body')?.scrollTop || 0;
  const active = detailPop.contains(document.activeElement) ? document.activeElement : null;
  const activeAction = active instanceof HTMLElement ? active.dataset.action || null : null;
  const prevButtons = [...detailPop.querySelectorAll('button')];
  const prevIdx = active ? prevButtons.indexOf(active) : -1;
  drawnDetail = markup;
  detailPop.replaceChildren(...scratch.childNodes);
  if (prevScroll > 0) {
    const nextBody = detailPop.querySelector('.usage-detail-body');
    if (nextBody) nextBody.scrollTop = prevScroll;
  }
  if (active) {
    const nextButtons = [...detailPop.querySelectorAll('button')];
    const target = (activeAction && nextButtons.find(btn => btn.dataset.action === activeAction))
      || (prevIdx >= 0 ? nextButtons[Math.min(prevIdx, nextButtons.length - 1)] : null);
    if (target) target.focus({ preventScroll: true });
    else if (active === detailPop) detailPop.focus({ preventScroll: true });
  }
  placeDetail();
}
function clearDismissed() {
  dismissedKey = null;
  if (dismissedTimer) { clearTimeout(dismissedTimer); dismissedTimer = 0; }
}
function ensureDetailPop() {
  if (detailPop) return detailPop;
  detailPop = el('div', { class: 'picker-popover usage-popover usage-detail-popover', popover: 'auto', role: 'dialog' });
  detailPop.tabIndex = -1;
  document.body.append(detailPop);
  // Track capture-phase pointerdown on the open popover's own trigger so clicking it closes cleanly instead of
  // light-dismissing on pointerdown and immediately reopening on click (mirroring `sidebar.js` `suppressFilterOpen`).
  document.addEventListener('pointerdown', event => {
    if (!detailOpen() || !detailState) return;
    const anchorEl = liveDetailAnchor();
    if (!anchorEl || !(event.target instanceof Node) || !anchorEl.contains(event.target)) return;
    clearDismissed();
    dismissedKey = { anchor: anchorEl, agent: detailState.agent, connection: detailState.connection || null };
  }, true);
  document.addEventListener('pointerup', () => {
    if (dismissedKey && !dismissedTimer) dismissedTimer = setTimeout(clearDismissed, 0);
  }, true);
  document.addEventListener('pointercancel', clearDismissed, true);
  detailPop.addEventListener('toggle', () => {
    if (detailOpen()) return;
    if (detailUntick) { detailUntick(); detailUntick = null; }
    drawnDetail = null;
    const anchorEl = liveDetailAnchor();
    anchorEl?.setAttribute('aria-expanded', 'false');
    if (detailPop.contains(document.activeElement) || document.activeElement === document.body) anchorEl?.focus?.();
    detailState = null;
  });
  for (const type of ['usage', 'agents', 'connection', 'lists', 'chat']) poly.on(type, drawDetail);
  poly.on('route', () => { if (detailOpen() && detailState?.placement === 'above') detailPop.hidePopover(); });
  window.addEventListener('resize', placeDetail);
  return detailPop;
}
export function openDetail({ agent, connection = null, anchor = null, placement = 'side', sessionSpend = null } = {}) {
  if (!agent) return false;
  const pop = ensureDetailPop();
  if (dismissedKey) {
    const same = dismissedKey.anchor === anchor
      || (placement === 'side' && dismissedKey.agent === agent && dismissedKey.connection === (connection || null));
    clearDismissed();
    if (same) return true;
  }
  if (detailOpen() && detailState && detailState.agent === agent && (detailState.connection || null) === (connection || null) && detailState.anchor === anchor) {
    pop.hidePopover();
    return true;
  }
  if (detailState) {
    liveDetailAnchor()?.setAttribute('aria-expanded', 'false');
  }
  drawnDetail = null;
  detailState = { agent, connection: connection || null, anchor, placement, sessionSpend };
  anchor?.setAttribute('aria-expanded', 'true');
  if (!detailOpen()) pop.showPopover();
  if (!detailUntick) detailUntick = onCountdownTick(drawDetail);
  demandReadings({ refresh: true });
  drawDetail();
  pop.focus({ preventScroll: true });
  return true;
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
  const body = words ? [words] : group.entries.map(entryNode).filter(Boolean);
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
function drawGroups(container, groups, { folded, onFold }) {
  const nodes = groups.length > 1 ? groups.map(group => groupNode(group, folded, onFold))
    : groups[0].words ? [el('p', { class: 'usage-note' }, groups[0].words)] : groups[0].entries.map(entryNode).filter(Boolean);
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
  sectionHost = host;
  sectionOpen = open;
  sectionFolded = folded;
  let wasVisible = false;
  const keep = () => poly.store.set(SECTION, { open, folded: { ...folded } });
  let groups = [];
  const when = el('span', { class: 'usage-foot-checked' });
  const toggle = el('button', {
    type: 'button', class: 'usage-foot-toggle', 'aria-expanded': String(open),
    onclick: () => setOpen(!open),
    onkeydown: event => { if (event.key === 'ArrowLeft' && open) setOpen(false); else if (event.key === 'ArrowRight' && !open) setOpen(true); },
  }, icon('chevron-down'), el('span', { class: 'usage-foot-title' }, 'Usage remaining'), when);
  // The one refresh (`model-picker.js` `refreshLists`): every plan shown and every agent's providers and models.
  const refreshIcon = el('button', { type: 'button', class: 'icon-btn usage-refresh', title: 'Refresh usage, providers and models', 'aria-label': 'Refresh usage, providers and models',
    onclick: () => { poly.models.refresh().catch(() => {}); } }, icon('refresh'));
  const body = el('div', { class: 'usage-foot-body', hidden: !open });
  const node = el('section', { class: 'panel-foot usage-foot', 'aria-label': 'Usage remaining' }, el('div', { class: 'usage-foot-head' }, toggle, refreshIcon), body);
  host.append(node);
  function setOpen(value) {
    open = value;
    sectionOpen = open;
    keep();
    draw();
  }
  const onFold = (key, shut) => {
    if (shut) folded[key] = true; else delete folded[key];
    keep();
    if (!shut && sectionVisible()) demandReadings({ refresh: true });
    draw();
  };
  function draw() {
    const nowVisible = sectionVisible();
    if (nowVisible && !wasVisible) demandReadings({ refresh: true });
    wasVisible = nowVisible;
    if (host.hidden) return;
    groups = usageGroups();
    toggle.setAttribute('aria-expanded', String(open));
    body.hidden = !open;
    const words = open ? checkedWords(groups) : '';
    if (when.textContent !== words) when.textContent = words;
    const working = busy(groups) || poly.models.busy();
    refreshIcon.hidden = !open;
    refreshIcon.disabled = working;
    refreshIcon.setAttribute('aria-busy', String(working));
    if (open) drawGroups(body, groups, { folded, onFold });
  }
  for (const type of ['usage', 'agents', 'connection', 'index', 'settings', 'route', 'chat', 'layout', 'lists']) poly.on(type, draw);
  onCountdownTick(draw);
  draw();
  return { draw };
}
