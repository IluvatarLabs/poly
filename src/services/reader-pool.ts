// Warm multiplexed IPC Reader Worker pool: long-lived `src/importer.ts` children, one for History's index (`INDEX_CALLS`)
// and one for every other read, each idle-reaped after 90 s with no pending callers, backed by a 30 s read cache and,
// where a read asks for it, 24 h on disk, given at once and read again behind it.
import { fork, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PolyError } from '../contract.ts';
import type { AcpFacts } from '../acp-client.ts';
import { CUA_HELPER_APP } from '../final-machines/cua-mcp.ts';
import type { Calls, Failure } from '../importer.ts';
import { onDisk, replaceFile } from '../log.ts';
import { killProcessGroup } from '../platform/index.ts';

const IMPORTER = fileURLToPath(new URL('../importer.ts', import.meta.url));

/** Which reading child a call goes to: History's index, or every other read. */
type Role = 'index' | 'reader';
/**
 * The calls on History's index (`<data>/cache/history.db`), in a reading child of their own: a first index reads every
 * transcript for seconds to minutes, and the reads a send waits on (`readWithin`) never wait behind it, as Claude's
 * History listing had a child of its own before the index. One child writes the index, so two never read a log into it at once.
 */
const INDEX_CALLS: ReadonlySet<string> = new Set(['historyList', 'historyRow', 'historyStale', 'chatHeld', 'chatSearch']);

/**
 * A reading child, its stderr a pipe of its own whose lines go into the engine's log. Never the engine's own stderr:
 * libuv makes a standard descriptor a child inherits blocking (`uv__process_child_init`, `uv__nonblock_fcntl(fd, 0)`),
 * and the open file is the engine's, which then stays blocking once the child has gone (Node's exit restores the mode
 * the child started with). The engine's next write to a stderr nobody reads (an ssh channel that stalled) then stops
 * its whole event loop: no request is answered, and neither the end of its input nor its idle end can end it
 * (`server/stdio.ts`).
 */
function forkReader(env: NodeJS.ProcessEnv): ChildProcess {
  const child = fork(IMPORTER, [], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], detached: true, execArgv: [], env });
  child.stderr?.on('data', (chunk: Buffer) => process.stderr.write(chunk));
  return child;
}

/** A read also kept on disk, for the next start: refused where `valid` says it is no such answer. */
export interface DiskCache { file: string; ttlMs: number; valid: (value: unknown) => boolean }

const DISK_CACHE_VERSION = 1;

function readDiskCache(disk: DiskCache): { at: number; value: unknown } | null {
  let kept: { version?: unknown; at?: unknown; value?: unknown } | null;
  try { kept = JSON.parse(fs.readFileSync(disk.file, 'utf8')); } catch { return null; }
  return kept?.version === DISK_CACHE_VERSION && typeof kept.at === 'number' && Date.now() - kept.at < disk.ttlMs && disk.valid(kept.value)
    ? { at: kept.at, value: kept.value } : null;
}

/** Reconstructs an engine-level error from a reader child's serialized failure payload. */
export const raised = ({ message, code, status }: Failure): Error =>
  (code ? new PolyError(code, message) : Object.assign(new Error(message), status === undefined ? {} : { status }));

/** Terminates a detached reader child's process group immediately. */
function endGroup(child: ChildProcess): void {
  if (!child.pid) return;
  killProcessGroup(child.pid, 'SIGKILL');
}

export class ReaderPool {
  static readonly READER_IDLE_MS = 90_000;
  static readonly READ_CACHE_MS = 30_000;
  static readonly DISK_STALE_MS = 24 * 60 * 60_000;

