// One engine per data folder. Without it nothing but the HTTP server's port stops a second engine,
// and a second engine appends a false "interrupted" end to a turn that is still running as it opens (`src/engine.ts`,
// `open`). The lock is SQLite's exclusive lock on `<data>/engine.lock`, through Node's built-in SQLite (Node 26.7 has no
// `flock`): it is taken synchronously, so it fits the engine's constructor and covers every host, and the kernel drops it
// when the process dies, so a crash leaves nothing stale.
//
// Beside it, `<data>/engine.json` says who holds it: the engine's pid, its parent at the start, and for an engine run by
// another machine's Mac (`server/stdio.ts --remote`) its connection; its mtime is when that engine last heard a line from
// its Mac (`heard`), and `closing` is set once it is ending. A new engine of another machine that finds the lock held
// reads it to tell an earlier engine whose Mac is gone from one a Mac is using (`endStaleHolder`).
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { onDisk, writeFileAtomic } from './log.ts';
import { childProcesses } from './platform/index.ts';

/** SQLite's "database is locked" (`SQLITE_BUSY`): the low byte of the extended result code Node sets as `errcode`. */
const BUSY = 5;
const HOLDER = 'engine.json';
/** How long taking the lock retries on contention before refusing (`lockDataFolder`). */
const WAIT = 1000;
/** Shared buffer for synchronous jittered sleep between retries without spinning the CPU. */
const PAUSE = new Int32Array(new SharedArrayBuffer(4));
/** An earlier engine's end (`endStaleHolder`): its silence taken for a Mac gone, and the waits after SIGTERM and SIGKILL. */
const OWN_MS = 20_000;
const TERM_MS = 15_000;
const KILL_MS = 5_000;
/** Force restart (`endHolder`; an update gives `TERM_MS`): the waits after SIGTERM, then for what ran under the holder to end as it goes (as `macos/Poly/Engine.swift` `restart`). */
const FORCE_MS = 3_000;
const UNDER_MS = 2_000;

/** The lock is held by another process; its words are the refusal's. */
export class FolderInUse extends Error {
  readonly folder: string;
  constructor(folder: string) {
    super(`Another Poly is using ${folder}. Quit it, or set POLY_DATA to another folder.`);
    this.folder = folder;
  }
}

interface Holder {
  pid: number;
  /** Its parent when it took the lock: for an engine of another machine, the `ssh` session that runs it. */
  parent: number;
  remote: string | null;
  started: string;
  closing?: boolean;
  mode?: 'holder';
  socket?: string;
  version?: string;
}

function readHolder(folder: string): (Holder & { heard: number }) | null {
  try {
    const file = path.join(folder, HOLDER);
    const holder = JSON.parse(fs.readFileSync(file, 'utf8')) as Holder;
    if (!Number.isInteger(holder?.pid) || !Number.isInteger(holder?.parent)) return null;
    return { ...holder, heard: fs.statSync(file).mtimeMs };
  } catch {
    return null;
  }
}

/** Whether the lock is free now, taking it for no longer than the asking. */
function free(folder: string): boolean {
  const lock = new DatabaseSync(path.join(folder, 'engine.lock'));
  try {
    lock.exec('PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT');
    return true;
  } catch {
    return false;
  } finally {
    lock.close();
  }
}

/**
 * Takes the data folder's lock, or throws `FolderInUse` when another process holds it after retrying up to `WAIT` ms.
 * On `SQLITE_BUSY`, the connection is closed immediately so any `SHARED` lock taken during `BEGIN EXCLUSIVE` is released
 * before sleeping a short random jitter and retrying; SQLite's `busy_timeout` alone can livelock when two processes both
 * hold `SHARED` and wait for each other to drop it. Returns the release. The connection is the lock, and Node closes a
 * connection that is garbage-collected (`src/node_sqlite.cc`: `MakeWeak()`, and `sqlite3_close_v2` in the destructor),
 * so the holder keeps the release for as long as it uses the folder.
 */
