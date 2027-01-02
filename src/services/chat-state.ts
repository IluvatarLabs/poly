// What a chat is doing, and when that is worth telling the person: the one rule every list, count, badge, banner and
// phone alert follows. The states are SITREP's (`fleet/protocol.ts` `stateOf`), without its `done`: a chat does not end.
import { execFile } from 'node:child_process';
import type { AlertKind, ChatSummary, Settings } from '../contract.ts';

type Known = Pick<ChatSummary, 'waitingFor' | 'terminalWaiting' | 'last'>;

// A turn that failed; none while one runs (`ChatSummary.last`).
const failed = (chat: Known): boolean => chat.last === 'failed' || chat.last === 'limit';

/** `working`: a turn runs, or work the chat began will wake it. `silent`: its turn has said nothing for too long. */
export function chatState(chat: Known, working: boolean, silent = false): ChatSummary['state'] {
  if (chat.waitingFor || chat.terminalWaiting) return 'needs-you';
  if (failed(chat)) return 'failed';
  return !working ? 'idle' : silent ? 'stuck' : 'working';
}

/** A chat of another machine whose Poly is older than `state`: by what its summary does say, so never `stuck`. */
export function withState<T extends ChatSummary>(chat: T): T {
  if (chat.state) return chat;
  const working = chat.status === 'running' || chat.subagents > 0;
  return { ...chat, state: chatState(chat, working), ...(working ? { since: chat.since ?? chat.updatedAt } : {}) };
}

/** What a change of a chat's summary asks of the person at once; a turn's end is told once it has settled (`endKind`). */
export function askKind(prev: Partial<ChatSummary> = {}, next: ChatSummary): AlertKind | null {
  if (next.archived) return null;
  if (next.waitingFor && (next.waitingFor !== prev.waitingFor || (next.waitingRequestId ?? null) !== (prev.waitingRequestId ?? null)
    || next.waiting > (prev.waiting ?? 0))) return next.waitingFor;
  if (next.terminalWaiting && JSON.stringify(next.terminalWaiting) !== JSON.stringify(prev.terminalWaiting ?? null)) return 'terminal';
  return next.state === 'stuck' && prev.state !== 'stuck' ? 'stuck' : null;
}

/** Whether the chat has yet to come to rest: a turn runs, or work (`since`) will wake it and its last turn did not fail. */
export const isBusy = (chat: ChatSummary | undefined): boolean =>
  Boolean(chat && (chat.status === 'running' || (!failed(chat) && chat.since)));

/**
 * What a chat that has come to rest says: nothing where the person stopped it, where it will wake by itself (`wakes`), where
 * a scheduled task tells of its own runs, or where another chat that started it gets its answer (`reports`).
 */
export function endKind(chat: ChatSummary): AlertKind | null {
  if (chat.archived || chat.scheduledRun || chat.reports || chat.waitingFor) return null;
  if (failed(chat)) return 'failed';
  return chat.last === 'completed' || chat.last === 'cut' ? (chat.wakes ? null : 'finished') : null;
}

export const NOTIFICATIONS: Required<NonNullable<Settings['notifications']>> = { finished: 'background', approvals: true, questions: true, problems: true, stuckMinutes: 45 };

/** Whether the person's settings let this alert through; Claude's own message (`message`) is Claude Code's setting to silence. */
export function wanted(kind: AlertKind, chat: ChatSummary | undefined, settings: Settings): boolean {
  const own = { ...NOTIFICATIONS, ...settings.notifications };
  if (kind === 'message') return true;
  if (kind === 'finished') return own.finished !== 'never';
  if (kind === 'failed' || kind === 'stuck') return own.problems;
  const asks = kind === 'question' || (kind === 'terminal' && ['question', 'auth'].includes(chat?.terminalWaiting?.kind ?? ''));
  return asks ? own.questions : own.approvals;
}

const AWAY_MS = 180_000;
const read = (args: string[]): Promise<string> => new Promise(resolve => {
  execFile('/usr/sbin/ioreg', args, { timeout: 3_000 }, (error, out) => { resolve(error ? '' : out); });
});
/** Whether the Mac is locked, or untouched for three minutes (Orca's figure): read only while an alert is due. Null where it cannot be told. */
export async function isAway(): Promise<boolean | null> {
  const [idle, root] = await Promise.all([read(['-c', 'IOHIDSystem', '-r', '-d', '1', '-k', 'HIDIdleTime']), read(['-n', 'Root', '-d', '1', '-r'])]);
  const still = /"HIDIdleTime" = (\d+)/.exec(idle);
  return still && (Number(still[1]) / 1e6 >= AWAY_MS || /"IOConsoleLocked" = Yes/.test(root));
}
