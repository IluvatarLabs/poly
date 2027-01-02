// The files Poly keeps: each chat's log, one JSON record per line, appended whole; and the small JSON files of the data
// folder, replaced atomically. A chat's activity never waits for the disk: what it writes is taken in memory at once and
// written behind it, in order (`onDisk`, `appendRecord`, `saveJson`).
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { constants as zlibConstants, gunzip, gunzipSync } from 'node:zlib';
import type { LogRecord } from './contract.ts';

const gunzipAsync = promisify(gunzip);
const { O_RDONLY, O_WRONLY, O_CREAT, O_NOATIME } = fs.constants;
/** How much of a log one read takes when it is read from an end (`scanLog`). */
const CHUNK = 64 * 1024;
/** Chunk size for async full-log scans (`scanLogAsync`) and event-loop yield budget. */
const ASYNC_CHUNK = 256 * 1024;
const YIELD_MS = 4;
const yieldLoop = () => new Promise<void>(resolve => { setImmediate(resolve); });
const gzipped = (bytes: Buffer) => bytes[0] === 0x1f && bytes[1] === 0x8b;
export function decodeLog(bytes: Buffer): Buffer {
  if (!gzipped(bytes)) return bytes;
  const plain = gunzipSync(bytes);
  if (!plain.length || plain.at(-1) === 10) return plain;
  // Never join the next append to a complete, unterminated record. A malformed gzip tail must fail
  // before `tailOf` can replace the original file.
  JSON.parse(plain.toString('utf8', plain.lastIndexOf(10) + 1));
  return Buffer.concat([plain, Buffer.from('\n')]);
}

export async function decodeLogAsync(bytes: Buffer): Promise<Buffer> {
  if (!gzipped(bytes)) return bytes;
  const plain = await gunzipAsync(bytes);
  if (!plain.length || plain.at(-1) === 10) return plain;
  JSON.parse(plain.toString('utf8', plain.lastIndexOf(10) + 1));
  return Buffer.concat([plain, Buffer.from('\n')]);
}

/** Positional reads keep the handle at the start for readFile, including when the header takes two reads. */
export async function compressedLog(handle: fs.promises.FileHandle, size: number): Promise<boolean> {
  if (size < 2) return false;
  const head = Buffer.alloc(2);
  for (let at = 0; at < head.length;) {
    const { bytesRead } = await handle.read(head, at, head.length - at, at);
    if (!bytesRead) throw new Error('The chat log ended during a read.');
    at += bytesRead;
  }
  return gzipped(head);
}

// ---- The disk, not waited for --------------------------------------------------------------------------------------
// The engine is one thread for every chat of its machine. A call that changes a file and is waited for (`writeSync`,
// `renameSync`, `mkdirSync`, an `openSync` that creates…) holds them all for as long as the disk takes: on a saturated one
// seconds to minutes, since on ext4 any change first waits for the journal, not its fsync alone. So what chats do to the
// disk goes to libuv's threads, one write of records and one other change at a time: two of its four at most, however long
// the disk takes, a copy of the person's own files one more (`outside`), and one stays free for reads and name lookups.

/** Acts one at a time, in the order asked for, but one no one waits for (`idle`, asked as its turn comes) lets the others go first. */
export function oneAtATime(): <T>(act: () => Promise<T>, idle?: () => boolean) => Promise<T> {
  const queue: { run: () => Promise<void>; idle?: () => boolean }[] = [];
  let busy = false;
  const next = async () => {
    while (queue.length) await queue.splice(Math.max(queue.findIndex(one => !one.idle?.()), 0), 1)[0].run();
    busy = false;
  };
  return <T>(act: () => Promise<T>, idle?: () => boolean) => new Promise<T>((done, fail) => {
    queue.push({ run: async () => { try { done(await act()); } catch (error) { fail(error); } }, idle });
    if (!busy) queueMicrotask(next);
    busy = true;
  });
}
const always = () => true;
/** Writes of records, apart: they wait for one another alone. */
const onLog = oneAtATime();
/** Makes any other change to Poly's own files, or an fsync. Never called within another's `act`, which it would wait for. */
export const onDisk = oneAtATime();
/** What is copied or made in the person's own folders, apart: one on a disk gone quiet, as a network's, holds up no chat. */
export const outside = oneAtATime();
/** Removes a file, or a folder a file at a time, other changes between them: `fs.promises.rm` asks for all of a folder at once, on every thread. */
export async function removeTree(target: string, on = onDisk): Promise<void> {
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory()) { await on(() => fs.promises.unlink(target), always); return; }
  for (const name of await fs.promises.readdir(target)) await removeTree(path.join(target, name), on);
  await on(() => fs.promises.rmdir(target), always);
}
const pause = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms).unref(); });

/** How long until a write the disk refused is tried again. */
const RETRY = 1000;
type Unsaved = (file: string, error: Error) => void;
let unsaved: Unsaved = () => {};
/** Hears of each file kept here that the disk refuses, once until it takes it: what was to be written stays in memory meanwhile. */
export function onUnsaved(listener: Unsaved): void { unsaved = listener; }
function refused(file: string, error: Error): void {
  console.error(`Poly could not write ${file}, and tries again: ${error.message}`);
  try { unsaved(file, error); } catch (failure) { console.error('Poly could not act on that:', failure); }
}

/** Reading a file just written updates its access time (Linux's `relatime`), a change that waits as any other: not asked for. */
function openRead(file: string): number {
  try { return fs.openSync(file, O_RDONLY | (O_NOATIME ?? 0)); } catch (error) {
    // Another account's file.
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    return fs.openSync(file, 'r');
  }
}
export function readBytes(file: string): Buffer {
  const fd = openRead(file);
  try { return fs.readFileSync(fd); } finally { fs.closeSync(fd); }
}

// ---- A log's tail --------------------------------------------------------------------------------------------------
// A record appended is a line in memory, which every reader here sees at once, and is with the OS as soon as the disk takes
// it: on an idle disk within a millisecond or so, then synced within `SYNC_DELAY`. Until then a kill or a crash of the
// process (not its exit, which writes what waits) loses it, as a power loss does until the fsync.