export function lockDataFolder(
  folder: string,
  { remote = null, mode, socket, version }: { remote?: string | null; mode?: 'holder'; socket?: string; version?: string } = {},
): () => void {
  const lockPath = path.join(folder, 'engine.lock');
  const deadline = performance.now() + WAIT;
  let lock: DatabaseSync | null = null;
  for (;;) {
    const attempt = new DatabaseSync(lockPath);
    try {
      // In exclusive locking mode SQLite keeps the lock a transaction takes until the connection closes.
      attempt.exec('PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT');
      lock = attempt;
      break;
    } catch (error) {
      attempt.close();
      if ((Number((error as { errcode?: unknown }).errcode) & 0xff) !== BUSY) throw error;
      const left = deadline - performance.now();
      if (left <= 0) throw new FolderInUse(folder);
      Atomics.wait(PAUSE, 0, 0, Math.min(left, 10 + Math.floor(Math.random() * 40)));
    }
  }
  try {
    const holder: Holder = { pid: process.pid, parent: process.ppid, remote, started: new Date().toISOString(), mode, socket, version };
    writeFileAtomic(path.join(folder, HOLDER), `${JSON.stringify(holder)}\n`, { mode: 0o600 });
  } catch (error) {
    console.error(`Poly could not write ${path.join(folder, HOLDER)}:`, (error as Error).message);
  }
  return () => {
    if (readHolder(folder)?.pid === process.pid) fs.rmSync(path.join(folder, HOLDER), { force: true });
    lock!.close();
  };
}

let marking = false;
/** The engine holding `folder` heard its Mac now (the holder file's mtime): one mark at a time, however long the disk takes. */
export function heard(folder: string): void {
  if (marking) return;
  marking = true;
  const now = new Date();
  void onDisk(() => fs.promises.utimes(path.join(folder, HOLDER), now, now)).catch(() => {}).finally(() => { marking = false; });
}

/** The engine holding `folder` is ending: a new one waits for it instead of refusing. Waited for before the lock is let go. */
export async function closing(folder: string): Promise<void> {
  const holder = readHolder(folder);
  if (holder?.pid !== process.pid) return;
  const file = path.join(folder, HOLDER), marked = `${file}.closing`;
  // Not synced: a machine that goes down ends it too. It ends all the same where this fails.
  await onDisk(async () => {
    await fs.promises.writeFile(marked, `${JSON.stringify({ ...holder, closing: true })}\n`, { mode: 0o600 });
    await fs.promises.rename(marked, file);
  }).catch(() => {});
}

/** A process's parent and command line; null where it is not there. */
function processInfo(pid: number): Promise<{ ppid: number; command: string } | null> {
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      const command = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean).join(' ');
      return Promise.resolve(Number.isInteger(ppid) ? { ppid, command } : null);
    } catch {
      return Promise.resolve(null);
    }
  }
  return new Promise(resolve => {
    execFile('/bin/ps', ['-o', 'ppid=,command=', '-p', String(pid)], { timeout: 3_000, encoding: 'utf8' }, (error, out) => {
      const match = /^\s*(\d+)\s+(.*)$/.exec(String(out).trim());
      resolve(error || !match ? null : { ppid: Number(match[1]), command: match[2] });
    });
  });
}

/**
 * The processes with `folder`'s lock file open, but this one: for an engine from before `engine.json`. Linux: each
 * process's open files in `/proc` (this account's alone are readable); elsewhere `lsof`.
 */
async function lockOpeners(folder: string): Promise<number[]> {
  const file = fs.realpathSync(path.join(folder, 'engine.lock'));
  if (process.platform === 'linux') {
    const pids: number[] = [];
    for (const entry of await fs.promises.readdir('/proc').catch(() => [] as string[])) {
      if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
      const fds = await fs.promises.readdir(`/proc/${entry}/fd`).catch(() => [] as string[]);
      for (const fd of fds) {
        if (await fs.promises.readlink(`/proc/${entry}/fd/${fd}`).catch(() => '') === file) { pids.push(Number(entry)); break; }
      }
    }
    return pids;
  }
  return new Promise(resolve => {
    execFile('/usr/sbin/lsof', ['-t', '--', file], { timeout: 5_000, encoding: 'utf8' }, (_error, out) => {
      resolve(String(out ?? '').split('\n').map(Number).filter(pid => Number.isInteger(pid) && pid > 0 && pid !== process.pid));
    });
  });
}

const ENGINE = /\bserver\/(stdio|main|remote-holder)\.ts\b/;
const HOLDER_ENGINE = /\bserver\/remote-holder\.ts\b/;
const REMOTE = /\s--remote\s+(\S+)/;