  private readonly readers = new Set<ChildProcess>();
  /** Told what an ACP agent's `initialize` said of it in a reading child (`importer.ts`), for the engine to keep. */
  onFacts: ((agent: string, facts: AcpFacts) => void) | null = null;
  /** Each role's warm child and its idle timer. */
  private readonly roles: Record<Role, { child: ChildProcess | null; idle: NodeJS.Timeout | null }> = {
    index: { child: null, idle: null }, reader: { child: null, idle: null },
  };
  private readerSeq = 0;
  private readonly readerPending = new Map<number, { child: ChildProcess; resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private readonly readCache = new Map<string, { at: number; value: unknown }>();
  private readonly readInflight = new Map<string, Promise<unknown>>();
  private cacheEpoch = 0;
  private readonly diskWriteEpoch = new Map<string, number>();
  private closed = false;

  private ensureReader(role: Role): ChildProcess {
    const slot = this.roles[role];
    if (slot.child && slot.child.connected && slot.child.exitCode === null && slot.child.signalCode === null) {
      return slot.child;
    }
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (!env.UV_THREADPOOL_SIZE) env.UV_THREADPOOL_SIZE = '64';
    // `cua-mcp.ts` drops `POLY_CUA_APP` from the engine's env at load so agents and shells never inherit it; hand it
    // back only to the `reader` child (which handles `/api/integrations` CUA presets), whose top-level import drops it
    // again before spawning any CLI or SDK child (`src/importer.ts`).
    if (role === 'reader' && CUA_HELPER_APP) env.POLY_CUA_APP = CUA_HELPER_APP;
    const child = forkReader(env);
    slot.child = child;
    this.readers.add(child);
    const failAll = (error: Error) => {
      if (slot.child === child) {
        slot.child = null;
        if (slot.idle) { clearTimeout(slot.idle); slot.idle = null; }
      }
      for (const [id, pending] of this.readerPending) {
        if (pending.child !== child) continue;
        this.readerPending.delete(id);
        pending.reject(error);
      }
    };
    child.on('message', (reply: { id?: number; value?: unknown; error?: Failure; acpFacts?: { agent: string; facts: AcpFacts } }) => {
      if (reply?.acpFacts && typeof reply.acpFacts.agent === 'string') { this.onFacts?.(reply.acpFacts.agent, reply.acpFacts.facts); return; }
      if (!reply || typeof reply !== 'object' || typeof reply.id !== 'number') return;
      const pending = this.readerPending.get(reply.id);
      if (!pending) return;
      this.readerPending.delete(reply.id);
      if ('error' in reply && reply.error) pending.reject(raised(reply.error));
      else pending.resolve(reply.value);
      this.scheduleReaderReap(role);
    });
    child.once('error', error => {
      if (!child.pid) this.readers.delete(child);
      failAll(error);
    });
    child.once('exit', (code, signal) => {
      this.readers.delete(child);
      failAll(this.closed
        ? new PolyError('unavailable', 'Poly is stopping.')
        : new Error(`Poly's reading of the sessions ended before it answered (${code ?? signal}).`));
    });
    return child;
  }

  /** Whether a call to `child` is still waiting on its answer. */
  private busy(child: ChildProcess): boolean {
    for (const pending of this.readerPending.values()) if (pending.child === child) return true;
    return false;
  }

  private scheduleReaderReap(role: Role): void {
    const slot = this.roles[role];
    if (slot.idle) { clearTimeout(slot.idle); slot.idle = null; }
    if (!slot.child || this.busy(slot.child)) return;
    const target = slot.child;
    slot.idle = setTimeout(() => {
      slot.idle = null;
      if (slot.child !== target || this.busy(target)) return;
      this.retireReader(target);
    }, ReaderPool.READER_IDLE_MS);
    slot.idle.unref();
  }

  retireReader(child: ChildProcess): void {
    for (const slot of Object.values(this.roles)) {
      if (slot.child !== child) continue;
      slot.child = null;
      if (slot.idle) { clearTimeout(slot.idle); slot.idle = null; }
    }
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      if (child.connected) child.send({ shutdown: true }, () => {});
      else endGroup(child);
    } catch {
      endGroup(child);
    }
    const fallback = setTimeout(() => {
      if (this.readers.has(child)) endGroup(child);
    }, 3_000);
    fallback.unref();
    child.once('exit', () => clearTimeout(fallback));
  }

  retireIfIdle(): void {
    for (const slot of Object.values(this.roles)) if (slot.child && !this.busy(slot.child)) this.retireReader(slot.child);
  }

  invalidateReadCache(prefix = ''): void {
    this.cacheEpoch += 1;
    for (const key of [...this.readCache.keys()]) if (key.startsWith(prefix)) this.readCache.delete(key);
    for (const key of [...this.readInflight.keys()]) if (key.startsWith(prefix)) this.readInflight.delete(key);
  }

  /** Starts a read, or joins the one under way unless `anew`. Its answer is kept only while it is still the key's own: a
   *  read begun after it, an invalidation or a primed value each put it aside. */
  private load<T>(key: string, load: () => Promise<T>, disk: DiskCache | undefined, anew: boolean): Promise<T> {
    const inflight = anew ? undefined : this.readInflight.get(key);
    if (inflight) return inflight as Promise<T>;
    const current = () => this.readInflight.get(key) === pending;
    const pending: Promise<T> = load().then(value => {
      if (current()) this.primeCachedRead(key, value, disk);
      return value;
    }, error => {
      if (current()) this.readInflight.delete(key);
      throw error;
    });
    this.readInflight.set(key, pending);
    return pending;
  }

  /** The key's answer: kept under 30 s ago, or on disk within its time while it is read again; else read now. */
  async cachedRead<T>(key: string, load: () => Promise<T>, { fresh = false, disk }: { fresh?: boolean; disk?: DiskCache } = {}): Promise<T> {
    if (!fresh) {
      const hit = this.peek(key, disk);
      const age = hit ? performance.now() - hit.at : Infinity;
      if (hit && age < ReaderPool.READ_CACHE_MS) return hit.value as T;
      if (hit && age < (disk?.ttlMs ?? 0)) {
        void this.load(key, load, disk, false).catch(() => {});
        return hit.value as T;
      }
    }
    return this.load(key, load, disk, fresh);
  }

