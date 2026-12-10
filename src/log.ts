// The files Poly keeps: each chat's log, one JSON record per line, appended whole and synced; and the small
// JSON files of the data folder, replaced atomically.
import fs from 'node:fs';
import path from 'node:path';
import { constants as zlibConstants, gunzipSync } from 'node:zlib';
import type { LogRecord } from './contract.ts';

/** How much of a log one read takes when it is read from an end (`scanLog`). */
const CHUNK = 64 * 1024;
const gzipped = (bytes: Buffer) => bytes[0] === 0x1f && bytes[1] === 0x8b;
export const decodeLog = (bytes: Buffer): Buffer => gzipped(bytes) ? gunzipSync(bytes) : bytes;
function compressed(file: string): boolean {
  let fd: number;
  try { fd = fs.openSync(file, 'r'); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
  try { const head = Buffer.alloc(2); fs.readSync(fd, head, 0, 2, 0); return gzipped(head); }
  finally { fs.closeSync(fd); }
}
function replaceLog(file: string, bytes: Buffer): void {
  const temporary = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(temporary, 'w', 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(temporary, file);
}
/**
 * Decompress a legacy compressed log back into plain JSONL lines before appending or handing its path to an external
 * reader (`@` chat mention, Copy chat log path). New logs are always stored uncompressed; legacy compressed logs remain
 * readable (`decodeLog`, `scanLog`) and are expanded on demand here.
 */
export function expandLog(file: string): void {
  if (compressed(file)) replaceLog(file, decodeLog(fs.readFileSync(file)));
}

/**
 * A crash can tear only the last append, so only a last line with no newline is repaired: it gets its newline when it
 * is a complete record and is removed when it is not.
 */
function repair(file: string): void {
  if (compressed(file)) return;
  const fd = fs.openSync(file, 'r+');
  try {
    const size = fs.fstatSync(fd).size;
    if (!size) return;
    const last = Buffer.alloc(1);
    fs.readSync(fd, last, 0, 1, size - 1);
    if (last[0] === 0x0a) return;
    // The torn line starts after the last newline before it.
    let start = 0;
    for (let position = size; position > 0 && !start;) {
      const length = Math.min(CHUNK, position);
      position -= length;
      const chunk = Buffer.alloc(length);
      fs.readSync(fd, chunk, 0, length, position);
      const newline = chunk.lastIndexOf(0x0a);
      if (newline >= 0) start = position + newline + 1;
    }
    const line = Buffer.alloc(size - start);
    fs.readSync(fd, line, 0, line.length, start);
    let whole = true;
    try { JSON.parse(line.toString('utf8')); } catch { whole = false; }
    if (whole) fs.writeSync(fd, '\n', size);
    else fs.ftruncateSync(fd, start);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Reads a chat's log whole, its torn last line repaired first. */
export function readLog(file: string): LogRecord[] {
  repair(file);
  const lines = decodeLog(fs.readFileSync(file)).toString('utf8').split('\n').filter(Boolean);
  return lines.map((line, index) => {
    let record: LogRecord;
    try { record = JSON.parse(line) as LogRecord; } catch (error) { throw new Error(`The chat log ${file} cannot be read at line ${index + 1}: ${(error as Error).message}`); }
    if (record?.seq !== index + 1) throw new Error(`The chat log ${file} is out of order at line ${index + 1}.`);
    return record;
  });
}

/** A line's record type, read from its first bytes: every record is written with `type` first (`appendRecord`). */
export function typeOf(line: Buffer): string | null {
  return /^\{"type":"([a-z-]+)"/.exec(line.subarray(0, 32).toString('latin1'))?.[1] ?? null;
}

/** One line of a log as its record. */
export function parseLine(file: string, line: Buffer): LogRecord {
  try {
    return JSON.parse(line.toString('utf8')) as LogRecord;
  } catch (error) {
    throw new Error(`The chat log ${file} cannot be read: ${(error as Error).message}`);
  }
}

/**
 * Reads a log from one end, a chunk at a time, giving each whole line to `visit` with the byte offset where it ends,
 * oldest first from the start or newest first from the end, until `visit` returns false or the other end is reached; the
 * rest of the file is not read. The torn last line is repaired first. Returns the file's size.
 */
export function scanLog(file: string, from: 'start' | 'end', visit: (line: Buffer, end: number) => boolean): number {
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
          const head = Buffer.alloc(Math.min(take, size));
          fs.readSync(fd, head, 0, head.length, 0);
          const bytes = head.length < size ? gunzipSync(head, { finishFlush: zlibConstants.Z_SYNC_FLUSH }) : gunzipSync(head);
          for (let end = bytes.indexOf(10, start); end >= 0; end = bytes.indexOf(10, start)) {
            if (end > start && !visit(bytes.subarray(start, end), end + 1)) return bytes.length;
            start = end + 1;
          }
          if (head.length === size) return bytes.length;
        }
      } finally { fs.closeSync(fd); }
    }
    const bytes = decodeLog(fs.readFileSync(file));
    for (let end = bytes.length - 1; end > 0;) {
      const start = bytes.lastIndexOf(10, end - 1) + 1;
      if (end > start && !visit(bytes.subarray(start, end), end + 1)) break;
      end = start - 1;
    }
    return bytes.length;
  }
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (from === 'start') {
      let rest = Buffer.alloc(0);
      for (let offset = 0; offset < size;) {
        const chunk = Buffer.alloc(Math.min(CHUNK, size - offset));
        const read = fs.readSync(fd, chunk, 0, chunk.length, offset);
        if (!read) break;
        offset += read;
        const data = rest.length ? Buffer.concat([rest, chunk.subarray(0, read)]) : chunk.subarray(0, read);
        const base = offset - data.length;
        let start = 0;
        for (let newline = data.indexOf(0x0a); newline >= 0; newline = data.indexOf(0x0a, start)) {
          if (newline > start && !visit(data.subarray(start, newline), base + newline + 1)) return size;
          start = newline + 1;
        }
        rest = Buffer.from(data.subarray(start));
      }
      return size;
    }
    // From the end: each chunk is read before the part of a line the previous one began with (`carry`), whose newline
    // the previous chunk already passed. The file ends with a newline (`repair`).
    let carry = Buffer.alloc(0);
    for (let position = size; position > 0;) {
      const length = Math.min(CHUNK, position);
      position -= length;
      const chunk = Buffer.alloc(length);
      fs.readSync(fd, chunk, 0, length, position);
      const data = carry.length ? Buffer.concat([chunk, carry]) : chunk;
      let lineEnd = position + length === size ? data.length - 1 : data.length;
      while (lineEnd > 0) {
        const newline = data.lastIndexOf(0x0a, lineEnd - 1);
        if (newline < 0) break;
        if (lineEnd > newline + 1 && !visit(data.subarray(newline + 1, lineEnd), position + lineEnd + 1)) return size;
        lineEnd = newline;
      }
      carry = Buffer.from(data.subarray(0, lineEnd));
      if (!position && carry.length) visit(carry, lineEnd + 1);
    }
    return size;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Appends one record: all its bytes or none, then fsync. A failed write is cut back off, so the next one starts clean.
 * Returns the log's size after it.
 */
export function appendRecord(file: string, record: LogRecord): number {
  expandLog(file);
  expandMentioned(file, record);
  const fd = fs.openSync(file, 'a', 0o600);
  try {
    const start = fs.fstatSync(fd).size;
    try {
      const bytes = Buffer.from(`${JSON.stringify(record)}\n`);
      for (let offset = 0; offset < bytes.length;) {
        const written = fs.writeSync(fd, bytes, offset, bytes.length - offset);
        if (!written) throw new Error('The chat log write made no progress.');
        offset += written;
      }
      fs.fsyncSync(fd);
      return start + bytes.length;
    } catch (error) {
      try { fs.truncateSync(file, start); } catch { /* The original error is the one to report. */ }
      throw error;
    }
  } finally {
    fs.closeSync(fd);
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
  expandLog(file);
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

/** Replaces a JSON file whole: written to a temporary file, synced, then renamed over it. */
export function writeJson(file: string, value: unknown): void {
  const temporary = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(temporary, 'w', 0o600);
  try {
    fs.writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(temporary, file);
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
