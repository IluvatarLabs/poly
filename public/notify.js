// The Mac's notifications of what the engine says a chat has to tell, their Settings, and the Dock's badge. Heavy helpers
// live in `final-tasks/notify.js`, loaded on first use.
import { poly, readRemoteSession, shell } from './core.js';

let later;
const load = () => (later ||= import('./final-tasks/notify.js').catch(error => { later = null; throw error; }));
// The Mac's task services, and whether notifications are allowed, which Getting started reads at open (`sidebar.js`).
export async function taskNative(action, fields = {}) {
  const handler = window.webkit?.messageHandlers?.taskServices;
  if (!handler) throw new Error('This action needs the Mac app.');
  return handler.postMessage({ action, ...fields });
}
export const notificationStatus = () => poly.app.native ? taskNative('notificationStatus')
  : Promise.resolve('Notification' in window ? Notification.permission : 'unsupported');
export const openNotificationSettings = (...args) => load().then(module => module.openNotificationSettings(...args));
// Last notification refusal from macOS (or the browser), or null once one succeeds: surfaced quietly in Settings ›
// Notifications rather than interrupting with a permission pop-up.
let refusal = null;
export const notificationRefusal = () => refusal;
export function keepNotificationOutcome(words) {
  const before = refusal;
  refusal = words ? { at: new Date().toISOString(), words } : null;
  if (Boolean(before) !== Boolean(refusal) || before?.words !== refusal?.words) shell.emit('notification-outcome', refusal);
}
export const test = (...args) => load().then(module => module.test(...args));

// What the person is told of (Settings › Notifications), one choice for this Mac and a paired phone, kept by the engine
// (`Settings.notifications`), which lets through only what is on.
export const notifications = () => ({ finished: 'background', approvals: true, questions: true, problems: true, stuckMinutes: 45, ...poly.state.settings?.notifications });
// The choices this page kept before the engine did, given to it once.
function moveChoices() {
  if (!poly.state.settings) return;
  const old = Object.fromEntries(['notify-turns', 'notify-waits', 'notify-permissions', 'notify-questions'].map(key => [key, poly.store.get(key, null)]));
  if (Object.values(old).every(value => value === null)) return;
  const waits = old['notify-waits'] !== false;
  const chosen = { ...notifications(), finished: old['notify-turns'] || 'background', approvals: old['notify-permissions'] ?? waits, questions: old['notify-questions'] ?? waits };
  const forget = () => { for (const key of Object.keys(old)) poly.store.set(key, undefined); };
  if (poly.state.settings.notifications) forget();
  else poly.post('/api/settings', { notifications: chosen }).then(settings => { poly.state.settings = settings; forget(); }).catch(() => {});
}

// macOS does not let Poly show an alert: said over the chats (`sidebar.js`) until it is dismissed or allowed, and read
// again as the window comes back, from System Settings.
let permission = null;
export const alertsOff = () => permission === 'denied' && !poly.store.get('alerts-off-dismissed', false);
export function dismissAlertsOff() { poly.store.set('alerts-off-dismissed', true); shell.emit('alerts-off'); }
async function readPermission() {
  const next = await notificationStatus().catch(() => permission);
  if (next === permission) return;
  permission = next;
  shell.emit('alerts-off');
}

// The Dock icon's badge: how many chats need the person, as Activity's.
let badged = 0;
export function badge(count) {
  if (count === badged) return;
  badged = count;
  window.webkit?.messageHandlers?.notify?.postMessage({ action: 'badge', count }).catch(() => {});
}

const WORDS = {
  approval: 'Needs your approval', question: 'Has a question', setup: 'Setup failed', limit: 'Reached a usage limit',
  stuck: 'Stuck', failed: 'Failed', finished: 'Finished', message: 'Message from Claude',
};
const TERMINAL_WAIT_KINDS = {
  permission: 'Asking for permission',
  question: 'Asking a question',
  auth: 'Sign-in required',
  error: 'Failed',
};
const TERMINAL_AGENT_NAMES = {
  claude: 'Claude', 'claude-code': 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity', agy: 'Antigravity',
  opencode: 'OpenCode',
  kilo: 'Kilo',
  cursor: 'Cursor', 'cursor-agent': 'Cursor',
  kiro: 'Kiro', 'kiro-cli': 'Kiro',
  'github-copilot-cli': 'Copilot', copilot: 'Copilot',
  hermes: 'Hermes',
  devin: 'Devin',
  grok: 'Grok',
  'kimi-code': 'Kimi', kimi: 'Kimi',
  'qwen-code': 'Qwen', qwen: 'Qwen',
  qoder: 'Qoder', qodercli: 'Qoder', 'qoder-cn': 'Qoder',
  gemini: 'Gemini',
  goose: 'Goose',
  cline: 'Cline',
  'pi-acp': 'Pi', pi: 'Pi',
};
function terminalAgentName(app) {
  if (!app || typeof app !== 'string') return '';
  const key = app.trim().toLowerCase();
  if (!key) return '';
  if (Object.hasOwn(TERMINAL_AGENT_NAMES, key)) return TERMINAL_AGENT_NAMES[key];
  return app.trim().charAt(0).toUpperCase() + app.trim().slice(1);
}
function terminalWaitWords(wait) {
  const agent = terminalAgentName(wait?.app);
  const ask = TERMINAL_WAIT_KINDS[wait?.kind] || 'Needs input';
  const lead = agent ? `${agent} in terminal — ${ask}` : `Terminal — ${ask}`;
  return lead;
}
const inFront = () => document.visibilityState === 'visible' && document.hasFocus();
const sideOf = id => poly.state.projects.flatMap(project => project.sides || []).find(side => side.id === id);
export function onScreen(id) {
  if (!inFront() || shell.chatsCovered()) return false;
  const side = sideOf(id);
  return poly.onScreen(id) || Boolean(side && poly.tabs?.isShown?.(`side:${side.sideParent}:${id}`));
}

