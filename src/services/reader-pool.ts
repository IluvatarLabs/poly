// Warm multiplexed IPC Reader Worker pool: one long-lived `src/importer.ts` child (Claude History alone excepted, `readAlone`),
// idle-reaped after 90 s with no pending callers, backed by a 30 s read cache, 5 min memory SWR, and optional 24 h disk SWR.
import { fork, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PolyError } from '../contract.ts';
import type { Calls, Failure } from '../importer.ts';
import { killProcessGroup } from '../platform/index.ts';

const IMPORTER = fileURLToPath(new URL('../importer.ts', import.meta.url));

/**
 * A reading child, its stderr a pipe of its own whose lines go into the engine's log. Never the engine's own stderr:
 * libuv makes a standard descriptor a child inherits blocking (`uv__process_child_init`, `uv__nonblock_fcntl(fd, 0)`),
 * and the open file is the engine's, which then stays blocking once the child has gone (Node's exit restores the mode
 * the child started with). The engine's next write to a stderr nobody reads (an ssh channel that stalled) then stops
 * its whole event loop: no request is answered, and neither the end of its input nor its idle end can end it
 * (`server/stdio.ts`).
 */
function forkReader(env: NodeJS.ProcessEnv): ChildProcess {
  const child = fork(IMPORTER, [], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], detached: process.platform !== 'win32', execArgv: [], env });
  child.stderr?.on('data', (chunk: Buffer) => process.stderr.write(chunk));
  return child;
}

export interface DiskCacheOptions<T = unknown> {
  file: string;
  ttlMs: number;
  agent?: string;
  validate?: (value: unknown) => value is T;
  shouldPersist?: (value: unknown) => boolean;
}

export interface CachedReadOptions<T = unknown> {
  fresh?: boolean;
  staleMs?: number;
  clone?: boolean;
  disk?: DiskCacheOptions<T>;
}

const DISK_CACHE_VERSION = 1;
const FUTURE_SKEW_MS = 60_000;

