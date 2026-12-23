// The files Poly keeps: each chat's log, one JSON record per line, appended whole and synced in groups; and the small
// JSON files of the data folder, replaced atomically.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { constants as zlibConstants, gunzipSync } from 'node:zlib';
import type { LogRecord } from './contract.ts';

/** How much of a log one read takes when it is read from an end (`scanLog`). */
const CHUNK = 64 * 1024;
const gzipped = (bytes: Buffer) => bytes[0] === 0x1f && bytes[1] === 0x8b;
export function decodeLog(bytes: Buffer): Buffer {
  if (!gzipped(bytes)) return bytes;
  const plain = gunzipSync(bytes);
  if (!plain.length || plain.at(-1) === 10) return plain;
  // Never join the next append to a complete, unterminated record. A malformed gzip tail must fail
  // before expand() can replace the original file.
  JSON.parse(plain.toString('utf8', plain.lastIndexOf(10) + 1));
  return Buffer.concat([plain, Buffer.from('\n')]);
}
function compressed(file: string): boolean {
  flushLog(file);
  let fd: number;
  try { fd = fs.openSync(file, 'r'); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
  try { return fs.fstatSync(fd).size >= 2 && gzipped(readAt(fd, 0, 2)); }
  finally { fs.closeSync(fd); }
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

// ---- Group commit ------------------------------------------------------------------------------------------------
// A record is written as it comes, so the OS holds it even if the process dies, but it is synced in groups: one fsync
// per log every `SYNC_DELAY`, and one at once before any read of the log or the end of the process.

/** How long a written record may wait for its fsync: a power loss can lose this much, a process crash nothing. */
const SYNC_DELAY = 100;

/** One log's open append file: the fd kept between records, and whether written bytes still wait for their fsync. */
interface Appending { fd: number; unsynced: boolean; timer: NodeJS.Timeout | null; closed: boolean }
const appending = new Map<string, Appending>();
const keyOf = (file: string): string => path.resolve(file);

function opened(file: string): Appending {
  const entry: Appending = { fd: fs.openSync(file, 'a', 0o600), unsynced: false, timer: null, closed: false };
  appending.set(keyOf(file), entry);
  return entry;
}

/** Forgets a log and closes its fd: nothing is kept for it any more (so hundreds of chats hold no hundreds of fds). */
function closed(file: string, entry: Appending): void {
  if (entry.closed) return;
  entry.closed = true;
  if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
  if (appending.get(keyOf(file)) === entry) appending.delete(keyOf(file));
  try { fs.closeSync(entry.fd); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EBADF') {
      console.error(`Poly could not close the chat log ${file}: ${(error as Error).message}`);
    }
  }
}

/** Syncs written bytes; transient failures retry on the next tick, while invalid/missing fds stop retrying and close. */
function syncOut(file: string, entry: Appending): Error | null {
  if (!entry.unsynced) return null;
  try { fs.fsyncSync(entry.fd); entry.unsynced = false; return null; }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    console.error(`Poly could not sync the chat log ${file}: ${(error as Error).message}`);
    if (code === 'EBADF' || code === 'ENOENT') {
      entry.unsynced = false;
      closed(file, entry);
    }
    return error as Error;
  }
}

/** The next try, `SYNC_DELAY` on, for bytes that still wait to be synced; it does not hold the process. */
function retryLater(file: string, entry: Appending): void {
  if (entry.timer || entry.closed) return;
  entry.timer = setTimeout(() => {
    entry.timer = null;
    syncOut(file, entry);
    if (entry.unsynced && !entry.closed) retryLater(file, entry);
    else closed(file, entry);
  }, SYNC_DELAY);
  entry.timer.unref();
}

/**
 * Syncs everything written for a log and closes its fd once synced: a failed fsync is reported and retried unless
 * the fd is invalid or gone, the bytes being readable from the OS page cache all the same.
 */
export function flushLog(file: string): void {
  const entry = appending.get(keyOf(file));
  if (!entry) return;
  syncOut(file, entry);
  if (entry.unsynced && !entry.closed) retryLater(file, entry);
  else closed(file, entry);
}

/** Syncs and unconditionally closes a log's open fd (before renaming, deleting, or rewriting the file). */
export function closeLog(file: string): void {
  const entry = appending.get(keyOf(file));
  if (!entry) return;
  syncOut(file, entry);
  closed(file, entry);
}

/** Syncs and closes every open chat log fd (on engine shutdown). */
export function flushAllLogs(): void {
  for (const [file, entry] of [...appending]) {
    syncOut(file, entry);
    closed(file, entry);
  }
}

// What waits when Poly ends: each open log synced and closed, a failed one reported and left to the OS.
process.on('exit', () => {
  flushAllLogs();
});

