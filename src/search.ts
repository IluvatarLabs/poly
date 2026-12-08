// Search over the chats' logs: the words of the user's messages and the agents' replies, newest first,
// stopping at the limit. It runs when asked, reading each log off the engine's thread, and keeps nothing.
import fs from 'node:fs';
import { decodeLog } from './log.ts';
import type { LogRecord, SearchHit } from './contract.ts';

/**
 * A chat to search: its log, and what a hit names it by. `archived`: whether the chat is archived.
 * `side`: a side chat, whose own messages are those after its first `selection` record; before it, one made until
 * 2026-12-04 holds its chat's conversation, copied, and one made from a CLI session that session's, imported, which are
 * its chat's hits, not its own (`src/engine.ts`, `sideFirst`, `named`).
 */
export interface Searched { id: string; project: string; title: string; file: string; updatedAt: string; archived: boolean; side?: boolean }

const SNIPPET_BEFORE = 60;
const SNIPPET_AFTER = 140;

// The text around the first match, on one line.
function snippet(text: string, at: number, length: number): string {
  const start = Math.max(0, at - SNIPPET_BEFORE);
  const end = Math.min(text.length, at + length + SNIPPET_AFTER);
  return `${start ? '…' : ''}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${end < text.length ? '…' : ''}`;
}

/**
 * The messages whose text holds `query`, ignoring case: the most recently active chats first, and in each chat its
 * newest messages first, at most `limit` in all. A line is parsed only when its raw text holds the query as JSON writes
 * it, which every record's text does where its decoded text holds it. A turn withdrawn by an edit is not searched; its
 * `rewind` record is written after its messages, so reading newest first meets it before them.
 */
export async function searchLogs(chats: Searched[], query: string, limit: number): Promise<SearchHit[]> {
  const needle = query.toLowerCase();
  const raw = JSON.stringify(needle).slice(1, -1);
  const hits: SearchHit[] = [];
  for (const chat of [...chats].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))) {
    let bytes: Buffer;
    try { bytes = await fs.promises.readFile(chat.file); } catch { continue; }
    const lines = decodeLog(bytes).toString('utf8').split('\n');
    const own = chat.side ? lines.findIndex(line => line.startsWith('{"type":"selection"')) : -1;
    if (chat.side && own < 0) continue;
    const withdrawn = new Set<string>();
    // A rewind undone since gives its turns back; its `rewind-undo` comes after its `rewind` records, so is read first here.
    const undone = new Set<string>();
    for (let index = lines.length - 1; index > own && hits.length < limit; index--) {
      const line = lines[index];
      if (line.startsWith('{"type":"rewind')) {
        try {
          const record = JSON.parse(line) as LogRecord;
          if (record.type === 'rewind-undo') undone.add(record.rewind);
          if (record.type === 'rewind' && !(record.by && undone.has(record.by))) withdrawn.add(record.turn);
        } catch { /* A line that is not a record names no turn. */ }
        continue;
      }
      if (!line.startsWith('{"type":"message"') || !line.toLowerCase().includes(raw)) continue;
      let record: LogRecord;
      try { record = JSON.parse(line) as LogRecord; } catch { continue; }
      if (record.type !== 'message' || (record.role !== 'user' && record.role !== 'assistant')) continue;
      if (record.turn !== null && withdrawn.has(record.turn)) continue;
      const at = record.text.toLowerCase().indexOf(needle);
      if (at < 0) continue;
      hits.push({
        chat: chat.id, project: chat.project, title: chat.title, seq: record.seq, role: record.role, snippet: snippet(record.text, at, needle.length), at: record.at,
        archived: chat.archived, ...(record.agent ? { agent: record.agent } : {}),
      });
    }
    if (hits.length >= limit) break;
  }
  return hits;
}
