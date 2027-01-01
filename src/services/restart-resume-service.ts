import fs from 'node:fs';
import path from 'node:path';
import { ofSession, type ChatEntry } from './engine-types.ts';

interface InterruptedEntry {
  id: string;
  turn: string;
  auto: boolean;
}

interface InterruptedSnapshot {
  version: 1;
  at: string;
  chats: InterruptedEntry[];
}

export interface RestartResumeHost {
  root: string;
  entries: Map<string, ChatEntry>;
  isClosed: () => boolean;
  holds: (entry: ChatEntry) => boolean;
  requestsCount: (entry: ChatEntry) => number;
  resumeOnRestart: () => boolean;
  resumeChat: (chatId: string) => Promise<void>;
  touched: (entry: ChatEntry) => void;
  notice: (entry: ChatEntry, text: string) => void;
}

/**
 * Tracks chats cut short by *this* engine's restart (never historical abandoned cuts) and optionally auto-resumes
 * chats that were actively working at clean shutdown when `settings.resumeOnRestart` is enabled.
 *
 * Each engine owns its own `<dataDir>/interrupted.json`, so restarting Poly on the Mac never touches active turns
 * on remote SSH hosts, and updating a remote host tracks only that host's cut turns. Still-unresumed, undismissed
 * cut chats carry over with `auto: false` across idle/subsequent restarts so a remote holder idling out never drops
 * the banner list before the user sees it.
 */
export class RestartResumeService {
  private readonly host: RestartResumeHost;
  private readonly file: string;
  /** Consume-once map (`chatId -> { turn, auto }`) loaded from `interrupted.json` on startup. */
  private readonly planned = new Map<string, { turn: string; auto: boolean }>();
  /** Chats cut by restart (`chatId -> turnId`); surfaced as `ChatSummary.restartCut` until resumed/dismissed. */
  private readonly cutOnStartup = new Map<string, string>();
  /** Subset of `cutOnStartup` eligible for opt-in auto-resume (strictly actively working at clean shutdown, never crashes or waiting). */
  private readonly plannedAuto: { id: string; turn: string }[] = [];

  constructor(host: RestartResumeHost) {
    this.host = host;
    this.file = path.join(host.root, 'interrupted.json');
    this.loadShutdownSnapshot();
  }