/**
 * Decompress a legacy compressed log back into plain JSONL lines before appending or handing its path to an external
 * reader (`@` chat mention, Copy chat log path). What waits to be written for it is written first. New logs are always
 * stored uncompressed; legacy compressed logs remain readable (`decodeLog`, `scanLog`) and are expanded on demand here.
 */
export function expandLog(file: string): void {
  flushLog(file);
  expand(file);
}

/**
 * `expandLog`'s work, for a caller that has just flushed: a log with records kept for it is already plain, since only
 * plain lines are kept and a compressed log is expanded before its first one (`appendRecord`).
 */
function expand(file: string): void {
  if (appending.has(keyOf(file))) return;
  if (compressed(file)) writeFileAtomic(file, decodeLog(fs.readFileSync(file)), { mode: 0o600 });
}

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

/**
 * A crash can tear only the last append, so only a last line with no newline is repaired: it gets its newline when it
 * is a complete record and is removed when it is not.
 */
function repair(file: string): void {
  flushLog(file);
  if (compressed(file)) return;
  const fd = fs.openSync(file, 'r+');
  try {
    const size = fs.fstatSync(fd).size;
    if (!size) return;
    const last = readAt(fd, size - 1, 1);
    if (last[0] === 0x0a) return;
    // The torn line starts after the last newline before it.
    let start = 0;
    for (let position = size; position > 0 && !start;) {
      const length = Math.min(CHUNK, position);
      position -= length;
      const chunk = readAt(fd, position, length);
      const newline = chunk.lastIndexOf(0x0a);
      if (newline >= 0) start = position + newline + 1;
    }
    const line = readAt(fd, start, size - start);
    let whole = true;
    try { JSON.parse(line.toString('utf8')); } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      whole = false;
    }
    if (whole) fs.writeSync(fd, '\n', size);
    else fs.ftruncateSync(fd, start);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Validate in order and keep each record as it arrives, so even a log larger than one JS string can open. */
export function readLog(file: string, keep?: (record: LogRecord) => LogRecord): LogRecord[] {
  const records: LogRecord[] = [];
  scanLog(file, 'all', line => {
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
  flushLog(file);
  const fd = fs.openSync(file, 'r');
  try {
    const plain = fs.fstatSync(fd).size >= 2 && gzipped(readAt(fd, 0, 2)) ? decodeLog(fs.readFileSync(fd)) : null;
    return visit((start, length) => plain ? plain.subarray(start, start + length) : readAt(fd, start, length));
  } finally { fs.closeSync(fd); }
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

/** History's fallback when its index fails. Read the snapshot asynchronously, without repairing or changing the log. */
export async function scanLogReadOnly(file: string, visit: LineVisitor): Promise<void> {
  const handle = await fs.promises.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const feed = forwardLines(visit);
    if (await compressedLog(handle, size)) {
      feed(decodeLog(await handle.readFile()), 0, true);
      return;
    }
    for (let offset = 0; offset < size;) {
      const chunk = Buffer.allocUnsafe(Math.min(CHUNK, size - offset));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
      if (!bytesRead) throw new Error(`The chat log ${file} ended during a read.`);
      if (!feed(chunk.subarray(0, bytesRead), offset, offset + bytesRead === size)) break;
      offset += bytesRead;
    }
  } finally { await handle.close(); }
}

/** Scan from either end until the visitor stops. For a full forward read (`all`), inflate a legacy gzip only once. */
export function scanLog(file: string, from: 'start' | 'end' | 'all', visit: LineVisitor): number {
  flushLog(file);
  repair(file);
  if (compressed(file)) {
    if (from === 'start') {
      // A compressed log's first lines are decoded from the start of its bytes alone, zlib's sync flush taking a cut
      // stream, more only where the visitor reads on; so the engine's start decodes each compressed log once, for its end.
      const fd = fs.openSync(file, 'r');
      try {
        const size = fs.fstatSync(fd).size;
        let start = 0;
        for (let take = CHUNK; ; take *= 4) {
          const head = readAt(fd, 0, Math.min(take, size));
          const bytes = head.length < size ? gunzipSync(head, { finishFlush: zlibConstants.Z_SYNC_FLUSH }) : decodeLog(head);
          for (let end = bytes.indexOf(10, start); end >= 0; end = bytes.indexOf(10, start)) {
            if (end > start && !visit(bytes.subarray(start, end), end + 1)) return bytes.length;
            start = end + 1;
          }
          if (head.length === size) return bytes.length;
        }
      } finally { fs.closeSync(fd); }
    }
    const bytes = decodeLog(fs.readFileSync(file));
    if (from === 'all') forwardLines(visit)(bytes, 0, true);
    else for (let end = bytes.length - 1; end > 0;) {
      const start = bytes.lastIndexOf(10, end - 1) + 1;
      if (end > start && !visit(bytes.subarray(start, end), end + 1)) break;
      end = start - 1;
    }
    return bytes.length;
  }
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (from !== 'end') {
      const feed = forwardLines(visit);
      for (let offset = 0; offset < size; offset += CHUNK) {
        const chunk = readAt(fd, offset, Math.min(CHUNK, size - offset));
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
      const chunk = readAt(fd, position, length);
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
  } finally {
    fs.closeSync(fd);
  }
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
  flushLog(file);
  repair(file);
  const fd = fs.openSync(file, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (stat.dev !== same.dev || stat.ino !== same.ino || stat.size < from) return null;
    if (stat.size >= 2 && gzipped(readAt(fd, 0, 2))) return null;
    if (from > 0) {
      const tail = readAt(fd, from - Math.min(TAIL, from), Math.min(TAIL, from));
      if (tail.at(-1) !== 10 || !same.last(tail)) return null;
    }
    const feed = forwardLines(visit);
    for (let offset = from; offset < stat.size; offset += CHUNK) {
      const chunk = readAt(fd, offset, Math.min(CHUNK, stat.size - offset));
      if (!feed(chunk, offset, offset + chunk.length === stat.size)) break;
    }
    return stat.size;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Appends one record: its bytes written synchronously as it comes, its fsync batched in a group (see Group commit),
 * so a power loss can lose the last records while a process crash loses none. A failed write truncates any partial
 * bytes back to `start` and throws immediately without buffering or retrying the rejected record. Returns the log's
 * size after the append.
 */
export function appendRecord(file: string, record: LogRecord): number {
  expand(file);
  expandMentioned(file, record);
  const entry = appending.get(keyOf(file)) ?? opened(file);
  const line = Buffer.from(`${JSON.stringify(record)}\n`);
  let start = -1;
  let written = 0;
  try {
    start = fs.fstatSync(entry.fd).size;
    while (written < line.length) {
      const count = fs.writeSync(entry.fd, line, written, line.length - written);
      if (!count) throw new Error('The chat log write made no progress.');
      written += count;
    }
    entry.unsynced = true;
    retryLater(file, entry);
    return start + line.length;
  } catch (error) {
    if (start >= 0 && written > 0) {
      try { fs.ftruncateSync(entry.fd, start); } catch { /* The original error is the one to report. */ }
    }
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EBADF' || code === 'ENOENT' || !entry.unsynced) closed(file, entry);
    else retryLater(file, entry);
    console.error(`Poly could not write the chat log ${file}: ${(error as Error).message}`);
    throw error;
  }
}

/**
 * A log that a user's message references (an `@` mention of a chat puts its log path in the text) is read by the agent
 * itself: one compressed before is made plain as the message is kept, before any turn starts on it.
 */
export function expandMentioned(file: string, record: LogRecord): void {
  if (record.type !== 'message' || record.role !== 'user') return;
  const folder = path.dirname(file) + path.sep;
  for (let at = record.text.indexOf(folder); at >= 0; at = record.text.indexOf(folder, at + folder.length)) {
    const name = /^[\w-]+\.jsonl/.exec(record.text.slice(at + folder.length))?.[0];
    if (name) expandLog(folder + name);
  }
}

/**
 * Appends many records at once (an imported session's), each a line already made (`JSON.stringify` and `\n`): all of
 * them or none, written in pieces of a few MiB, then one fsync. Returns the log's size after them.
 */
export function appendLines(file: string, lines: readonly string[]): number {
  closeLog(file);
  expand(file);
  const fd = fs.openSync(file, 'a', 0o600);
  try {
    const start = fs.fstatSync(fd).size;
    let size = start;
    try {
      for (let at = 0; at < lines.length;) {
        let piece = '';
        while (at < lines.length && (piece.length < 4_194_304 || !piece)) piece += lines[at++];
        const bytes = Buffer.from(piece);
        for (let offset = 0; offset < bytes.length;) {
          const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
          if (!written) throw new Error('The chat log write made no progress.');
          offset += written;
        }
        size += bytes.length;
      }
      fs.fsyncSync(fd);
      return size;
    } catch (error) {
      try { fs.truncateSync(file, start); } catch { /* The original error is the one to report. */ }
      throw error;
    }
  } finally {
    fs.closeSync(fd);
  }
}

/** A JSON file of the data folder, or null when there is none yet. One that cannot be read is an error. */
export function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`Poly could not read ${file}: ${(error as Error).message}`);
  }
}

/** Replaces a JSON file of Poly's whole (`writeFileAtomic`), 0600. */
export function writeJson(file: string, value: unknown): void {
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

/**
 * Replaces `file` whole: a new temporary file beside it that only this write opens (`wx`, its own name), given exactly
 * `mode` where one is given (else a new file's default, 0666 less the umask, as `fs.writeFileSync`), synced, then renamed
 * over it. A failure removes the temporary and is thrown.
 */
export function writeFileAtomic(file: string, data: string | Uint8Array, { mode }: { mode?: number } = {}): void {
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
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