  private peek(key: string, disk?: DiskCache): { at: number; value: unknown } | undefined {
    const kept = this.readCache.get(key) ? null : disk && readDiskCache(disk);
    if (kept) this.readCache.set(key, { at: performance.now() - (Date.now() - kept.at), value: kept.value });
    return this.readCache.get(key);
  }
  peekCachedRead(key: string, disk: DiskCache): unknown {
    return this.peek(key, disk)?.value;
  }

  primeCachedRead(key: string, value: unknown, disk?: DiskCache): void {
    this.readInflight.delete(key);
    if (this.closed || (disk && !disk.valid(value))) return;
    this.readCache.set(key, { at: performance.now(), value });
    if (!disk) return;
    const epoch = this.cacheEpoch;
    const seq = (this.diskWriteEpoch.get(disk.file) ?? 0) + 1;
    this.diskWriteEpoch.set(disk.file, seq);
    const stale = () => this.closed || this.cacheEpoch !== epoch || this.diskWriteEpoch.get(disk.file) !== seq;
    const text = JSON.stringify({ version: DISK_CACHE_VERSION, at: Date.now(), value });
    const idle = () => true;
    onDisk(async () => { if (!stale()) await fs.promises.mkdir(path.dirname(disk.file), { recursive: true }); }, idle)
      .then(() => (stale() ? undefined : replaceFile(disk.file, text, undefined, idle, stale)))
      .catch(error => console.error(`Poly could not keep ${disk.file}:`, (error as Error).message));
  }

  /** Reads the key again behind the answer kept for it. */
  revalidateCachedRead<T>(key: string, load: () => Promise<T>, disk?: DiskCache): void {
    if (!this.closed) void this.load(key, load, disk, true).catch(() => {});
  }

  read<K extends keyof Calls>(call: K, ...args: Parameters<Calls[K]>): Promise<Awaited<ReturnType<Calls[K]>>> {
    return this.ask(call, args, null) as Promise<Awaited<ReturnType<Calls[K]>>>;
  }

  /**
   * A read a send waits on, bounded: past `limit` ms it is refused in words that name it, and the reading child, which
   * may be stuck, is retired, so the next read starts another; "Sending…" never waits on it unseen.
   */
  readWithin<K extends keyof Calls>(limit: number, call: K, ...args: Parameters<Calls[K]>): Promise<Awaited<ReturnType<Calls[K]>>> {
    return this.ask(call, args, limit) as Promise<Awaited<ReturnType<Calls[K]>>>;
  }

  private ask(call: keyof Calls, args: unknown[], limit: number | null): Promise<unknown> {
    if (this.closed) return Promise.reject(new PolyError('unavailable', 'Poly is stopping.'));
    const role: Role = INDEX_CALLS.has(call) ? 'index' : 'reader';
    const slot = this.roles[role];
    if (slot.idle) { clearTimeout(slot.idle); slot.idle = null; }
    const child = this.ensureReader(role);
    const id = ++this.readerSeq;
    return new Promise<unknown>((resolve, reject) => {
      const timer = limit === null ? null : setTimeout(() => {
        if (!this.readerPending.delete(id)) return;
        reject(new PolyError('unavailable', `Poly's reading of the sessions (${call}) gave no answer within ${Math.round(limit / 1000)} s.`));
        this.retireReader(child);
      }, limit);
      timer?.unref();
      this.readerPending.set(id, {
        child,
        resolve: value => { if (timer) clearTimeout(timer); resolve(value); },
        reject: error => { if (timer) clearTimeout(timer); reject(error); },
      });
      const failSend = (error: Error) => {
        if (this.readerPending.delete(id)) reject(error);
        this.retireReader(child);
      };
      try {
        child.send({ id, call, args }, error => { if (error) failSend(error); });
      } catch (error) {
        failSend(error as Error);
      }
    });
  }

  /** Ends every reading child; settles as each has gone. */
  close(): Promise<void>[] {
    this.closed = true;
    this.cacheEpoch += 1;
    this.diskWriteEpoch.clear();
    for (const slot of Object.values(this.roles)) {
      if (slot.idle) { clearTimeout(slot.idle); slot.idle = null; }
      slot.child = null;
    }
    for (const [id, pending] of this.readerPending) {
      this.readerPending.delete(id);
      pending.reject(new PolyError('unavailable', 'Poly is stopping.'));
    }
    this.readCache.clear();
    this.readInflight.clear();
    return [...this.readers].map(child => new Promise<void>(done => {
      if (child.exitCode !== null || child.signalCode !== null) { done(); return; }
      child.once('exit', () => done()).once('error', () => { if (!child.pid) done(); });
      endGroup(child);
    }));
  }
}