// A scheduled run's notice needs the runs read from the start, whether Scheduled was opened or not.
let scheduleReading = null;
let scheduleAgain = false;
export function refreshSchedules() {
  if (scheduleReading) { scheduleAgain = true; return scheduleReading; }
  scheduleReading = poly.get('/api/schedules').then(value => { shell.emit('scheduled', value); return value; }).finally(() => {
    scheduleReading = null;
    if (scheduleAgain) { scheduleAgain = false; void refreshSchedules().catch(error => shell.emit('schedule-error', error)); }
  });
  return scheduleReading;
}

// Selected notification sound from Settings, passed to `poly.app.notify`.
export const SOUNDS = ['default', 'Classic', 'Basso', 'Glass', 'Ping', 'Pop', 'Purr', 'Tink', 'none'];
export const sound = () => {
  const chosen = poly.store.get('notify-sound', 'default');
  return SOUNDS.includes(chosen) || /^custom:[0-9a-f-]{36}$/i.test(chosen) ? chosen : 'default';
};

const post = (...args) => load().then(module => module.post(...args)).catch(shell.fail);
let alerts = 0;

// Withdraw delivered notifications for a chat (all, only agent waits when `scope === 'wait'`, or only terminal waits
// when `scope === 'terminal-wait'`).
export function withdraw(chat, scope = null) {
  if (!chat) return;
  const nativeNotify = window.webkit?.messageHandlers?.notify;
  if (nativeNotify) {
    if (later) later.then(module => module.clearAutoWithdraw?.({ chat, scope })).catch(() => {});
    nativeNotify.postMessage({ action: 'withdraw', chat, ...(scope ? { scope } : {}) }).catch(() => {});
  } else if (later) {
    later.then(module => module.withdraw?.({ chat, scope })).catch(() => {});
  }
}

function withdrawVisible() {
  if (poly.state.chatId && onScreen(poly.state.chatId)) withdraw(poly.state.chatId);
}

// Paired devices use the push subscription alone. Never request browser permission
// or put chat titles, terminal details or scheduled-run output on their lock screen.
function onDesktop(run) {
  if (poly.app.native || poly.state.remoteSession?.remote === false) run();
  else if (!poly.state.remoteSession) readRemoteSession().then(session => {
    if (!session.remote) run();
  }).catch(shell.fail);
}
// What is no longer so leaves the Mac's notifications: a wait that is over, a chat that goes on after it said nothing.
function onSummary(summary, previous) {
  if (!previous) return;
  if (summary.archived) {
    if (previous.state !== 'idle') withdraw(summary.id);
    return;
  }
  if (previous.waitingFor && !summary.waitingFor) withdraw(summary.id, 'wait');
  if (previous.terminalWaiting && !summary.terminalWaiting) withdraw(summary.id, 'terminal-wait');
  if (previous.state === 'stuck' && summary.state === 'working') withdraw(summary.id);
}
// The engine says when a chat has something to tell (`EngineEvent` `alert`), by its state and the person's choices; the
// page shows it, but for a chat they are looking at, and a finished one while Poly is in front (`notifications().finished`).
function onAlert({ chat: id, kind, text }) {
  const summary = shell.chatSummary(id) || sideOf(id);
  if (!summary || onScreen(id) || (kind === 'finished' && notifications().finished === 'background' && inFront())) return;
  const words = kind === 'terminal' ? terminalWaitWords(summary.terminalWaiting)
    : kind === 'failed' && summary.last === 'limit' ? WORDS.limit : kind === 'finished' && summary.last === 'cut' ? 'Interrupted' : WORDS[kind];
  alerts += 1;
  post(summary, words, { kind, text, claimNonce: alerts });
}

let macLoad = null;
const loadMac = () => (macLoad ||= import('./final-mac/mac.js').catch(error => { macLoad = null; throw error; }));

export function mount() {
  poly.on('summary', (summary, previous) => onDesktop(() => onSummary(summary, previous)));
  poly.on('alert', data => onDesktop(() => onAlert(data)));
  poly.on('settings', () => onDesktop(moveChoices));
  if (poly.app.native) {
    void readPermission();
    window.addEventListener('focus', () => { void readPermission(); });
  }
  poly.on('route', withdrawVisible);
  window.addEventListener('focus', withdrawVisible);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') withdrawVisible();
  });
  if (window.webkit?.messageHandlers?.mac) {
    poly.commands.register('mac.notificationAction', { run: arg => loadMac().then(mod => mod.handleNotificationAction(arg)) });
    poly.commands.register('mac.whatsNew', { run: arg => loadMac().then(mod => mod.showWhatsNew(arg)) });
  }
  poly.on('index', () => { void refreshSchedules().catch(error => shell.emit('schedule-error', error)); });
  // An ended run not yet told brings the runs' notices (`scheduled`).
  poly.on('scheduled', snapshot => onDesktop(() => {
    const attempted = poly.store.get('schedule-notification-attempts', {});
    if (snapshot.runs.some(run => ['completed', 'failed', 'interrupted'].includes(run.status) && attempted[run.id] !== run.status)) {
      load().then(module => module.scheduled(snapshot)).catch(shell.fail);
    }
  }));
}