  /** Reads and immediately deletes `<dataDir>/interrupted.json` so a planned restart snapshot fires at most once. */
  private loadShutdownSnapshot(): void {
    let raw: string;
    try { raw = fs.readFileSync(this.file, 'utf8'); } catch { return; }
    try { fs.rmSync(this.file, { force: true }); } catch { /* Best-effort consume-once delete. */ }
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return; }
    const list = (parsed && typeof parsed === 'object' && Array.isArray((parsed as InterruptedSnapshot).chats))
      ? (parsed as InterruptedSnapshot).chats : [];
    for (const item of list) {
      if (item && typeof item.id === 'string' && item.id && typeof item.turn === 'string' && item.turn) {
        this.planned.set(item.id, { turn: item.turn, auto: item.auto === true });
      }
    }
  }

  /** Whether an active turn belongs to a chat eligible for restart tracking (excludes `!` shells, stopped turns, workers, and sub-agents). */
  private isEligibleRun(entry: ChatEntry): boolean {
    const run = entry.run;
    if (!run || run.finished) return false;
    return !(
      run.shell === true
      || run.userStopped || run.withdrawn || run.ending || run.turn.stopped || run.stoppedByParent
      || entry.meta.factoryStoppedTurn === run.id
      || entry.meta.archived || entry.meta.subagent || entry.meta.factoryWorker === true || ofSession(entry)
    );
  }

  /** Whether an active turn can be automatically resumed after a planned shutdown (actively working, not waiting on the user). */
  isResumable(entry: ChatEntry): boolean {
    return this.isEligibleRun(entry) && this.host.requestsCount(entry) === 0 && entry.setup?.held?.failed !== true;
  }

  /**
   * Snapshots still-unresumed cut chats (`auto: false`), waiting chats (`auto: false`), and—only when
   * `resumeOnRestart` is on—actively working turns (`auto: true`) BEFORE `close()` cancels turns.
   * When the user opts out (`resumeOnRestart: false`), actively working turns are omitted so reopening neither
   * auto-resumes them nor nags with the sidebar strip (each chat keeps its own inline Resume button).
   */
  captureShutdown(entries: Iterable<ChatEntry>): void {
    const byId = new Map<string, InterruptedEntry>();
    const autoOn = this.host.resumeOnRestart();
    for (const [id, turn] of this.cutOnStartup) {
      const entry = this.host.entries.get(id);
      if (!entry || entry.meta.archived || entry.run || entry.lastTurn !== turn) continue;
      if (entry.end?.status !== 'interrupted' || entry.end.category !== 'restart') continue;
      byId.set(id, { id, turn, auto: false });
    }
    for (const entry of entries) {
      if (!this.isEligibleRun(entry)) continue;
      const run = entry.run!;
      const waiting = this.host.requestsCount(entry) > 0 || entry.setup?.held?.failed === true;
      if (waiting) byId.set(entry.id, { id: entry.id, turn: run.id, auto: false });
      else if (autoOn) byId.set(entry.id, { id: entry.id, turn: run.id, auto: true });
    }
    const chats = [...byId.values()];
    if (!chats.length) {
      try { fs.rmSync(this.file, { force: true }); } catch { /* Ignore missing file. */ }
      return;
    }
    const payload: InterruptedSnapshot = { version: 1, at: new Date().toISOString(), chats };
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, this.file);
    } catch (error) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* Ignore cleanup failure. */ }
      console.error('Poly could not write interrupted-chat snapshot on shutdown:', (error as Error).message);
    }
  }

  /**
   * Records a chat opened at startup if it was cut by restart (and is not a `!` shell-only turn):
   * - Planned shutdown (or carried-over undismissed cut): present in `interrupted.json` with matching turn.
   * - Crash: had an unfinished turn (`!ended`) with `!stoppedThisTurn` (manual banner only; never auto-resumed).
   * Historical `ended.error.category === 'restart'` chats absent from `interrupted.json` are intentionally ignored.
   */
  noteOpened(
    entry: ChatEntry,
    info: {
      lastTurn: { turn: string } | undefined;
      ended: { status: string; error?: { category?: string } | null } | null;
      stoppedThisTurn: boolean;
      shellOnly: boolean;
    },
  ): void {
    if (entry.meta.archived || entry.meta.subagent || entry.meta.factoryWorker === true || ofSession(entry)) return;
    const { lastTurn, ended, stoppedThisTurn, shellOnly } = info;
    if (!lastTurn || stoppedThisTurn || shellOnly) return;
    const planned = this.planned.get(entry.id);
    if (planned && planned.turn === lastTurn.turn && (!ended || (ended.status === 'interrupted' && ended.error?.category === 'restart'))) {
      this.cutOnStartup.set(entry.id, lastTurn.turn);
      if (planned.auto) this.plannedAuto.push({ id: entry.id, turn: lastTurn.turn });
      return;
    }
    if (!ended) {
      this.cutOnStartup.set(entry.id, lastTurn.turn);
    }
  }

  isCut(chatId: string): boolean {
    return this.cutOnStartup.has(chatId);
  }

  clear(chatId: string): boolean {
    return this.cutOnStartup.delete(chatId);
  }

  /** Clears `restartCut` for the named chats (or all currently cut chats when omitted) and emits summaries. */
  dismiss(chatIds?: string[]): number {
    const targets = chatIds ? chatIds : [...this.cutOnStartup.keys()];
    let cleared = 0;
    for (const id of targets) {
      if (!this.cutOnStartup.delete(id)) continue;
      cleared += 1;
      const entry = this.host.entries.get(id);
      if (entry && this.host.holds(entry)) this.host.touched(entry);
    }
    return cleared;
  }

  /** Auto-resumes chats from a clean planned shutdown (`auto: true`) when `settings.resumeOnRestart` is enabled. */
  async autoResumePlanned(): Promise<void> {
    const candidates = this.plannedAuto.splice(0);
    if (this.host.isClosed() || !this.host.resumeOnRestart() || !candidates.length) return;
    for (const { id, turn } of candidates) {
      if (this.host.isClosed()) return;
      const entry = this.host.entries.get(id);
      if (
        !entry || !this.host.holds(entry) || entry.run || entry.meta.archived
        || entry.lastTurn !== turn || entry.end?.status !== 'interrupted' || entry.end.category !== 'restart'
        || this.host.requestsCount(entry) > 0 || entry.setup?.held?.failed === true || !this.cutOnStartup.has(id)
      ) continue;
      try {
        await this.host.resumeChat(id);
      } catch (error) {
        if (!this.host.isClosed() && this.host.holds(entry)) {
          this.host.notice(entry, `Poly could not auto-resume after restart: ${(error as Error).message}`);
        }
      }
    }
  }
}