/**
 * Whether `folder` is currently held by a live persistent remote holder that is not shutting down. One whose
 * socket is not there is starting, or is ending with its mark (`closing`) still on its way to a slow disk: asked again until
 * it is told.
 */
export async function isLiveHolder(folder: string): Promise<boolean> {
  for (const end = performance.now() + TERM_MS; ; await new Promise(resolve => setTimeout(resolve, 250))) {
    const written = readHolder(folder);
    if (!written || written.mode !== 'holder' || written.closing === true || written.pid === process.pid) return false;
    const now = await processInfo(written.pid);
    if (!now || !HOLDER_ENGINE.test(now.command)) return false;
    if (!written.socket || fs.existsSync(written.socket) || performance.now() >= end) return true;
  }
}

async function until(done: () => boolean, ms: number): Promise<boolean> {
  const end = performance.now() + ms;
  for (;;) {
    if (done()) return true;
    if (performance.now() >= end) return false;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}

interface Found { pid: number; command: string; orphaned: boolean; silent: number | null; closing: boolean; own: boolean; persistent: boolean }

/** The Poly engine that holds `folder`: the process its holder file names, else one with its lock file open, while it runs as Poly's engine; null where none is found. */
async function findHolder(folder: string, remote: string | null = null): Promise<Found | null> {
  const written = readHolder(folder);
  // The process the file names, while it is Poly's engine: an engine that takes the lock rewrites the file, so its pid is
  // the holder's. (Asking `lsof` as well was tried: on a loaded Mac it took over its 5 s, and the holder went unnamed.)
  if (written && written.pid !== process.pid) {
    const now = await processInfo(written.pid);
    if (now && ENGINE.test(now.command)) {
      const persistent = written.mode === 'holder' || HOLDER_ENGINE.test(now.command);
      let parentAlive = true;
      try { process.kill(written.parent, 0); } catch (error) { parentAlive = (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
      return {
        pid: written.pid, command: now.command, orphaned: !persistent && now.ppid !== written.parent && !parentAlive,
        silent: Date.now() - written.heard, closing: written.closing === true, own: written.remote === remote, persistent,
      };
    }
  }
  for (const pid of await lockOpeners(folder).catch(() => [] as number[])) {
    const now = await processInfo(pid);
    if (now && ENGINE.test(now.command)) {
      const persistent = HOLDER_ENGINE.test(now.command);
      return { pid, command: now.command, orphaned: !persistent && now.ppid === 1, silent: null, closing: false, own: false, persistent };
    }
  }
  return null;
}

/**
 * Force restart, for a holder that does not answer (`server/remote-bridge.ts --restart`): ends the persistent holder of
 * `folder` whatever it is doing, and every process that was under it. SIGTERM ends one that can still end in order
 * (`server/remote-holder.ts` `shutdown`), SIGKILL one that has not by `FORCE_MS`; its workers then end their agents
 * (`src/provider-worker.ts`), and what still runs `UNDER_MS` later is killed, so that no agent of the last holder writes in
 * a session the next one resumes. Any other process that holds the folder is left alone. With `to`, for Update now, which
 * ends one that answers too: only a holder of another version than `to` is ended, with `TERM_MS` to end in order.
 */
export async function endHolder(folder: string, to: string | null = null): Promise<void> {
  if (to !== null && readHolder(folder)?.version === to) return;
  const holder = await findHolder(folder);
  if (!holder?.persistent) return;
  console.error(`${to === null ? 'Force restart' : 'Update now'}: Poly ends its engine on ${folder} (process ${holder.pid}) and starts it again.`);
  const under = await childProcesses(holder.pid).catch(() => [] as number[]);
  const runs = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const signal = (pid: number, name: NodeJS.Signals) => { try { process.kill(pid, name); } catch { /* Gone already. */ } };
  signal(holder.pid, 'SIGTERM');
  if (!await until(() => !runs(holder.pid), to === null ? FORCE_MS : TERM_MS) && (await processInfo(holder.pid))?.command === holder.command) signal(holder.pid, 'SIGKILL');
  await until(() => !runs(holder.pid) && !under.some(runs), UNDER_MS);
  for (const pid of under) signal(pid, 'SIGKILL');
}

/**
 * For a new engine of another machine (`--remote`) that found `folder` held: whether the holder is an earlier engine
 * of this account's whose Mac is gone, and if so ends it, as computer use's helper of an ended engine is told to quit
 * before a new one starts (`src/services/cua-stream.ts`, `startHelper`): SIGTERM, which ends it as its input's end does
 * (`server/stdio.ts`, `shutdown`: its turns stopped, its agents ended, the lock let go), then SIGKILL if it has not let
 * go `TERM_MS` later (one that cannot end, as a frozen one); its workers then end their own groups
 * (`src/provider-worker.ts`). Its Mac is gone when it is ending (`closing`), or when the parent it started under (the
 * `ssh` session) has gone. Silence alone (no line from its Mac, which writes one every 5 s, `src/remote.ts`, `HEARTBEAT`)
 * says so only for an engine of the same connection (`remote`: this Mac's own, which starts a new one only once it let
 * go of the last), after `OWN_MS`. Another connection's (another computer's Poly, or another data folder's on this Mac)
 * is never ended while its `ssh` session lives: a request that holds its event loop stops its heartbeat too, so silence
 * cannot tell an engine a Mac is using from one it left, and one whose Mac left with the link still up ends by itself
 * 60 s after its last line (`server/stdio.ts`, `quiet`). A Poly run on that machine itself (no `--remote`: the app's
 * engine or the backup) and a process that is not Poly's engine are never ended. An engine from before `engine.json`
 * is found by its open lock file, and taken for one whose Mac is gone only when its parent is gone. Where another new
 * engine takes the folder first (two connects at once), this one says so and waits no longer. Returns whether the lock
 * is free now, and the words for the log, naming the holder plainly.
 */
export async function endStaleHolder(folder: string, remote: string): Promise<{ freed: boolean; words: string }> {
  const busy = `Another Poly is using ${folder}`;
  const found = await findHolder(folder, remote);
  if (!found) {
    const freed = free(folder);
    return { freed, words: freed ? `The engine that held ${folder} has let it go; this one takes its place.` : `${busy}, and Poly could not tell which process holds it.` };
  }
  if (!REMOTE.test(found.command)) return { freed: false, words: `${busy}: Poly is running on this machine itself (process ${found.pid}). Quit that Poly to connect from here.` };
  const stale = found.persistent ? found.closing : (found.closing || found.orphaned || (found.own && found.silent !== null && found.silent > OWN_MS));
  if (!stale) {
    const ago = found.silent === null ? '' : ` (its last line came ${Math.round(found.silent / 1000)} s ago)`;
    return { freed: false, words: `${busy}: Poly on another computer is connected to it${ago}. This one connects once that one lets go.` };
  }
  const why = found.closing ? 'it was ending' : found.orphaned ? 'its connection had ended' : `nothing had reached it from its Mac for ${Math.round((found.silent ?? 0) / 1000)} s`;
  console.error(`An earlier Poly engine holds ${folder} (process ${found.pid}), and ${why}: Poly ends it and takes its place.`);
  const signal = (name: NodeJS.Signals) => { try { process.kill(found.pid, name); } catch { /* Gone already. */ } };
  // Another new engine that took the folder once the earlier one let go (it names itself in the holder file as it takes the
  // lock): looked for before the lock is tried, so that trying it never stands in that one's way.
  const taker = (): number | null => {
    const now = readHolder(folder);
    if (!now || now.pid === found.pid || now.pid === process.pid) return null;
    try { process.kill(now.pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return null; }
    return now.pid;
  };
  const tookFirst = (pid: number) => ({ freed: false, words: `${busy}: the earlier engine (process ${found.pid}) ended, and another new engine (process ${pid}) took its place first.` });
  if (!found.closing) signal('SIGTERM');
  if (await until(() => taker() !== null || free(folder), TERM_MS)) {
    const other = taker();
    return other === null ? { freed: true, words: `The earlier engine (process ${found.pid}) ended; this one takes its place.` } : tookFirst(other);
  }
  // Still the same engine, not a process that took its pid since.
  const now = await processInfo(found.pid);
  if (now && now.command === found.command) signal('SIGKILL');
  if (await until(() => taker() !== null || free(folder), KILL_MS)) {
    const other = taker();
    return other === null ? { freed: true, words: `The earlier engine (process ${found.pid}) did not end in ${TERM_MS / 1000} s and was stopped; this one takes its place.` } : tookFirst(other);
  }
  const other = taker();
  if (other !== null) return tookFirst(other);
  return { freed: false, words: `${busy}: an earlier engine there (process ${found.pid}) lost its Mac and would not end.` };
}
