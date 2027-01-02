// Poly's own chat logs as History and ⌘K read them, kept in `<data>/cache/history.db` (`session-index.ts`) by the reading
// child: the sessions each chat holds (`held`, History's chats stand in for them) and its messages (`messages`, ⌘K's
// search). Each log is read once, then only from where it was last read, as the engine only appends to one
// (`log.ts` `appendRecord`); one written otherwise (made plain from gzip, a torn last line cut, moved to the Trash and
// back) is read again whole. A search then reads the index, never a log.
import fs from 'node:fs';
import { compressedLog, decodeLogAsync } from './log.ts';
import { asRead } from './services/log-derive.ts';
import type { SessionIndex } from './session-index.ts';

/** A chat's log, with its size as the engine last wrote it (`ChatEntry.size`): one the index read at that size is not opened. */
export interface ChatLog { file: string; size: number }
/** A chat searched, newest first; `side`: a side chat, whose own messages are those after its first `selection` record. */
export interface SearchedLog { file: string; side: boolean }
/** A message of a log whose text holds what was searched. */
export interface LogHit { file: string; seq: number; role: 'user' | 'assistant'; snippet: string; at: string; agent: string | null }

const CHUNK = 4 * 1_048_576;
const SNIPPET_BEFORE = 60;
const SNIPPET_AFTER = 140;

// The text around the first match, on one line.
function snippet(text: string, at: number, length: number): string {
  const start = Math.max(0, at - SNIPPET_BEFORE);
  const end = Math.min(text.length, at + length + SNIPPET_AFTER);
  return `${start ? '…' : ''}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${end < text.length ? '…' : ''}`;
}

interface LogRow { size: number; ino: number; mtime: number; offset: number; gz: number; selection: number | null }

// The records read here, as the engine writes each record's type first: `message`, `rewind` and `rewind-undo`,
// `selection`, `session` (not `sessions-deleted`), `remote-fork`.
const KINDS = ['{"type":"message"', '{"type":"rewind"', '{"type":"rewind-undo"', '{"type":"selection"', '{"type":"session"', '{"type":"remote-fork"'];
const kindOf = (line: Buffer): string | undefined => {
  if (line.length < 16 || line[0] !== 0x7b) return undefined;
  const head = line.toString('latin1', 0, Math.min(line.length, 22));
  return KINDS.find(kind => head.startsWith(kind));
};

