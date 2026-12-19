// Notifications when a turn finishes or an approval/question begins waiting in a background chat. Heavy helpers live in
// `final-tasks/notify.js`, loaded on first use.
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

const WORDS = { completed: 'Finished', failed: 'Failed', limit: 'Reached a usage limit', cut: 'Interrupted' };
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
const terminalWaitKey = wait => (wait && typeof wait === 'object'
  ? JSON.stringify([wait.id ?? '', wait.kind ?? '', wait.app ?? '', wait.detail ?? ''])
  : '');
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
  const detail = typeof wait?.detail === 'string' ? wait.detail.trim() : '';
  return detail ? `${lead}: ${detail}` : lead;
}
const inFront = () => document.visibilityState === 'visible' && document.hasFocus();
const onScreen = id => poly.onScreen(id) && inFront();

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

const post = (...args) => load().then(module => module.post(...args)).catch(error => poly.ui.toast(String(error?.message || error)));
let terminalWaitEpoch = 0;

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
function onSummary(summary, previous) {
  if (!previous) return;
  if (summary.archived) {
    if (previous.waitingFor || previous.terminalWaiting || previous.status === 'running') withdraw(summary.id);
    return;
  }
  // Clear agent wait and terminal wait banners independently as each resolves.
  if (previous.waitingFor && !summary.waitingFor) withdraw(summary.id, 'wait');
  if (previous.terminalWaiting && !summary.terminalWaiting) withdraw(summary.id, 'terminal-wait');
  // Notify on finished turns unless the user explicitly stopped them.
  if (!summary.scheduledRun && previous.status === 'running' && summary.status !== 'running' && WORDS[summary.last]) {
    const when = poly.store.get('notify-turns', 'background');
    if ((when === 'always' && !onScreen(summary.id)) || (when === 'background' && !inFront())) {
      post(summary, WORDS[summary.last], { kind: 'turn' });
    }
  }
  // An approval, a question or a limit's choice that has started to wait (or gained another pending ask).
  const preference = summary.waitingFor === 'question' ? 'notify-questions' : 'notify-permissions';
  const waitChanged = summary.waitingFor && (summary.waitingFor !== previous.waitingFor || (summary.waiting || 0) > (previous.waiting || 0));
  if (waitChanged && poly.store.get(preference, poly.store.get('notify-waits', true)) !== false && !onScreen(summary.id)) {
    post(summary, summary.waitingFor === 'approval' ? 'Awaiting approval' : 'Needs input', { kind: 'wait', waitingFor: summary.waitingFor });
  }
  // A live terminal agent waiting on the user (OSC 7501 `blocked` or `error`).
  const termWait = summary.terminalWaiting;
  const termWaitChanged = Boolean(termWait) && terminalWaitKey(termWait) !== terminalWaitKey(previous.terminalWaiting);
  if (termWaitChanged && !onScreen(summary.id)) {
    const termPref = termWait?.kind === 'question' || termWait?.kind === 'auth' ? 'notify-questions' : 'notify-permissions';
    if (poly.store.get(termPref, poly.store.get('notify-waits', true)) !== false) {
      terminalWaitEpoch += 1;
      post(summary, terminalWaitWords(termWait), { kind: 'terminal-wait', claimNonce: terminalWaitEpoch });
    }
  }
}

let macLoad = null;
const loadMac = () => (macLoad ||= import('./final-mac/mac.js').catch(error => { macLoad = null; throw error; }));

export function mount() {
  poly.on('summary', (summary, previous) => onDesktop(() => onSummary(summary, previous)));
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
      load().then(module => module.scheduled(snapshot)).catch(error => poly.ui.toast(String(error?.message || error)));
    }
  }));
}
