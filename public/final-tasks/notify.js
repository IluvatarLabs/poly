// Lazy-loaded notification helpers for `notify.js`: Settings › Notifications' Test button, System Settings link, and
// scheduled-task completion alerts. Settings › Notifications controls turn endings (Never, When Poly is not in front,
// or Always via `notify-turns`), approvals/questions (`notify-waits`), and in the Mac app the alert sound
// (`notify-sound`: Default, a macOS sound, or None). The Mac app delivers via macOS notifications (clicking opens the
// chat via `chat.open`); browser mode uses the Web Notification API (without sound).
import { poly, shell } from '../core.js';
import { sound, taskNative, keepNotificationOutcome } from '../notify.js';

// A notification macOS refuses is logged and its outcome kept, never shown as a pop-up, as Orca does
// (`main/ipc/notifications/native-notification-lifecycle.ts` `logNativeNotificationFailure`, called from the `failed`
// handler of `native-notification-delivery.ts`); Settings › Notifications says it beside its way to System Settings.
// The answer is the refusal's words, or null where the notification was posted.
export async function deliver(fields) {
  try {
    await poly.app.notify(fields);
    keepNotificationOutcome(null);
    return null;
  } catch (error) {
    const words = String(error?.message || error);
    console.warn(`[notifications] notification failed to show: ${words}`);
    keepNotificationOutcome(words);
    return words;
  }
}

export function post(summary, words) {
  const project = shell.projectById(summary.project);
  const body = project ? `${project.name} · ${words}` : words;
  // macOS refuses when notifications are disabled for Poly in System Settings: `deliver` records the reason for Settings
  // without showing a modal pop-up.
  void deliver({ title: summary.title || 'New chat', body, chat: summary.id, sound: sound() });
}

export const openNotificationSettings = () => taskNative('notificationSettings');

// Settings › Notifications' Test button: posts one immediate notification using the selected sound, returning any
// refusal message so the row can display it inline.
export async function test() {
  const refused = await deliver({ title: 'Poly', body: 'This is a test notification', sound: sound() });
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
      if (wants) void deliver({ title: run.name, body: run.error || run.notificationMessage || `Scheduled task ${run.status}`, chat: run.chatId, sound: sound() });
    }
    poly.store.set('schedule-notification-attempts', attempted);
}