// The statements of each kind of line, and of a log's place. A line is kept by its place in the log: one read again
// from an older place (two readings of a log at once) adds nothing, and a rewind's undoing stays.
const prepared = (index: SessionIndex) => ({
  message: index.sql('INSERT OR IGNORE INTO messages (file, pos, seq, role, turn, at, agent, text, lower) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  undo: index.sql('UPDATE rewinds SET undone = 1 WHERE file = ? AND by = ?'),
  rewind: index.sql('INSERT OR IGNORE INTO rewinds (file, pos, by, turn, undone) VALUES (?, ?, ?, ?, 0)'),
  // The last record of a session with a time gives its agent and time.
  held: index.sql(`INSERT INTO held (file, id, agent, at) VALUES (?, ?, ?, ?) ON CONFLICT (file, id) DO UPDATE SET
    agent = CASE WHEN excluded.at IS NULL THEN held.agent ELSE excluded.agent END, at = COALESCE(excluded.at, held.at)`),
  log: index.sql('INSERT OR REPLACE INTO logs (file, size, ino, mtime, offset, gz, selection) VALUES (?, ?, ?, ?, ?, ?, ?)'),
});

/** What one line adds to the index, by its byte place in the (decoded) log. */
function take(index: SessionIndex, file: string, kind: string, line: Buffer, pos: number, found: { selection: number | null }): void {
  const sql = prepared(index);
  if (kind === '{"type":"selection"') { found.selection ??= pos; return; }
  const record = JSON.parse(line.toString('utf8')) as Record<string, unknown>;
  if (kind === '{"type":"message"') {
    if ((record.role !== 'user' && record.role !== 'assistant') || typeof record.text !== 'string') return;
    sql.message.run(file, pos, typeof record.seq === 'number' ? record.seq : null, record.role, typeof record.turn === 'string' ? record.turn : null, typeof record.at === 'string' ? record.at : null,
      typeof record.agent === 'string' && record.agent ? record.agent : null, record.text, record.text.toLowerCase());
  } else if (kind === '{"type":"rewind-undo"') {
    if (typeof record.rewind === 'string') sql.undo.run(file, record.rewind);
  } else if (kind === '{"type":"rewind"') {
    if (typeof record.turn === 'string') sql.rewind.run(file, pos, typeof record.by === 'string' ? record.by : null, record.turn);
  } else if (typeof record.id === 'string' && typeof record.agent === 'string') {
    // A fork opened by Remote Control belongs to the chat too (`remote-fork`), never an orphaned session.
    sql.held.run(file, record.id, record.agent, typeof record.at === 'string' ? record.at : null);
  }
}

/** Every whole line of `bytes` the index reads, with its place (`base` is where `bytes` starts); the place after the last whole line. */
function eachLine(bytes: Buffer, base: number, visit: (kind: string, line: Buffer, pos: number) => void): number {
  let start = 0;
  for (let newline = bytes.indexOf(0x0a); newline >= 0; newline = bytes.indexOf(0x0a, start)) {
    const line = bytes.subarray(start, newline);
    const kind = kindOf(line);
    if (kind) visit(kind, line, base + start);
    start = newline + 1;
  }
  return base + start;
}

/**
 * Brings one log's rows up to date: unchanged; read on from where it was last read, a few MiB at a time, each piece's
 * rows written with the place read to; read again whole; or gone.
 */
async function syncLog(index: SessionIndex, file: string, known: LogRow | undefined): Promise<void> {
  let handle: fs.promises.FileHandle;
  try { handle = await fs.promises.open(file, 'r'); } catch { forgetLog(index, file); return; }
  try {
    const stat = await handle.stat();
    if (known && known.ino === stat.ino && known.size === stat.size && known.mtime === stat.mtimeMs && known.offset === known.size) return;
    // Read on only where the log is the same file, has grown, and what was read last still ends a line.
    let from = 0;
    if (known && !known.gz && known.ino === stat.ino && stat.size >= known.offset && known.offset > 0) {
      const last = Buffer.alloc(1);
      if ((await handle.read(last, 0, 1, known.offset - 1)).bytesRead === 1 && last[0] === 0x0a) from = known.offset;
    }
    const found = { selection: from ? known?.selection ?? null : null };
    const sql = prepared(index);
    // One piece's lines and the place read to, written together.
    const write = (lines: { kind: string; line: Buffer; pos: number }[], offset: number, gz: boolean, first: boolean) => index.tx(() => {
      if (first) dropRows(index, file);
      for (const { kind, line, pos } of lines) {
        try { take(index, file, kind, line, pos, found); } catch { /* A line that is not a whole record. */ }
      }
      // A compressed log is read whole: its place is its size.
      sql.log.run(file, stat.size, stat.ino, stat.mtimeMs, gz ? stat.size : offset, gz ? 1 : 0, found.selection);
    });
    if (from === 0 && await compressedLog(handle, stat.size)) {
      // A legacy compressed log, never appended to (it is made plain first, `log.ts` `expandLog`).
      const lines: { kind: string; line: Buffer; pos: number }[] = [];
      eachLine(await decodeLogAsync(await handle.readFile()), 0, (kind, line, pos) => lines.push({ kind, line, pos }));
      write(lines, 0, true, true);
      return;
    }
    let offset = from;
    let carry: Buffer | null = null;
    let first = from === 0;
    let wrote = false;
    for (let at = from; at < stat.size;) {
      const length = Math.min(CHUNK, stat.size - at);
      const chunk = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(chunk, 0, length, at);
      if (!bytesRead) break;
      at += bytesRead;
      const data: Buffer = carry ? Buffer.concat([carry, chunk.subarray(0, bytesRead)]) : chunk.subarray(0, bytesRead);
      const lines: { kind: string; line: Buffer; pos: number }[] = [];
      const end = eachLine(data, offset, (kind, line, pos) => lines.push({ kind, line, pos }));
      carry = end - offset < data.length ? Buffer.from(data.subarray(end - offset)) : null;
      offset = end;
      write(lines, offset, false, first);
      first = false;
      wrote = true;
    }
    // Nothing new to read (an empty log, or one cut back to what was read): its stamp is kept all the same.
    if (!wrote) write([], offset, false, first);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function dropRows(index: SessionIndex, file: string): void {
  for (const table of ['held', 'messages', 'rewinds']) index.sql(`DELETE FROM ${table} WHERE file = ?`).run(file);
}
function forgetLog(index: SessionIndex, file: string): void {
  index.tx(() => { dropRows(index, file); index.sql('DELETE FROM logs WHERE file = ?').run(file); });
}

const syncing = new Map<string, Promise<void>>();

/**
 * Brings the index's rows of every chat log up to date, one reading at a time per index: a log the engine last wrote at
 * the size it was read at is not opened; one no longer among `logs` (its chat deleted) is forgotten.
 */
export function syncChatLogs(index: SessionIndex, logs: ChatLog[]): Promise<void> {
  const before = syncing.get(index.file) ?? Promise.resolve();
  const run = before.then(async () => {
    const known = new Map((index.sql('SELECT file, size, ino, mtime, offset, gz, selection FROM logs').all() as unknown as (LogRow & { file: string })[])
      .map(row => [row.file, row]));
    const wanted = new Set(logs.map(log => log.file));
    for (const file of known.keys()) if (!wanted.has(file)) forgetLog(index, file);
    const stale = logs.filter(log => { const row = known.get(log.file); return !row || row.size !== log.size || row.offset !== row.size; });
    for (let at = 0; at < stale.length; at += 16) {
      await Promise.all(stale.slice(at, at + 16).map(log => syncLog(index, log.file, known.get(log.file))));
    }
  });
  const kept = run.catch(() => undefined);
  syncing.set(index.file, kept);
  void kept.then(() => { if (syncing.get(index.file) === kept) syncing.delete(index.file); });
  return run;
}

/** The sessions each log holds: `[id, agent, at]`, `at` null where no record of it gave one. */
export function heldIn(index: SessionIndex): Record<string, [string, string, string | null][]> {
  const found: Record<string, [string, string, string | null][]> = {};
  for (const row of index.sql('SELECT file, id, agent, at FROM held').all() as { file: string; id: string; agent: string; at: string | null }[]) {
    (found[row.file] ??= []).push([row.id, row.agent, row.at]);
  }
  return found;
}

/**
 * The messages whose text holds `query`, ignoring case: the chats in the order given (newest first), and in each chat
 * its newest messages first, at most `limit` in all. A turn withdrawn by an edit or a rewind (not undone) is not
 * searched; a side chat's messages before its first `selection` are its parent's, not its own, and one with none has none.
 */
export function searchIn(index: SessionIndex, chats: SearchedLog[], query: string, limit: number): LogHit[] {
  const needle = query.toLowerCase();
  const hits: LogHit[] = [];
  const selection = index.sql('SELECT selection FROM logs WHERE file = ?');
  const matches = index.sql(`SELECT seq, role, at, agent, text, lower FROM messages m WHERE file = ? AND pos > ? AND instr(lower, ?) > 0
    AND NOT EXISTS (SELECT 1 FROM rewinds r WHERE r.file = m.file AND r.turn = m.turn AND r.undone = 0) ORDER BY pos DESC LIMIT ?`);
  for (const chat of chats) {
    if (hits.length >= limit) break;
    let after = -1;
    if (chat.side) {
      const own = (selection.get(chat.file) as { selection: number | null } | undefined)?.selection;
      if (own === null || own === undefined) continue;
      after = own;
    }
    for (const row of matches.all(chat.file, after, needle, limit - hits.length) as { seq: number; role: 'user' | 'assistant'; at: string; agent: string | null; text: string; lower: string }[]) {
      // As the page shows it, an attached file by its name; where that alone differs, nothing that was written matches.
      const read = row.role === 'user' ? asRead(row.text) : row.text;
      const at = (read === row.text ? row.lower : read.toLowerCase()).indexOf(needle);
      if (at < 0) continue;
      hits.push({ file: chat.file, seq: row.seq, role: row.role, snippet: snippet(read, at, needle.length), at: row.at, agent: row.agent });
    }
  }
  return hits;
}