/** How long a written record may wait for its fsync. */
const SYNC_DELAY = 100;
/** How much one write takes at most. */
const PIECE = 4 * 1024 * 1024;
/** What may wait in memory for a disk that takes nothing for `STUCK` ms: past it, no more is appended (`unwritable`). */
const HELD = 128 * 1024 * 1024;
const STUCK = 10_000;

interface Tail {
  readonly file: string;
  readonly id: number;
  /** The bytes of the file the OS has whole, and the lines after them, in order: `waiting` bytes. */
  taken: number;
  lines: Buffer[];
  waiting: number;
  /** A legacy compressed log on its way to plain: `lines` is all of it, to take the file's place by way of this temporary. */
  whole: string | null;
  /** Where the file still is, on its way here (`moveLog`). */
  from: string | null;
  /** Device and inode when this tail began (0/0 for a file not yet created), to recognize our own replacement in `scanLogFrom`. */
  fromDev: number;
  fromIno: number;
  handle: fs.promises.FileHandle | null;
  writing: boolean;
  unsynced: boolean;
  syncing: Promise<void> | null;
  failed: Error | null;
  /** Who waits for the file to hold the bytes up to `size`. */
  waiters: { size: number; done: (error: Error | null) => void }[];
}
const tails = new Map<string, Tail>();
/** Inode transitions made by Poly's own `write(tail)` (legacy gzip expansion or initial file creation) so `scanLogFrom` keeps warm indexes valid. */
const replaced = new Map<string, { fromDev: number; fromIno: number; toDev: number; toIno: number }>();
let made = 0;
/** What waits of all logs, and when the OS last took any of it, or it began to wait. */
let held = 0;
let moved = 0;

/** Maximum total bytes retained by the decoded legacy-gzip cache, and its per-entry idle TTL. */
const DECODED_CACHE_BYTES = 64 * 1024 * 1024;
const DECODED_CACHE_TTL_MS = 30_000;
const decodedCache = new Map<string, { version: string; bytes: Buffer; timer: NodeJS.Timeout }>();
let decodedCacheBytes = 0;
const decoding = new Map<string, Promise<Buffer>>();

