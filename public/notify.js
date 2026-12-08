// Notifications when a turn finishes or an approval/question begins waiting in a background chat. Heavy helpers live in
// `final-tasks/notify.js`, loaded on first use.
import { poly, shell } from './core.js';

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

function onSummary(summary, previous) {
  if (!previous || summary.archived) return;
  // Notify on finished turns unless the user explicitly stopped them.
  if (!summary.scheduledRun && previous.status === 'running' && summary.status !== 'running' && WORDS[summary.last]) {
    const when = poly.store.get('notify-turns', 'background');
    if ((when === 'always' && !onScreen(summary.id)) || (when === 'background' && !inFront())) post(summary, WORDS[summary.last]);
  }
  // An approval, a question or a limit's choice that has started to wait.
  const preference = summary.waitingFor === 'question' ? 'notify-questions' : 'notify-permissions';
  if (summary.waitingFor && summary.waitingFor !== previous.waitingFor && poly.store.get(preference, poly.store.get('notify-waits', true)) !== false && !onScreen(summary.id)) {
    post(summary, summary.waitingFor === 'approval' ? 'Awaiting approval' : 'Needs input');
  }
}

export function mount() {
  poly.on('summary', onSummary);
  poly.on('index', () => { void refreshSchedules().catch(error => shell.emit('schedule-error', error)); });
  // An ended run not yet told brings the runs' notices (`scheduled`).
  poly.on('scheduled', snapshot => {
    const attempted = poly.store.get('schedule-notification-attempts', {});
    if (snapshot.runs.some(run => ['completed', 'failed', 'interrupted'].includes(run.status) && attempted[run.id] !== run.status)) {
      load().then(module => module.scheduled(snapshot)).catch(error => poly.ui.toast(String(error?.message || error)));
    }
  });
}