async function readDiskCache<T>(disk: DiskCacheOptions<T>): Promise<{ at: number; value: T } | null> {
  let raw: string;
  try {
    raw = await fs.promises.readFile(disk.file, 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid cache envelope.');
    const entry = parsed as { version?: unknown; at?: unknown; value?: unknown };
    if (entry.version !== DISK_CACHE_VERSION || typeof entry.at !== 'number' || !Number.isFinite(entry.at)) {
      throw new Error('Unsupported cache version.');
    }
    const age = Date.now() - entry.at;
    if (age < -FUTURE_SKEW_MS || age >= disk.ttlMs) {
      void fs.promises.unlink(disk.file).catch(() => {});
      return null;
    }
    if (disk.validate && !disk.validate(entry.value)) throw new Error('Invalid cached payload.');
    return { at: entry.at, value: entry.value as T };
  } catch {
    void fs.promises.unlink(disk.file).catch(() => {});
    return null;
  }
}

/** Reconstructs an engine-level error from a reader child's serialized failure payload. */
export const raised = ({ message, code, status }: Failure): Error =>
  (code ? new PolyError(code, message) : Object.assign(new Error(message), status === undefined ? {} : { status }));

/** Terminates a detached reader child's process group immediately. */
export function endGroup(child: ChildProcess): void {
  if (!child.pid) return;
  killProcessGroup(child.pid, 'SIGKILL');
}

export class ReaderPool {
  static readonly READER_IDLE_MS = 90_000;
  static readonly READ_CACHE_MS = 30_000;
  static readonly READ_STALE_MS = 5 * 60_000;
  static readonly DISK_STALE_MS = 24 * 60 * 60_000;

  private readonly readers = new Set<ChildProcess>();
  private readerChild: ChildProcess | null = null;
  private readerSeq = 0;
  private readonly readerPending = new Map<number, { child: ChildProcess; resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private readerIdleTimer: NodeJS.Timeout | null = null;
  private readonly readCache = new Map<string, { at: number; value: unknown }>();
  private readonly readInflight = new Map<string, Promise<unknown>>();
  private readonly keySeq = new Map<string, number>();
  private readonly diskWrites = new Map<string, Promise<void>>();
  private diskWriteSeq = 0;
  private cacheEpoch = 0;
  private closed = false;

  private ensureReader(): ChildProcess {
    if (this.readerChild && this.readerChild.connected && this.readerChild.exitCode === null && this.readerChild.signalCode === null) {
      return this.readerChild;
    }
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (!env.UV_THREADPOOL_SIZE) env.UV_THREADPOOL_SIZE = '64';
    const child = forkReader(env);
    this.readerChild = child;
    this.readers.add(child);
    const failAll = (error: Error) => {
      if (this.readerChild === child) {
        this.readerChild = null;
        if (this.readerIdleTimer) { clearTimeout(this.readerIdleTimer); this.readerIdleTimer = null; }
      }
      for (const [id, pending] of this.readerPending) {
        if (pending.child !== child) continue;
        this.readerPending.delete(id);
        pending.reject(error);
      }
    };
    child.on('message', (reply: { id?: number; value?: unknown; error?: Failure }) => {
      if (!reply || typeof reply !== 'object' || typeof reply.id !== 'number') return;
      const pending = this.readerPending.get(reply.id);
      if (!pending) return;
      this.readerPending.delete(reply.id);
      if ('error' in reply && reply.error) pending.reject(raised(reply.error));
      else pending.resolve(reply.value);
      this.scheduleReaderReap();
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

  private scheduleReaderReap(): void {
    if (this.readerIdleTimer) { clearTimeout(this.readerIdleTimer); this.readerIdleTimer = null; }
    if (!this.readerChild || this.readerPending.size > 0) return;
    const target = this.readerChild;
    this.readerIdleTimer = setTimeout(() => {
      this.readerIdleTimer = null;
      if (this.readerChild !== target || this.readerPending.size > 0) return;
      this.retireReader(target);
    }, ReaderPool.READER_IDLE_MS);
    this.readerIdleTimer.unref?.();
  }

  retireReader(child: ChildProcess): void {
    if (this.readerChild === child) {
      this.readerChild = null;
      if (this.readerIdleTimer) { clearTimeout(this.readerIdleTimer); this.readerIdleTimer = null; }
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
    fallback.unref?.();
    child.once('exit', () => clearTimeout(fallback));
  }

  retireIfIdle(): void {
    if (this.readerChild && this.readerPending.size === 0) this.retireReader(this.readerChild);
  }

  private nextKeySeq(key: string): number {
    const seq = (this.keySeq.get(key) ?? 0) + 1;
    this.keySeq.set(key, seq);
    return seq;
  }

  private enqueueDiskWrite<T>(disk: DiskCacheOptions<T>, at: number, value: T, isStale: () => boolean): Promise<void> {
    const previous = this.diskWrites.get(disk.file) ?? Promise.resolve();
    const task = previous.then(async () => {
      if (isStale()) return;
      const tmp = `${disk.file}.${process.pid}.${++this.diskWriteSeq}.tmp`;
      try {
        await fs.promises.mkdir(path.dirname(disk.file), { recursive: true });
        if (isStale()) return;
        const envelope = disk.agent
          ? { version: DISK_CACHE_VERSION, agent: disk.agent, at, value }
          : { version: DISK_CACHE_VERSION, at, value };
        const handle = await fs.promises.open(tmp, 'w', 0o600);
        try {
          await handle.writeFile(JSON.stringify(envelope), 'utf8');
        } finally {
          await handle.close();
        }
        if (isStale()) {
          await fs.promises.unlink(tmp).catch(() => {});
          return;
        }
        await fs.promises.rename(tmp, disk.file);
      } catch {
        await fs.promises.unlink(tmp).catch(() => {});
      }
    });
    const tracked = task.finally(() => {
      if (this.diskWrites.get(disk.file) === tracked) this.diskWrites.delete(disk.file);
    });
    this.diskWrites.set(disk.file, tracked);
    return tracked;
  }

  currentCacheEpoch(): number {
    return this.cacheEpoch;
  }

  invalidateReadCache(prefix?: string): void {
    this.cacheEpoch += 1;
    if (!prefix) {
      this.readCache.clear();
      this.readInflight.clear();
      return;
    }
    for (const key of [...this.readCache.keys()]) if (key.startsWith(prefix)) this.readCache.delete(key);
    for (const key of [...this.readInflight.keys()]) if (key.startsWith(prefix)) this.readInflight.delete(key);
  }

  private startCachedLoad<T>(
    key: string,
    load: () => Promise<T>,
    options: { clone: boolean; disk?: DiskCacheOptions<T>; forceNew: boolean },
  ): Promise<T> {
    if (!options.forceNew) {
      const inflight = this.readInflight.get(key);
      if (inflight) return inflight as Promise<T>;
    }
    const epoch = this.cacheEpoch;
    const seq = this.nextKeySeq(key);
    const pending = load().then(value => {
      if (this.readInflight.get(key) === pending) this.readInflight.delete(key);
      const disk = options.disk;
      const cacheable = !disk?.shouldPersist || disk.shouldPersist(value);
      if (!this.closed && cacheable && epoch === this.cacheEpoch && this.keySeq.get(key) === seq) {
        const at = Date.now();
        this.readCache.set(key, { at, value: options.clone ? structuredClone(value) : value });
        if (disk) {
          void this.enqueueDiskWrite(disk, at, value, () => this.cacheEpoch !== epoch || this.keySeq.get(key) !== seq);
        }
      }
      return value;
    }, error => {
      if (this.readInflight.get(key) === pending) this.readInflight.delete(key);
      throw error;
    });
    this.readInflight.set(key, pending);
    return pending;
  }

  async cachedRead<T>(key: string, load: () => Promise<T>, options: CachedReadOptions<T> = {}): Promise<T> {
    const fresh = options.fresh === true;
    const staleMs = options.staleMs ?? 0;
    const clone = options.clone !== false;
    const disk = options.disk;
    const deliver = (value: T): T => (clone ? structuredClone(value) : value);
    if (!fresh) {
      const hit = this.readCache.get(key);
      const age = hit ? Date.now() - hit.at : Infinity;
      if (hit && age < ReaderPool.READ_CACHE_MS) {
        return deliver(hit.value as T);
      }
      const effectiveStale = disk ? Math.max(staleMs, disk.ttlMs) : staleMs;
      if (hit && effectiveStale > 0 && age < effectiveStale) {
        void this.startCachedLoad(key, load, { clone, disk, forceNew: false }).catch(() => {});
        return deliver(hit.value as T);
      }
      if (disk) {
        const epochBeforeDisk = this.cacheEpoch;
        const fromDisk = await readDiskCache(disk);
        if (fromDisk) {
          const newer = this.readCache.get(key);
          if (newer && newer.at >= fromDisk.at && Date.now() - newer.at < ReaderPool.READ_CACHE_MS) {
            return deliver(newer.value as T);
          }
          if (!this.closed && this.cacheEpoch === epochBeforeDisk) {
            this.readCache.set(key, { at: fromDisk.at, value: clone ? structuredClone(fromDisk.value) : fromDisk.value });
            void this.startCachedLoad(key, load, { clone, disk, forceNew: false }).catch(() => {});
          }
          return deliver(fromDisk.value);
        }
      }
    }
    return deliver(await this.startCachedLoad(key, load, { clone, disk, forceNew: fresh }));
  }

  async peekCachedRead<T>(key: string, disk?: DiskCacheOptions<T>): Promise<T | null> {
    const hit = this.readCache.get(key);
    if (hit) return hit.value as T;
    if (!disk) return null;
    const fromDisk = await readDiskCache(disk);
    return fromDisk ? fromDisk.value : null;
  }

  primeCachedRead<T>(key: string, value: T, options: { clone?: boolean; disk?: DiskCacheOptions<T> } = {}): Promise<void> {
    if (this.closed) return Promise.resolve();
    const disk = options.disk;
    if (disk?.shouldPersist && !disk.shouldPersist(value)) return Promise.resolve();
    const epoch = this.cacheEpoch;
    const seq = this.nextKeySeq(key);
    this.readInflight.delete(key);
    const at = Date.now();
    const clone = options.clone !== false;
    this.readCache.set(key, { at, value: clone ? structuredClone(value) : value });
    if (disk) {
      return this.enqueueDiskWrite(disk, at, value, () => this.cacheEpoch !== epoch || this.keySeq.get(key) !== seq);
    }
    return Promise.resolve();
  }

  revalidateCachedRead<T>(key: string, load: () => Promise<T>, options: { clone?: boolean; disk?: DiskCacheOptions<T> } = {}): Promise<T> {
    if (this.closed) return Promise.reject(new PolyError('unavailable', 'Poly is stopping.'));
    return this.startCachedLoad(key, load, { clone: options.clone !== false, disk: options.disk, forceNew: true });
  }

  flushDiskWrites(): Promise<void> {
    if (!this.diskWrites.size) return Promise.resolve();
    return Promise.all([...this.diskWrites.values()].map(task => task.catch(() => {}))).then(() => {});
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
    if (call === 'history' && args[0] === 'claude') return this.readAlone(call, args);
    if (this.readerIdleTimer) { clearTimeout(this.readerIdleTimer); this.readerIdleTimer = null; }
    const child = this.ensureReader();
    const id = ++this.readerSeq;
    return new Promise<unknown>((resolve, reject) => {
      const timer = limit === null ? null : setTimeout(() => {
        if (!this.readerPending.delete(id)) return;
        reject(new PolyError('unavailable', `Poly's reading of the sessions (${call}) gave no answer within ${Math.round(limit / 1000)} s.`));
        this.retireReader(child);
      }, limit);
      timer?.unref?.();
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

  /**
   * Claude's full History listing reads in a dedicated child with libuv's threadpool raised to
   * 1024 and exits once it answers; every other read reuses the warm reader (`ensureReader`).
   */
  private readAlone(call: keyof Calls, args: unknown[]): Promise<unknown> {
    const child = forkReader({ ...process.env, UV_THREADPOOL_SIZE: '1024' });
    this.readers.add(child);
    return new Promise((resolve, reject) => {
      child.on('message', (reply: { id?: number; value?: unknown; error?: Failure }) => {
        if (reply?.id !== 1) return;
        if (reply.error) reject(raised(reply.error));
        else resolve(reply.value);
        this.retireReader(child);
      });
      child.once('error', error => {
        if (!child.pid) this.readers.delete(child);
        reject(error);
      });
      child.once('exit', (code, signal) => {
        this.readers.delete(child);
        reject(this.closed ? new PolyError('unavailable', 'Poly is stopping.') : new Error(`Poly's reading of the sessions ended before it answered (${code ?? signal}).`));
      });
      child.send({ id: 1, call, args }, error => {
        if (!error) return;
        reject(error);
        this.retireReader(child);
      });
    });
  }

  readCall(call: string, ...args: unknown[]): Promise<unknown> {
    return this.ask(call as keyof Calls, args, null);
  }

  close(): Promise<void>[] {
    this.closed = true;
    if (this.readerIdleTimer) { clearTimeout(this.readerIdleTimer); this.readerIdleTimer = null; }
    this.readerChild = null;
    for (const [id, pending] of this.readerPending) {
      this.readerPending.delete(id);
      pending.reject(new PolyError('unavailable', 'Poly is stopping.'));
    }
    this.readCache.clear();
    this.readInflight.clear();
    const pendingDiskWrites = [...this.diskWrites.values()].map(task => task.catch(() => {}));
    const childExits = [...this.readers].map(child => new Promise<void>(done => {
      if (child.exitCode !== null || child.signalCode !== null) { done(); return; }
      child.once('exit', () => done()).once('error', () => { if (!child.pid) done(); });
      endGroup(child);
    }));
    return [...childExits, ...pendingDiskWrites];
  }
}