const statVersion = (stat: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number }): string =>
  `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;

function evictDecoded(key: string): void {
  const entry = decodedCache.get(key);
  if (!entry) return;
  clearTimeout(entry.timer);
  decodedCache.delete(key);
  decodedCacheBytes -= entry.bytes.length;
}

function cacheDecoded(key: string, version: string, bytes: Buffer): void {
  if (tails.has(key)) return;
  if (bytes.length > DECODED_CACHE_BYTES) {
    evictDecoded(key);
    return;
  }
  evictDecoded(key);
  while (decodedCacheBytes + bytes.length > DECODED_CACHE_BYTES && decodedCache.size > 0) {
    evictDecoded(decodedCache.keys().next().value!);
  }
  const timer = setTimeout(() => evictDecoded(key), DECODED_CACHE_TTL_MS).unref();
  decodedCache.set(key, { version, bytes, timer });
  decodedCacheBytes += bytes.length;
}

function getCachedDecoded(key: string, version: string): Buffer | null {
  const entry = decodedCache.get(key);
  if (!entry) return null;
  if (entry.version !== version) {
    evictDecoded(key);
    return null;
  }
  clearTimeout(entry.timer);
  decodedCache.delete(key);
  entry.timer = setTimeout(() => evictDecoded(key), DECODED_CACHE_TTL_MS).unref();
  decodedCache.set(key, entry);
  return entry.bytes;
}

async function decodeCachedAsync(key: string, version: string, handle: fs.promises.FileHandle): Promise<Buffer> {
  const cached = getCachedDecoded(key, version);
  if (cached) return cached;
  const decodeKey = `${key}\0${version}`;
  const inflight = decoding.get(decodeKey);
  if (inflight) return inflight;
  const pending = handle.readFile()
    .then(raw => decodeLogAsync(raw))
    .then(plain => {
      if (!tails.has(key)) cacheDecoded(key, version, plain);
      return plain;
    })
    .finally(() => {
      if (decoding.get(decodeKey) === pending) decoding.delete(decodeKey);
    });
  decoding.set(decodeKey, pending);
  return pending;
}

function tailOf(file: string, from = file): Tail {
  const key = path.resolve(file);
  const kept = tails.get(key);
  if (kept) return kept;
  const stat = fs.statSync(from, { throwIfNoEntry: false });
  const size = stat?.size ?? 0;
  // A legacy compressed log is made plain before its first append; new logs are always stored uncompressed.
  const plain = size >= 2 ? look(from, view => (view.compressed ? view.read(0, view.size) : null)) : null;
  evictDecoded(key);
  if (from !== file) evictDecoded(path.resolve(from));
  const tail: Tail = {
    file, id: ++made, taken: plain ? 0 : size, lines: [], waiting: 0, whole: plain ? temporaryOf(file) : null, from: from === file ? null : from,
    fromDev: stat?.dev ?? 0, fromIno: stat?.ino ?? 0,
    handle: null, writing: false, unsynced: false, syncing: null, failed: null, waiters: [],
  };
  tails.set(key, tail);
  if (plain) add(tail, plain);
  return tail;
}

/** Moves a log to `file`, where it is read and written on at once: a deleted chat's, brought back. */
export function moveLog(from: string, file: string): void {
  // The tail of its writes before it was deleted, still to be synced, is of the file as it was.
  const key = path.resolve(file);
  tails.delete(key);
  replaced.delete(key);
  evictDecoded(key);
  evictDecoded(path.resolve(from));
  const tail = tailOf(file, from);
  if (!tail.writing) void write(tail);
  tail.syncing ??= sync(tail);
}

function add(tail: Tail, bytes: Buffer): void {
  if (!held) moved = performance.now();
  tail.lines.push(bytes);
  tail.waiting += bytes.length;
  held += bytes.length;
  if (!tail.writing) void write(tail);
  tail.syncing ??= sync(tail);
}

/** The lines that wait, joined into pieces: one write takes many, and a reader finds its place in few. */
function pieces(tail: Tail): Buffer[] {
  const joined: Buffer[] = [];
  let part: Buffer[] = [];
  let size = 0;
  const join = () => { if (part.length) joined.push(part.length > 1 ? Buffer.concat(part, size) : part[0]); part = []; size = 0; };
  for (const line of tail.lines) {
    if (size + line.length > PIECE) join();
    part.push(line);
    size += line.length;
  }
  join();
  tail.lines = joined;
  return joined;
}

function took(tail: Tail, written: number): void {
  // None are left where the log was let go meanwhile (`closeLog`).
  const bytes = Math.min(written, tail.waiting);
  tail.taken += bytes;
  tail.waiting -= bytes;
  held -= bytes;
  moved = performance.now();
  tail.failed = null;
  for (let left = bytes; left > 0;) {
    const first = tail.lines[0];
    if (first.length > left) tail.lines[0] = first.subarray(left);
    else tail.lines.shift();
    left -= first.length;
  }
  tellWaiters(tail);
}

function tellWaiters(tail: Tail): void {
  const done = tail.waiters.filter(waiter => tail.failed || (!tail.from && waiter.size <= tail.taken));
  tail.waiters = tail.waiters.filter(waiter => !done.includes(waiter));
  for (const waiter of done) waiter.done(tail.failed);
}

/** The log's one writer, while lines wait. Written at their place, so that a write that failed part-way is written over. */
async function write(tail: Tail): Promise<void> {
  tail.writing = true;
  while (tail.waiting || tail.from) {
    try {
      if (tail.from) {
        const from = tail.from;
        await onLog(async () => { if (tail.from === from) await fs.promises.rename(from, tail.file); });
        if (tail.from === from) {
          const stat = await fs.promises.stat(tail.file).catch(() => null);
          if (stat && (stat.dev !== tail.fromDev || stat.ino !== tail.fromIno)) {
            replaced.set(path.resolve(tail.file), { fromDev: tail.fromDev, fromIno: tail.fromIno, toDev: stat.dev, toIno: stat.ino });
            tail.fromDev = stat.dev;
            tail.fromIno = stat.ino;
          }
          tail.from = tail.failed = null;
          tellWaiters(tail);
        }
      } else if (tail.whole) {
        const whole = tail.whole;
        const all = [...pieces(tail)];
        if (all.length) {
          await replaceFile(tail.file, all, whole, undefined, () => tail.whole !== whole);
          if (tail.whole === whole) {
            const stat = await fs.promises.stat(tail.file).catch(() => null);
            if (stat && (stat.dev !== tail.fromDev || stat.ino !== tail.fromIno)) {
              replaced.set(path.resolve(tail.file), { fromDev: tail.fromDev, fromIno: tail.fromIno, toDev: stat.dev, toIno: stat.ino });
              tail.fromDev = stat.dev;
              tail.fromIno = stat.ino;
            }
            tail.whole = null;
            took(tail, all.reduce((sum, piece) => sum + piece.length, 0));
          }
        } else {
          tail.whole = null;
        }
      } else {
        await onLog(async () => {
          const [piece] = pieces(tail);
          // Let go while it waited its turn (`closeLog`).
          if (!piece) return;
          if (!tail.handle) {
            tail.handle = await fs.promises.open(tail.file, tail.taken ? O_WRONLY : O_WRONLY | O_CREAT, 0o600);
            if (tail.fromDev === 0 && tail.fromIno === 0) {
              const stat = await tail.handle.stat().catch(() => null);
              if (stat) {
                replaced.set(path.resolve(tail.file), { fromDev: 0, fromIno: 0, toDev: stat.dev, toIno: stat.ino });
                tail.fromDev = stat.dev;
                tail.fromIno = stat.ino;
              }
            }
          }
          for (let at = 0; at < piece.length;) {
            const { bytesWritten } = await tail.handle.write(piece, at, piece.length - at, tail.taken + at);
            if (!bytesWritten) throw new Error('The chat log write made no progress.');
            at += bytesWritten;
          }
          tail.unsynced = true;
          took(tail, piece.length);
        }, () => !tail.waiters.length);
      }
    } catch (error) {
      const first = !tail.failed;
      tail.failed = error as Error;
      if (first) refused(tail.file, tail.failed);
      tellWaiters(tail);
      const { handle } = tail;
      tail.handle = null;
      await handle?.close().catch(() => {});
      await pause(RETRY);
    }
  }
  tail.writing = false;
}

/** One fsync for what was written in `SYNC_DELAY`, again while more is; then the file is let go, so that hundreds of chats hold no hundreds of fds. */
async function sync(tail: Tail): Promise<void> {
  do {
    await pause(tail.failed ? RETRY : SYNC_DELAY);
    const { handle } = tail;
    if (!tail.unsynced || !handle) continue;
    tail.unsynced = false;
    try { await onDisk(() => handle.sync(), always); } catch (error) {
      tail.unsynced = true;
      // Closed meanwhile, after a write that failed (`write`): synced once it is open again.
      if (tail.handle !== handle) continue;
      console.error(`Poly could not sync the chat log ${tail.file}, and tries again: ${(error as Error).message}`);
      await pause(RETRY);
    }
  } while (tail.waiting || tail.writing || tail.unsynced);
  if (tails.get(path.resolve(tail.file)) === tail) tails.delete(path.resolve(tail.file));
  await tail.handle?.close().catch((error: Error) => console.error(`Poly could not close the chat log ${tail.file}: ${error.message}`));
}

/**
 * When the OS has every record appended to a log so far, so that whoever is given the file finds them there and a crash
 * of Poly loses none: null then, or the error where the disk refused them (they stay in memory, tried again).
 */
export function written(file: string): Promise<Error | null> {
  const tail = tails.get(path.resolve(file));
  if (!tail?.waiting && !tail?.from) return Promise.resolve(null);
  if (tail.failed) return Promise.resolve(tail.failed);
  return new Promise(done => { tail.waiters.push({ size: tail.taken + tail.waiting, done }); });
}

/** Why no more is to be appended to a log: the disk refused its last records, or has taken nothing for long while much waits. */
export function unwritable(file: string): Error | null {
  const tail = tails.get(path.resolve(file));
  if (tail?.failed) return tail.failed;
  return held > HELD && performance.now() - moved > STUCK
    ? new Error('The disk has stopped taking what Poly writes, and too much waits for it to keep more.') : null;
}

/** Before a log is moved or deleted: written, or what the disk refuses of it let go. */
export async function closeLog(file: string): Promise<void> {
  const error = await written(file);
  const key = path.resolve(file);
  replaced.delete(key);
  evictDecoded(key);
  const tail = tails.get(key);
  if (!error || !tail) return;
  console.error(`Poly lets go of ${tail.waiting} bytes of the chat log ${file} the disk did not take: ${error.message}`);
  held -= tail.waiting;
  Object.assign(tail, { lines: [], waiting: 0, unsynced: false, failed: null, from: null, whole: null });
  // A try of them under way ends before the file is moved.
  await onLog(async () => {});
}

/** Everything kept here with the OS, as Poly ends; the exit syncs it, and tries once more what the disk refused. */
export async function flushAll(): Promise<void> {
  await Promise.all([...[...tails.values()].map(tail => written(tail.file)), ...[...saving.keys()].map(saved)]);
  // What else was asked for before now: a deleted chat's log moved to the Trash.
  await onDisk(async () => {}, always);
}

// What still waits when the process exits, a crash of its own code included, is written and synced then, waited for: the
// same bytes at the same place as a write still under way, or a whole file whose older write can no longer land.
process.on('exit', () => {
  for (const tail of tails.values()) {
    if (!tail.waiting && !tail.unsynced && !tail.from) continue;
    try {
      if (tail.from) try { fs.renameSync(tail.from, tail.file); } catch (error) {
        // The move under way was made meanwhile.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (tail.whole) {
        fs.rmSync(tail.whole, { force: true });
        writeFileAtomic(tail.file, Buffer.concat(tail.lines), { mode: 0o600 });
        continue;
      }
      const fd = fs.openSync(tail.file, tail.taken ? O_WRONLY : O_WRONLY | O_CREAT, 0o600);
      try {
        let place = tail.taken;
        for (const piece of pieces(tail)) for (let at = 0; at < piece.length;) {
          const count = fs.writeSync(fd, piece, at, piece.length - at, place);
          at += count;
          place += count;
        }
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
    } catch (error) {
      console.error(`Poly could not write the last ${tail.waiting} bytes of the chat log ${tail.file}: ${(error as Error).message}`);
    }
  }
  for (const [file, { text, temporary }] of saving) {
    if (text === null) continue;
    try {
      fs.rmSync(temporary, { force: true });
      writeFileAtomic(file, text, { mode: 0o600 });
    } catch (error) { console.error(`Poly could not write ${file}: ${(error as Error).message}`); }
  }
});

/** Appends one record, as `appendLines`. */
export function appendRecord(file: string, record: LogRecord): number {
  expandMentioned(file, record);
  return appendLines(file, [`${JSON.stringify(record)}\n`]);
}

/** Appends records, each a line already made (`JSON.stringify` and `\n`), without waiting for the disk (`Tail`). Returns the log's size after them. */
export function appendLines(file: string, lines: readonly string[]): number {
  const tail = tailOf(file);
  for (let at = 0; at < lines.length;) {
    let piece = '';
    while (at < lines.length && (piece.length < PIECE || !piece)) piece += lines[at++];
    add(tail, Buffer.from(piece));
  }
  return tail.taken + tail.waiting;
}

/**
 * Makes a legacy compressed log plain, before its path is given to an external reader (`@` chat mention, Copy chat log
 * path): done once `written`. Until then, and for one never asked for, readers here decode it (`look`).
 */
export function expandLog(file: string): void {
  if (!tails.has(path.resolve(file)) && fs.existsSync(file) && look(file, view => view.compressed)) tailOf(file);
}

/** The logs a text names beside `file` (an `@` mention of a chat puts its log's path in the message), which its agent reads itself. */
export function logsNamed(file: string, text: string): string[] {
  const folder = path.dirname(file) + path.sep;
  return text.split(folder).slice(1).flatMap(rest => {
    const name = /^[\w-]+\.jsonl/.exec(rest)?.[0];
    return name ? [folder + name] : [];
  });
}
/** Those a user's message names made plain as it is kept, before any turn starts on it. */
export function expandMentioned(file: string, record: LogRecord): void {
  if (record.type === 'message' && record.role === 'user') for (const log of logsNamed(file, record.text)) expandLog(log);
}

// ---- Reading a log ---------------------------------------------------------------------------------------------------

/** A short read must never become a torn record, especially during last-line repair. */
function readAt(fd: number, position: number, length: number): Buffer {
  const bytes = Buffer.allocUnsafe(length);
  for (let done = 0; done < length;) {
    const count = fs.readSync(fd, bytes, done, length - done, position + done);
    if (!count) throw new Error('The chat log ended during a read.');
    done += count;
  }
  return bytes;
}

/** A log's plain bytes as they stand: the file's, then those that wait to be written to it. */
interface View {
  size: number;
  dev: number;
  ino: number;
  /** Compressed on the disk, and no plain copy on its way: `size` and `read` are of its decoded bytes, read whole at the first use. */
  compressed: boolean;
  head: (length: number) => Buffer;
  read: (position: number, length: number) => Buffer;
}

/** Opens a log for one reading, a handle for all of it. One whose first record is not written yet has no file. */
function look<T>(file: string, visit: (view: View) => T): T {
  const key = path.resolve(file);
  const tail = tails.get(key);
  let fd: number | null = null;
  if (tail?.from) try { fd = openRead(tail.from); } catch { /* Here by now. */ }
  try { fd ??= openRead(file); } catch (error) {
    if (!tail || tail.taken || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  try {
    const stat = fd === null ? null : fs.fstatSync(fd);
    const { dev, ino, size } = stat ?? { dev: 0, ino: 0, size: 0 };
    const head = (length: number) => readAt(fd!, 0, Math.min(length, size));
    if (!tail) {
      const compressed = size >= 2 && gzipped(readAt(fd!, 0, 2));
      const version = stat ? statVersion(stat) : '';
      let plain: Buffer | null = null;
      const decoded = () => {
        if (plain) return plain;
        plain = getCachedDecoded(key, version);
        if (plain) return plain;
        plain = decodeLog(head(size));
        cacheDecoded(key, version, plain);
        return plain;
      };
      return visit({
        dev, ino, compressed, head,
        get size() { return compressed ? decoded().length : size; },
        read: (position, length) => (compressed ? decoded().subarray(position, position + length) : readAt(fd!, position, length)),
      });
    }
    const lines = pieces(tail);
    return visit({
      dev, ino, compressed: false, head, size: tail.taken + tail.waiting,
      read(position, length) {
        const end = position + length;
        const parts = position < tail.taken ? [readAt(fd!, position, Math.min(length, tail.taken - position))] : [];
        let at = tail.taken;
        for (const line of lines) {
          if (at >= end) break;
          if (at + line.length > position) parts.push(line.subarray(Math.max(position - at, 0), end - at));
          at += line.length;
        }
        if (at < end) throw new Error('The chat log ended during a read.');
        return parts.length === 1 ? parts[0] : Buffer.concat(parts);
      },
    });
  } finally { if (fd !== null) fs.closeSync(fd); }
}

/** Which file a log is, and a name for its bytes as they stand: changed once they are. */
export function logStamp(file: string): { version: string; dev: number; ino: number } {
  const tail = tails.get(path.resolve(file));
  if (tail) {
    const { dev, ino } = [file, tail.from ?? file].map(at => fs.statSync(at, { throwIfNoEntry: false })).find(stat => stat) ?? { dev: 0, ino: 0 };
    return { dev, ino, version: `${tail.id}:${tail.taken + tail.waiting}` };
  }
  const { dev, ino, size, mtimeMs, ctimeMs } = fs.statSync(file);
  return { dev, ino, version: `${dev}:${ino}:${size}:${mtimeMs}:${ctimeMs}` };
}

/**
 * A crash can tear only the last append, so only a last line with no newline is repaired: it gets its newline when it
 * is a complete record and is removed when it is not. A log being appended to is not torn: its next bytes are on their way.
 */
function repair(file: string): void {
  if (tails.has(path.resolve(file))) return;
  const torn = look(file, view => {
    if (view.compressed) return null;
    const { size, read } = view;
    if (!size || read(size - 1, 1)[0] === 0x0a) return null;
    // The torn line starts after the last newline before it.
    let start = 0;
    for (let position = size; position > 0 && !start;) {
      const length = Math.min(CHUNK, position);
      position -= length;
      const newline = read(position, length).lastIndexOf(0x0a);
      if (newline >= 0) start = position + newline + 1;
    }
    let whole = true;
    try { JSON.parse(read(start, size - start).toString('utf8')); } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      whole = false;
    }
    return { start, size, whole };
  });
  if (!torn) return;
  const fd = fs.openSync(file, 'r+');
  try {
    if (torn.whole) fs.writeSync(fd, '\n', torn.size);
    else fs.ftruncateSync(fd, torn.start);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

async function openReadAsync(file: string): Promise<fs.promises.FileHandle> {
  try { return await fs.promises.open(file, O_RDONLY | (O_NOATIME ?? 0)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    return fs.promises.open(file, 'r');
  }
}

async function readHandleExact(handle: fs.promises.FileHandle, position: number, length: number, file: string): Promise<Buffer> {
  const bytes = Buffer.allocUnsafe(length);
  for (let done = 0; done < length;) {
    const { bytesRead } = await handle.read(bytes, done, length - done, position + done);
    if (!bytesRead) throw new Error(`The chat log ${file} ended during a read.`);
    done += bytesRead;
  }
  return bytes;
}

/** Async torn-tail check and repair, matching `repair` without blocking the event loop. */
async function repairAsync(file: string): Promise<void> {
  const key = path.resolve(file);
  if (tails.has(key)) return;
  let torn: { start: number; size: number; whole: boolean } | null = null;
  const handle = await openReadAsync(file);
  try {
    const { size } = await handle.stat();
    if (!size || await compressedLog(handle, size)) return;
    if ((await readHandleExact(handle, size - 1, 1, file))[0] === 0x0a) return;
    let start = 0;
    for (let position = size; position > 0 && !start;) {
      const length = Math.min(CHUNK, position);
      position -= length;
      const newline = (await readHandleExact(handle, position, length, file)).lastIndexOf(0x0a);
      if (newline >= 0) start = position + newline + 1;
    }
    let whole = true;
    try { JSON.parse((await readHandleExact(handle, start, size - start, file)).toString('utf8')); } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      whole = false;
    }
    torn = { start, size, whole };
  } finally {
    await handle.close();
  }
  if (!torn || tails.has(key)) return;
  await onDisk(async () => {
    if (tails.has(key)) return;
    const rw = await fs.promises.open(file, 'r+');
    try {
      const { size } = await rw.stat();
      if (size !== torn.size) return;
      if (torn.whole) await rw.write('\n', torn.size);
      else await rw.truncate(torn.start);
      await rw.sync();
    } finally {
      await rw.close();
    }
  });
}

/** Validate in order and keep each record as it arrives, asynchronously yielding to the event loop. */
export async function readLogAsync(file: string, keep?: (record: LogRecord) => LogRecord): Promise<LogRecord[]> {
  const records: LogRecord[] = [];
  await scanLogAsync(file, line => {
    const record = numberedLine(file, line, records.length + 1);
    records.push(keep ? keep(record) : record);
    return true;
  });
  return records;
}

export function numberedLine(file: string, line: Buffer, seq: number): LogRecord {
  const record = parseLine(file, line, seq);
  if (record?.seq !== seq) throw new Error(`The chat log ${file} is out of order at line ${seq}.`);
  return record;
}

/** One handle per page. The index addresses decoded JSONL bytes even before a legacy log's first append. */
export function readLogAt<T>(file: string, visit: (read: (start: number, length: number) => Buffer) => T): T {
  return look(file, view => visit(view.read));
}

/**
 * Async slice reader: serves in-memory tails without blocking, serves legacy gzipped logs from the versioned
 * decoded cache (or decodes off-thread via `decodeLogAsync`, coalesced), and reads plain slices directly via `FileHandle`.
 */
export async function readLogAtAsync<T>(
  file: string,
  visit: (read: (start: number, length: number) => Promise<Buffer>) => Promise<T> | T,
): Promise<T> {
  const key = path.resolve(file);
  const tail = tails.get(key);
  if (tail) {
    const whole = tail.whole !== null;
    const taken = whole ? 0 : tail.taken;
    const lines = [...pieces(tail)];
    let handle: fs.promises.FileHandle | null = null;
    if (taken > 0) {
      if (tail.from) try { handle = await openReadAsync(tail.from); } catch { /* Moved into place meanwhile. */ }
      handle ??= await openReadAsync(file);
    }
    try {
      return await visit(async (position, length) => {
        const end = position + length;
        const parts = position < taken ? [await readHandleExact(handle!, position, Math.min(length, taken - position), file)] : [];
        let at = taken;
        for (const line of lines) {
          if (at >= end) break;
          if (at + line.length > position) parts.push(line.subarray(Math.max(position - at, 0), end - at));
          at += line.length;
        }
        if (at < end) throw new Error(`The chat log ${file} ended during a read.`);
        return parts.length === 1 ? parts[0] : Buffer.concat(parts);
      });
    } finally {
      await handle?.close();
    }
  }
  let handle: fs.promises.FileHandle | null = await openReadAsync(file);
  try {
    const stat = await handle.stat();
    const version = statVersion(stat);
    const cached = getCachedDecoded(key, version);
    if (cached) {
      await handle.close();
      handle = null;
      return await visit(async (start, length) => {
        if (start < 0 || length < 0 || start + length > cached.length) {
          throw new Error(`The chat log ${file} ended during a read.`);
        }
        return cached.subarray(start, start + length);
      });
    }
    if (await compressedLog(handle, stat.size)) {
      const plain = await decodeCachedAsync(key, version, handle);
      await handle.close();
      handle = null;
      return await visit(async (start, length) => {
        if (start < 0 || length < 0 || start + length > plain.length) {
          throw new Error(`The chat log ${file} ended during a read.`);
        }
        return plain.subarray(start, start + length);
      });
    }
    const open = handle;
    return await visit((start, length) => readHandleExact(open, start, length, file));
  } finally {
    await handle?.close();
  }
}

/** A line's record type, read from its first bytes: every record is written with `type` first (`appendRecord`). */
export function typeOf(line: Buffer): string | null {
  return /^\{"type":"([a-z-]+)"/.exec(line.subarray(0, 32).toString('latin1'))?.[1] ?? null;
}

/** One line of a log as its record. */
export function parseLine(file: string, line: Buffer, seq?: number): LogRecord {
  try {
    return JSON.parse(line.toString('utf8')) as LogRecord;
  } catch (error) {
    throw new Error(`The chat log ${file} cannot be read${seq ? ` at line ${seq}` : ''}: ${(error as Error).message}`);
  }
}

type LineVisitor = (line: Buffer, end: number) => boolean;
type AsyncLineVisitor = (line: Buffer, end: number) => boolean | Promise<boolean>;

/** Split on LF bytes before decoding UTF-8. Join a line spanning chunks just once, when its end is known. */
function forwardLines(visit: LineVisitor) {
  const parts: Buffer[] = [];
  return (bytes: Buffer, offset: number, last: boolean): boolean => {
    for (let start = 0; start < bytes.length;) {
      const newline = bytes.indexOf(10, start);
      const tail = bytes.subarray(start, newline < 0 ? bytes.length : newline);
      if (newline < 0 && !last) { parts.push(tail); break; }
      const line = parts.length ? Buffer.concat([...parts, tail]) : tail;
      parts.length = 0;
      start = newline < 0 ? bytes.length : newline + 1;
      if (line.length && !visit(line, offset + start)) return false;
    }
    return true;
  };
}

/** Async line splitter that yields to the event loop every `YIELD_MS` so large logs never starve other work. */
function forwardLinesAsync(visit: AsyncLineVisitor) {
  const parts: Buffer[] = [];
  let sliceStart = performance.now();
  return async (bytes: Buffer, offset: number, last: boolean): Promise<boolean> => {
    for (let start = 0; start < bytes.length;) {
      const newline = bytes.indexOf(10, start);
      const tail = bytes.subarray(start, newline < 0 ? bytes.length : newline);
      if (newline < 0 && !last) { parts.push(tail); break; }
      const line = parts.length ? Buffer.concat([...parts, tail]) : tail;
      parts.length = 0;
      start = newline < 0 ? bytes.length : newline + 1;
      if (line.length) {
        const keep = visit(line, offset + start);
        if (keep instanceof Promise) {
          if (!await keep) return false;
          sliceStart = performance.now();
          continue;
        }
        if (!keep) return false;
      }
      if (performance.now() - sliceStart >= YIELD_MS) {
        await yieldLoop();
        sliceStart = performance.now();
      }
    }
    return true;
  };
}

async function feedBuffersAsync(
  buffers: readonly Buffer[],
  startOffset: number,
  feed: (bytes: Buffer, offset: number, last: boolean) => Promise<boolean>,
): Promise<boolean> {
  let offset = startOffset;
  for (let i = 0; i < buffers.length; i++) {
    const buf = buffers[i];
    const isLast = i === buffers.length - 1;
    for (let pos = 0; pos < buf.length; pos += ASYNC_CHUNK) {
      const end = Math.min(buf.length, pos + ASYNC_CHUNK);
      if (!await feed(buf.subarray(pos, end), offset, isLast && end === buf.length)) return false;
      offset += end - pos;
    }
  }
  return true;
}

/**
 * Full forward scan without blocking the event loop: reads in chunks via `fs.promises`, snapshots any in-memory tail
 * bytes zero-copy, repairs torn tails asynchronously, decodes legacy gzip off-thread, and yields every `YIELD_MS`.
 */
export async function scanLogAsync(file: string, visit: AsyncLineVisitor): Promise<{ bytes: number; dev: number; ino: number }> {
  const key = path.resolve(file);
  for (;;) {
    const tail = tails.get(key);
    if (tail) {
      const whole = tail.whole !== null;
      const taken = whole ? 0 : tail.taken;
      const buffers = [...pieces(tail)];
      const waiting = buffers.reduce((sum, piece) => sum + piece.length, 0);
      const total = taken + waiting;
      const from = tail.from;
      const feed = forwardLinesAsync(visit);
      let dev = 0;
      let ino = 0;
      let keepGoing = true;
      if (taken > 0) {
        let handle: fs.promises.FileHandle | null = null;
        if (from) try { handle = await openReadAsync(from); } catch { /* Moved into place meanwhile. */ }
        handle ??= await openReadAsync(file);
        try {
          const stat = await handle.stat();
          dev = stat.dev;
          ino = stat.ino;
          for (let offset = 0; offset < taken;) {
            const chunk = Buffer.allocUnsafe(Math.min(ASYNC_CHUNK, taken - offset));
            const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
            if (!bytesRead) throw new Error(`The chat log ${file} ended during a read.`);
            const last = waiting === 0 && offset + bytesRead === taken;
            if (!await feed(chunk.subarray(0, bytesRead), offset, last)) { keepGoing = false; break; }
            offset += bytesRead;
          }
        } finally {
          await handle.close();
        }
      } else {
        const stat = (from ? await fs.promises.stat(from).catch(() => null) : null) ?? await fs.promises.stat(file).catch(() => null);
        if (stat) { dev = stat.dev; ino = stat.ino; }
      }
      if (keepGoing && waiting > 0) await feedBuffersAsync(buffers, taken, feed);
      return { bytes: total, dev, ino };
    }
    await repairAsync(file);
    if (tails.has(key)) continue;
    const handle = await openReadAsync(file);
    try {
      const stat = await handle.stat();
      const { size, dev, ino } = stat;
      const version = statVersion(stat);
      const feed = forwardLinesAsync(visit);
      const cached = getCachedDecoded(key, version);
      if (cached) {
        await feedBuffersAsync([cached], 0, feed);
        return { bytes: cached.length, dev, ino };
      }
      if (await compressedLog(handle, size)) {
        const plain = await decodeCachedAsync(key, version, handle);
        await feedBuffersAsync([plain], 0, feed);
        return { bytes: plain.length, dev, ino };
      }
      for (let offset = 0; offset < size;) {
        const chunk = Buffer.allocUnsafe(Math.min(ASYNC_CHUNK, size - offset));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
        if (!bytesRead) throw new Error(`The chat log ${file} ended during a read.`);
        if (!await feed(chunk.subarray(0, bytesRead), offset, offset + bytesRead === size)) break;
        offset += bytesRead;
      }
      return { bytes: size, dev, ino };
    } finally {
      await handle.close();
    }
  }
}

/** History's fallback when its index fails. Read the snapshot asynchronously, without repairing or changing the log. */
export async function scanLogReadOnly(file: string, visit: AsyncLineVisitor): Promise<void> {
  const handle = await fs.promises.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const feed = forwardLinesAsync(visit);
    if (await compressedLog(handle, size)) {
      await feedBuffersAsync([await decodeLogAsync(await handle.readFile())], 0, feed);
      return;
    }
    for (let offset = 0; offset < size;) {
      const chunk = Buffer.allocUnsafe(Math.min(ASYNC_CHUNK, size - offset));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
      if (!bytesRead) throw new Error(`The chat log ${file} ended during a read.`);
      if (!await feed(chunk.subarray(0, bytesRead), offset, offset + bytesRead === size)) break;
      offset += bytesRead;
    }
  } finally { await handle.close(); }
}

/** Scan from either end until the visitor stops (startup head/tail reads; full forward scans use `scanLogAsync`). */
export function scanLog(file: string, from: 'start' | 'end', visit: LineVisitor): number {
  repair(file);
  return look(file, view => {
    if (view.compressed && from === 'start') {
      // A compressed log's first lines are decoded from the start of its bytes alone, zlib's sync flush taking a cut
      // stream, more only where the visitor reads on; so the engine's start decodes each compressed log once, for its end.
      let start = 0;
      for (let take = CHUNK; ; take *= 4) {
        const head = view.head(take);
        const bytes = head.length === take ? gunzipSync(head, { finishFlush: zlibConstants.Z_SYNC_FLUSH }) : decodeLog(head);
        for (let end = bytes.indexOf(10, start); end >= 0; end = bytes.indexOf(10, start)) {
          if (end > start && !visit(bytes.subarray(start, end), end + 1)) return bytes.length;
          start = end + 1;
        }
        if (head.length < take) return bytes.length;
      }
    }
    const { size } = view;
    if (from !== 'end') {
      const feed = forwardLines(visit);
      for (let offset = 0; offset < size; offset += CHUNK) {
        const chunk = view.read(offset, Math.min(CHUNK, size - offset));
        if (!feed(chunk, offset, offset + chunk.length === size)) break;
      }
      return size;
    }
    // From the end: keep the line's absolute end (just past LF) while collecting its pieces in reverse.
    const parts: Buffer[] = [];
    let end = size;
    for (let position = size; position > 0;) {
      const length = Math.min(CHUNK, position);
      position -= length;
      const chunk = view.read(position, length);
      for (let tail = length; tail > 0;) {
        const newline = chunk.lastIndexOf(10, tail - 1);
        const head = chunk.subarray(newline + 1, tail);
        if (newline < 0 && position > 0) { parts.push(head); break; }
        const line = parts.length ? Buffer.concat([head, ...parts.reverse()]) : head;
        parts.length = 0;
        if (line.length && !visit(line, end)) return size;
        end = position + newline + 1;
        tail = newline;
      }
    }
    return size;
  });
}

/** How much of a log `scanLogFrom` shows of the line before where it reads on. */
const TAIL = 256;

/**
 * A plain log read on from `from`, the end of the lines read before: the lines appended since, as `scanLog` reads them
 * (each a line once its torn last line is repaired). Null, having read nothing, where the log did not just grow: it is
 * another file (`same` device and inode), compressed, shorter than `from`, or the line that ended at `from` is no longer
 * the one read there (`last`, given the bytes before `from`, at most `TAIL`). Returns the log's size.
 */
export function scanLogFrom(file: string, from: number, same: { dev: number; ino: number; last: (tail: Buffer) => boolean }, visit: LineVisitor): number | null {
  repair(file);
  const moved = replaced.get(path.resolve(file));
  return look(file, view => {
    const sameFile = (view.dev === same.dev && view.ino === same.ino)
      || (moved !== undefined && moved.fromDev === same.dev && moved.fromIno === same.ino && moved.toDev === view.dev && moved.toIno === view.ino);
    if (view.compressed || !sameFile || view.size < from) return null;
    if (from > 0) {
      const tail = view.read(from - Math.min(TAIL, from), Math.min(TAIL, from));
      if (tail.at(-1) !== 10 || !same.last(tail)) return null;
    }
    const feed = forwardLines(visit);
    for (let offset = from; offset < view.size; offset += CHUNK) {
      const chunk = view.read(offset, Math.min(CHUNK, view.size - offset));
      if (!feed(chunk, offset, offset + chunk.length === view.size)) break;
    }
    return view.size;
  });
}

// ---- The small files -------------------------------------------------------------------------------------------------

/** A JSON file of the data folder, as last saved, or null when there is none yet. One that cannot be read is an error. */
export function readJson(file: string): unknown {
  try {
    return JSON.parse(saving.get(file)?.text ?? readBytes(file).toString('utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`Poly could not read ${file}: ${(error as Error).message}`);
  }
}

/** Replaces a JSON file whole, 0600, where it changes: done once the disk has it, thrown where the disk refuses it, and then nothing changed. */
export async function replaceJson(file: string, value: unknown): Promise<void> {
  const text = jsonOf(value);
  if (await fs.promises.readFile(file, 'utf8').catch(() => null) !== text) await replaceFile(file, text);
}
/** `replaceJson`, waited for by the engine too. */
export function writeJson(file: string, value: unknown): void {
  writeFileAtomic(file, jsonOf(value), { mode: 0o600 });
}
const jsonOf = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

/** A JSON file being saved: its newest contents while they are not on the disk. */
interface Saving { text: string | null; temporary: string; failed: Error | null; waiters: ((error: Error | null) => void)[] }
const saving = new Map<string, Saving>();

/** `writeJson` without waiting for the disk: the newest value given is what `readJson` reads at once and what is written, those before it left out. */
export function saveJson(file: string, value: unknown): void {
  const under = saving.get(file);
  const text = jsonOf(value);
  if (under) { under.text = text; return; }
  const save: Saving = { text, temporary: temporaryOf(file), failed: null, waiters: [] };
  saving.set(file, save);
  void (async () => {
    while (save.text !== null) {
      const { text } = save;
      try {
        await replaceFile(file, text, save.temporary, () => !save.waiters.length);
        if (save.text === text) save.text = null;
        save.failed = null;
      } catch (error) {
        const first = !save.failed;
        save.failed = error as Error;
        if (first) refused(file, save.failed);
      }
      if (save.text === null || save.failed) for (const done of save.waiters.splice(0)) done(save.failed);
      if (save.failed) await pause(RETRY);
    }
    saving.delete(file);
  })();
}

/** When a file's newest `saveJson` is on the disk: null then, or the error where the disk refused it (tried again). */
export function saved(file: string): Promise<Error | null> {
  const save = saving.get(file);
  return !save || save.text === null ? Promise.resolve(null) : new Promise(done => { save.waiters.push(done); });
}

const temporaryOf = (file: string): string => `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;

