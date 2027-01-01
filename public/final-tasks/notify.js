// Lazy-loaded notification helpers for `notify.js`: actionable wait notices with deterministic IDs and self-cleaning
// withdrawal, Settings › Notifications' Test button, System Settings link, and scheduled-task completion alerts.
// Settings › Notifications chooses which are told (`Settings.notifications`) and, in the Mac app, the sound (`notify-sound`). The Mac app delivers via macOS
// notifications (`window.webkit.messageHandlers.notify`); browser mode uses the Web Notification API with tags and
// tracked instances so cleared waits close cleanly.
import { poly, shell } from '../core.js';
import { onScreen, sound, taskNative, keepNotificationOutcome } from '../notify.js';

// Strip ASCII/C1 control characters and Unicode bidi override/isolate marks so untrusted tool/command text never
// spoofs notification lines.
const UNSAFE_CHARS = /[\u0000-\u001F\u007F-\u009F\u200E\u200F\u061C\u202A-\u202E\u2066-\u2069]+/g;
const cleanText = raw => String(raw || '').replace(UNSAFE_CHARS, ' ').replace(/\s+/g, ' ').trim();
function cap(raw, max) {
  const text = cleanText(raw);
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
}

function summarizeRequest(request, fallback) {
  if (!request || typeof request !== 'object') return fallback;
  const ask = request.ask && typeof request.ask === 'object' ? request.ask : {};
  const input = ask.input && typeof ask.input === 'object' ? ask.input : null;
  if (request.kind === 'question') {
    const first = Array.isArray(ask.questions) ? ask.questions[0] : null;
    const text = cleanText(first?.question || first?.header || request.title || request.description || '');
    return text ? cap(text, 160) : fallback;
  }
  if (request.kind === 'plan') {
    return cap(request.title || 'Approve plan', 160);
  }
  const command = typeof ask.command === 'string' ? ask.command
    : Array.isArray(ask.command) ? ask.command.join(' ')
    : typeof input?.command === 'string' ? input.command : '';
  if (cleanText(command)) return cap(command, 160);
  const filePath = input?.file_path || input?.notebook_path || input?.path || '';
  if (cleanText(filePath)) {
    const tool = cleanText(ask.kind || ask.tool || ask.toolName || request.title || 'Edit');
    const shortFile = cleanText(filePath).split('/').slice(-2).join('/');
    return cap(`${tool}: ${shortFile}`, 160);
  }
  if (cleanText(ask.connector)) return cap(`Use ${ask.connector}`, 160);
  const detail = cleanText(request.title || request.description || ask.details || ask.tool || ask.toolName || '');
  return detail ? cap(detail, 160) : fallback;
}

// Track live browser Notification objects by deterministic tag/ID so they close automatically when cleared or viewed,
// and auto-withdraw non-blocking informational notifications (turn finished, scheduled run, test) after 5 minutes so
// Notification Center does not accumulate stale notices.
const AUTO_CLEAR_MS = 5 * 60_000;
const browserNotes = new Map();
const clearTimers = new Map();

function cancelClearTimers({ chat = null, id = null, scope = null } = {}) {
  for (const [key, entry] of [...clearTimers]) {
    const matchesId = Boolean(id) && key === id;
    const matchesScope = !scope || entry.scope === scope;
    const matchesChat = Boolean(chat) && entry.chat === chat && matchesScope;
    if (!matchesId && !matchesChat) continue;
    clearTimeout(entry.timer);
    clearTimers.delete(key);
  }
}

function scheduleAutoClear({ id, chat = null, scope = 'turn' }) {
  if (!id) return;
  cancelClearTimers({ id });
  const timer = setTimeout(() => {
    clearTimers.delete(id);
    withdraw({ id });
  }, AUTO_CLEAR_MS);
  clearTimers.set(id, { timer, chat, scope });
}

function withdrawBrowser({ chat = null, id = null, scope = null } = {}) {
  for (const [key, entry] of [...browserNotes]) {
    const matchesId = Boolean(id) && key === id;
    const matchesScope = !scope
      || (scope === 'wait' && entry.scope === 'wait')
      || (scope === 'terminal-wait' && entry.scope === 'terminal-wait')
      || (scope === 'turn' && entry.scope === 'turn');
    const matchesChat = Boolean(chat) && entry.chat === chat && matchesScope;
    if (!matchesId && !matchesChat) continue;
    try { entry.note.close(); } catch { /* already closed */ }
    browserNotes.delete(key);
  }
}

export function withdraw({ chat = null, id = null, scope = null } = {}) {
  cancelClearTimers({ chat, id, scope });
  withdrawBrowser({ chat, id, scope });
  const nativeNotify = window.webkit?.messageHandlers?.notify;
  if (nativeNotify) {
    nativeNotify.postMessage({
      action: 'withdraw',
      ...(chat ? { chat } : {}),
      ...(id ? { id } : {}),
      ...(scope ? { scope } : {}),
    }).catch(() => {});
  }
}

export function clearAutoWithdraw({ chat = null, id = null, scope = null } = {}) {
  cancelClearTimers({ chat, id, scope });
}

function showBrowserNotification({ title, subtitle = '', body = '', chat = null, id = null, scope = 'wait' }) {
  if (!('Notification' in window)) return Promise.resolve(null);
  const key = id || (chat ? `chat:${chat}:${scope}` : `note:${Date.now()}`);
  const show = () => {
    const existing = browserNotes.get(key);
    if (existing) {
      try { existing.note.close(); } catch { /* ignore */ }
      browserNotes.delete(key);
    }
    const note = new Notification(title, { body: [subtitle, body].filter(Boolean).join('\n'), tag: key });
    browserNotes.set(key, { note, chat, scope });
    note.onclose = () => { if (browserNotes.get(key)?.note === note) browserNotes.delete(key); };
    note.onclick = () => {
      window.focus();
      note.close();
      if (chat) poly.commands.run('chat.open', chat);
    };
  };
  if (Notification.permission === 'granted') { show(); return Promise.resolve(null); }
  if (Notification.permission === 'denied') return Promise.reject(new Error('Notifications are blocked in your browser.'));
  return Notification.requestPermission().then(answer => {
    if (answer === 'granted') { show(); return null; }
    throw new Error('Notifications were not allowed.');
  });
}

// A notification macOS refuses is logged and its outcome kept, never shown as a pop-up; Settings › Notifications says
// it beside its way to System Settings. The answer is the refusal's words, or null where the notification was posted.
export async function deliver(fields) {
  const nativeNotify = window.webkit?.messageHandlers?.notify;
  try {
    if (nativeNotify) {
      const macHandler = window.webkit?.messageHandlers?.mac;
      if (fields.chat && macHandler) {
        const summary = shell.chatSummary(fields.chat);
        const signature = JSON.stringify([
          summary?.updatedAt,
          fields.id || null,
          fields.title,
          fields.body,
          ...(fields.claimNonce !== undefined ? [fields.claimNonce] : []),
        ]);
        const claimed = await macHandler.postMessage({
          action: 'notificationClaim',
          chat: fields.chat,
          ...(fields.id ? { id: fields.id } : {}),
          signature,
        });
        if (!claimed) return null;
      }
      await nativeNotify.postMessage({
        title: fields.title,
        ...(fields.subtitle ? { subtitle: fields.subtitle } : {}),
        body: fields.body || '',
        ...(fields.chat ? { chat: fields.chat } : {}),
        ...(fields.sound ? { sound: fields.sound } : {}),
        ...(fields.id ? { id: fields.id } : {}),
        ...(fields.requestId ? { requestId: fields.requestId } : {}),
        ...(fields.category ? { category: fields.category } : {}),
      });
    } else {
      await showBrowserNotification(fields);
    }
    keepNotificationOutcome(null);
    if (fields.autoClear && fields.id) scheduleAutoClear({ id: fields.id, chat: fields.chat || null, scope: fields.scope || 'turn' });
    return null;
  } catch (error) {
    const words = String(error?.message || error);
    console.warn(`[notifications] notification failed to show: ${words}`);
    keepNotificationOutcome(words);
    return words;
  }
}