/** `writeFileAtomic` without holding the engine: 0600, by way of `temporary`. */
export async function replaceFile(
  file: string,
  data: string | Iterable<Uint8Array>,
  temporary = temporaryOf(file),
  idle?: () => boolean,
  stale?: () => boolean,
): Promise<void> {
  if (stale?.()) return;
  try {
    const handle = await onDisk(() => (stale?.() ? Promise.resolve(null) : fs.promises.open(temporary, 'wx', 0o600)), idle);
    if (!handle) return;
    try {
      await onDisk(() => (stale?.() ? Promise.resolve() : handle.writeFile(data as string)), idle);
      if (!stale?.()) await onDisk(() => (stale?.() ? Promise.resolve() : handle.sync()), idle);
    } finally { await handle.close(); }
    const renamed = await onDisk(async () => {
      if (stale?.()) return false;
      await fs.promises.rename(temporary, file);
      return true;
    }, idle);
    if (!renamed) await onDisk(() => fs.promises.rm(temporary, { force: true })).catch(() => {});
  } catch (error) {
    await onDisk(() => fs.promises.rm(temporary, { force: true })).catch(() => {});
    throw error;
  }
}

/**
 * Replaces `file` whole: a new temporary file beside it that only this write opens (`wx`, its own name), given exactly
 * `mode` where one is given (else a new file's default, 0666 less the umask, as `fs.writeFileSync`), synced, then renamed
 * over it. A failure removes the temporary and is thrown.
 */
export function writeFileAtomic(file: string, data: string | Uint8Array, { mode }: { mode?: number } = {}): void {
  const temporary = temporaryOf(file);
  const fd = fs.openSync(temporary, 'wx', mode ?? 0o666);
  try {
    try {
      if (mode !== undefined) fs.fchmodSync(fd, mode);
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

/** A file's permission bits, for writing it again with the mode it has; undefined where it cannot be read (none yet). */
export function modeOf(file: string): number | undefined {
  try { return fs.statSync(file).mode & 0o777; } catch { return undefined; }
}

/**
 * A CLI's session record file as the engine compares it, by its size and mtime, read by `stat` alone
 * (nothing of it is opened); null where it is not a file there. Taken by the reading child before it reads the record
 * (`src/importer.ts`, `ownRecord`), and by the engine to tell whether the record changed since (`src/engine.ts`,
 * `sessionRecord`).
 */
export async function recordStamp(file: string | null): Promise<string | null> {
  if (!file) return null;
  try {
    const stat = await fs.promises.stat(file);
    return stat.isFile() ? `${stat.size}:${stat.mtimeMs}` : null;
  } catch {
    return null;
  }
}