// One alert: the chat's title, what happened (`words`), and what it is about: the command or question, the reply's or the
// error's first words, how long nothing has come, or Claude's own message (`text`).
export async function post(summary, words, { kind, text = '', claimNonce } = {}) {
  const asks = kind === 'approval' || kind === 'question';
  let detail = kind === 'message' ? cap(text, 240) : kind === 'terminal' ? cap(summary.terminalWaiting?.detail, 160)
    : kind === 'stuck' ? `No output for ${Math.round((Date.now() - Date.parse(summary.silentSince)) / 60_000)} minutes` : '';
  let requestId = null;
  let category = null;
  if (asks || kind === 'finished' || kind === 'failed') {
    const state = await poly.get(`/api/chats/${encodeURIComponent(summary.id)}?limit=${asks ? 1 : 20}`).catch(() => null);
    // Abort if the user already opened the chat or the wait resolved while fetching details.
    if (onScreen(summary.id)) return;
    if (asks) {
      if (shell.chatSummary(summary.id)?.waitingFor === null) return;
      const pending = [...(state?.chat?.turn?.requests || []), ...(state?.chat?.pending || [])];
      const request = pending.findLast(item => (item.kind === 'question') === (kind === 'question')) || pending.at(-1);
      detail = summarizeRequest(request, '');
      requestId = typeof request?.id === 'string' && request.id ? request.id : null;
      if (requestId && request.kind !== 'question') category = 'poly.approval';
    } else {
      const records = state?.records || [];
      detail = cap(kind === 'failed' ? records.findLast(record => record.type === 'turn-end')?.error?.message
        : records.findLast(record => record.type === 'message' && record.role === 'assistant')?.text.replace(/[*_`#>]+/g, ''), 160);
    }
  }
  // A chat's rest and its message have one place each, so that a later one replaces it; a wait has its request's.
  const place = asks || kind === 'setup' || kind === 'limit' ? requestId || 'wait' : kind === 'terminal' ? 'terminal-wait' : kind === 'message' ? 'message' : 'turn';
  await deliver({
    title: cap(summary.title || 'New chat', 64) || 'New chat', subtitle: words, body: detail, chat: summary.id, sound: sound(), id: `chat:${summary.id}:${place}`,
    requestId, category, scope: place === 'turn' || place === 'terminal-wait' ? place : 'wait', claimNonce,
    ...(kind === 'finished' ? { autoClear: true } : {}),
  });
}

export const openNotificationSettings = () => taskNative('notificationSettings');

// Settings › Notifications' Test button: posts one immediate notification using the selected sound, returning any
// refusal message so the row can display it inline.
export async function test() {
  const refused = await deliver({ title: 'Poly', body: 'This is a test notification', sound: sound(), id: 'poly:test', scope: 'turn', autoClear: true });
  if (refused) throw new Error(refused);
}

// Notify once per finished scheduled run according to the task's setting: all runs, failed runs only, or important
// updates (failed, waited for user input, or reported a notable update).
export function scheduled(snapshot) {
  const attempted = poly.store.get('schedule-notification-attempts', {});
  for (const run of snapshot.runs) {
    const ended = ['completed', 'failed', 'interrupted'].includes(run.status);
    if (!ended || attempted[run.id] === run.status) continue;
    const wants = run.notifications === 'all' || (run.notifications === 'failed' && run.status !== 'completed')
      || (run.notifications === 'important' && run.important !== false);
    attempted[run.id] = run.status;
    if (wants) {
      const title = cap(run.name || 'Scheduled task', 64);
      const body = cap(run.error || run.notificationMessage || `Scheduled task ${run.status}`, 240);
      void deliver({ title, body, chat: run.chatId, sound: sound(), id: `schedule:${run.id}`, scope: 'turn', autoClear: true });
    }
  }
  poly.store.set('schedule-notification-attempts', attempted);
}
