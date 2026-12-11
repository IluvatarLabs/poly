// History's index of every CLI session on this machine: `<data>/cache/history.db` (`node:sqlite`, WAL), a cache only,
// owned by the reading child (`src/importer.ts`, `historyList`). Each agent's rows are kept current by a pass over its
// own files (`importer.ts` `syncClaude`, `syncCodex`, `syncAntigravity`, `syncAcp`); `files` holds what each file was
// when last read, so only new and changed files are read again, as T3 Code's session scanner keeps a file's size and
// mtime (`AgentSessionScanner.ts`). History asks for one page at a time (`query`), filtered and sorted here, as Codex's
// own thread list pages (`thread/list`, `cursor` and `limit`). Poly's own chat logs are kept here too (`chat-logs.ts`:
// `logs`, `held`, `messages`, `rewinds`), for History's held sessions and ⌘K's search of messages.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import type { CliSession } from './contract.ts';
import { ownWords } from './services/log-derive.ts';

// Bumped when the tables change: an index of another shape is dropped and built again.
const SCHEMA = '5';

/**
 * A failure of the index's file itself, which building it again mends: corrupt (SQLITE_CORRUPT) or not a database
 * (SQLITE_NOTADB), by the primary code of `node:sqlite`'s extended `errcode`. Never an I/O error (SQLITE_IOERR): a
 * nearly full disk gives one where a reading child opens the index anew and cannot make its `-shm` (SQLITE_IOERR_SHMSIZE),
 * and the index is whole. A full disk (SQLITE_FULL) keeps the index too: a child that has it open still reads its rows;
 * a new one cannot open it until there is room.
 */
export const damaged = (error: unknown): boolean => {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  return typeof code === 'number' && [11, 26].includes(code & 0xff);
};

/**
 * The key History sorts by Name, here and on the page alike (`public/final-sidebar/history.js` `nameKey`): the title as
 * shown (`ownWords`), "Untitled" where it has none, its accents dropped, lowercased; compared code point by code point,
 * as SQLite compares text.
 */
export const nameKey = (title: string): string => (ownWords(title) || 'Untitled').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

/** A session as History lists it (`importer.ts` `ListedSession`). */
export interface IndexedSession extends CliSession {
  size: number | null; messages: number | null; kind: NonNullable<CliSession['kind']>; archived: boolean; parent: string | null;
  log: string | null; model: string | null; worktree: { main: string; name: string } | null;
}
/** What else a row keeps: its folder's real path, and for a folder in a linked worktree the same place in its main
 *  checkout (`there`), for the project scope; whether its folder was not there when these were read (`away`: read again
 *  once it is, `importer.ts` `syncTrees`); its sort name and search words. */
export interface IndexRow extends IndexedSession { real: string | null; there: string | null; away: boolean; words: string }

/** A file as last read: its stamp (size, mtime, inode), and what was read of it. */
export interface FileRow { path: string; agent: string; id: string; stamp: string; info: unknown }

export type Scope = { kind: 'all' } | { kind: 'none' } | { kind: 'folder'; folder: string } | { kind: 'project'; roots: string[]; except: string[] };
export type Sort = 'updated' | 'created' | 'name' | 'size';

/** One page of History's sessions, as the page asks for it (`public/final-sidebar/history.js` `listQuery`). */
export interface ListQuery {
  agents: string[];
  /** The sessions the listed Poly chats hold: never rows of their own, they stand in their chat (`held`). */
  held: string[];
  /** Lowercased words, each matched within the row's words or, where given, by a project whose name holds it. */
  words: string[];
  wordRoots: string[][];
  /** Whether sessions are listed at all (Show "In Poly" or a tag lists chats only, and a whole ID still finds one). */
  sessions: boolean;
  scope: Scope;
  hiddenAgents: string[];
  hiddenKinds: string[];
  hideEmpty: boolean;
  sort: Sort;
  offset: number;
  limit: number;
}
export interface ListPage {
  rows: IndexRow[];
  /** The offset of the next page; null at the end. */
  next: number | null;
  /** Rows the filters, scope and words give (`rows` is a page of them); sessions outside the scope the words find (`more`);
   *  every session not held and not a listed sub-agent (`total`). */
  count: number; more: number; total: number;
  /** On the first page: the held sessions, and the kinds there are. */
  held: IndexRow[]; kinds: string[];
  /** The sub-agents of the rows and held sessions. */
  children: IndexRow[];
}

const columns = 'agent, id, title, folder, branch, created, updated, size, messages, kind, archived, parent, log, model, wt_main, wt_name, real, there, away, name, words';

type Raw = Record<string, SQLInputValue>;
const rowOf = (raw: Raw): IndexRow => ({
  agent: raw.agent as IndexRow['agent'], id: raw.id as string, title: raw.title as string, folder: (raw.folder as string | null) ?? null,
  branch: (raw.branch as string | null) ?? null, createdAt: (raw.created as string | null) ?? null, updatedAt: raw.updated as string,
  size: raw.size === null ? null : Number(raw.size), messages: raw.messages === null ? null : Number(raw.messages), kind: raw.kind as IndexRow['kind'],
  archived: Number(raw.archived) === 1, parent: (raw.parent as string | null) ?? null, log: (raw.log as string | null) ?? null,
  model: (raw.model as string | null) ?? null, worktree: raw.wt_main ? { main: raw.wt_main as string, name: (raw.wt_name as string | null) ?? '' } : null,
  real: (raw.real as string | null) ?? null, there: (raw.there as string | null) ?? null, away: Number(raw.away) === 1, words: raw.words as string,
});

/** A row's place in SQL: `?` a JSON array of folders; true where `column` is one of them or inside one. */
const under = (column: string) => `EXISTS (SELECT 1 FROM json_each(?) r WHERE ${column} = r.value OR substr(${column}, 1, length(r.value) + 1) = r.value || '/')`;
const inProject = `(${under('s.folder')} OR ${under('s.real')} OR ${under('s.there')})`;

export class SessionIndex {
  readonly db: DatabaseSync;
  readonly file: string;
  /** Bumped by each change written, so what was counted for it can be kept until the next (`query`). */
  private generation = 0;
  private readonly statements = new Map<string, StatementSync>();
  private counted: { key: string; count: number; more: number } | null = null;
  private totals: { key: string; total: number; kinds: string[] } | null = null;

  constructor(file: string) {
    this.file = file;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = SessionIndex.open(file);
  }

  /** Opens the index, dropping one that cannot be read or is of another shape: it is a cache, built again from the CLIs' files. */
  private static open(file: string): DatabaseSync {
    for (let attempt = 0; ; attempt++) {
      try {
        const db = new DatabaseSync(file);
        fs.chmodSync(file, 0o600);
        // Read through a memory map, as a search reads every row (a third faster so); the write-ahead log let grow to 64 MiB
        // before it is written back, as a first index changes rows all over the table (five times fewer writes so).
        db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000; PRAGMA mmap_size = 268435456;
          PRAGMA wal_autocheckpoint = 16384; PRAGMA journal_size_limit = 67108864;`);
        db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID');
        const shape = (db.prepare("SELECT value FROM meta WHERE key = 'schema'").get() as { value?: string } | undefined)?.value;
        if (shape !== SCHEMA) {
          db.exec(`DROP TABLE IF EXISTS sessions; DROP TABLE IF EXISTS files; DROP TABLE IF EXISTS logs; DROP TABLE IF EXISTS held;
            DROP TABLE IF EXISTS messages; DROP TABLE IF EXISTS rewinds; DELETE FROM meta;
            -- Rows by rowid, their keys in unique indexes: a first index adds rows in no order of their keys, and a table kept
            -- in key order would rewrite pages all over itself with each write (two and a half times slower).
            CREATE TABLE sessions (agent TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, folder TEXT, branch TEXT, created TEXT,
              updated TEXT NOT NULL, size INTEGER, messages INTEGER, kind TEXT NOT NULL, archived INTEGER NOT NULL, parent TEXT, log TEXT,
              model TEXT, wt_main TEXT, wt_name TEXT, real TEXT, there TEXT, away INTEGER NOT NULL, name TEXT NOT NULL, words TEXT NOT NULL);
            CREATE UNIQUE INDEX sessions_key ON sessions (agent, id);
            -- The rows whose folder was not there when placed, for the pass that places them again once it is.
            CREATE INDEX sessions_away ON sessions (folder) WHERE away = 1;
            CREATE INDEX sessions_updated ON sessions (updated DESC);
            CREATE INDEX sessions_parent ON sessions (agent, parent);
            CREATE TABLE files (path TEXT NOT NULL, agent TEXT NOT NULL, id TEXT NOT NULL, stamp TEXT NOT NULL, info TEXT, dir TEXT NOT NULL, cont TEXT);
            CREATE UNIQUE INDEX files_path ON files (path);
            CREATE INDEX files_id ON files (agent, id);
            CREATE INDEX files_dir ON files (agent, dir);
            CREATE INDEX files_cont ON files (agent, cont);
            CREATE TABLE logs (file TEXT PRIMARY KEY, size INTEGER NOT NULL, ino INTEGER NOT NULL, mtime REAL NOT NULL, offset INTEGER NOT NULL,
              gz INTEGER NOT NULL, selection INTEGER) WITHOUT ROWID;
            CREATE TABLE held (file TEXT NOT NULL, id TEXT NOT NULL, agent TEXT NOT NULL, at TEXT, PRIMARY KEY (file, id)) WITHOUT ROWID;
            CREATE TABLE messages (file TEXT NOT NULL, pos INTEGER NOT NULL, seq INTEGER, role TEXT NOT NULL, turn TEXT, at TEXT,
              agent TEXT, text TEXT NOT NULL, lower TEXT NOT NULL);
            -- A line once: two readings of one log at once (a reading child retired while its successor starts) add it once.
            CREATE UNIQUE INDEX messages_at ON messages (file, pos);
            CREATE TABLE rewinds (file TEXT NOT NULL, pos INTEGER NOT NULL, by TEXT, turn TEXT NOT NULL, undone INTEGER NOT NULL, PRIMARY KEY (file, pos)) WITHOUT ROWID;
            CREATE INDEX rewinds_turn ON rewinds (file, turn);`);
          db.prepare("INSERT INTO meta (key, value) VALUES ('schema', ?)").run(SCHEMA);
        }
        return db;
      } catch (error) {
        // Only a damaged file is dropped: one busy with another reading, or on a full disk, is not lost for it.
        if (attempt || !damaged(error)) throw error;
        console.error(`Poly could not read History's index ${file}, so it builds it again:`, (error as Error).message);
        SessionIndex.remove(file);
      }
    }
  }

  close(): void { try { this.db.close(); } catch { /* Already closed. */ } }

  /** Deletes an index's files, to be built again. */
  static remove(file: string): void {
    for (const end of ['', '-wal', '-shm']) fs.rmSync(`${file}${end}`, { force: true });
  }

  /** A statement, prepared once. */
  sql(text: string): StatementSync {
    let found = this.statements.get(text);
    if (!found) { found = this.db.prepare(text); this.statements.set(text, found); }
    return found;
  }

  /** `work` in one transaction. */
  tx<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = work();
      this.db.exec('COMMIT');
      this.generation += 1;
      return value;
    } catch (error) {
      // SQLite has already rolled back a transaction a full disk or an I/O error ended; the failure is the error's own.
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  state(key: string): string | null {
    return (this.sql('SELECT value FROM meta WHERE key = ?').get(key) as { value?: string } | undefined)?.value ?? null;
  }
  setState(key: string, value: string): void {
    this.sql('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  /** Each file of `agent` as last read: its session and stamp. */
  stamps(agent: string): Map<string, { id: string; stamp: string }> {
    return new Map((this.sql('SELECT path, id, stamp FROM files WHERE agent = ?').all(agent) as Raw[])
      .map(raw => [raw.path as string, { id: raw.id as string, stamp: raw.stamp as string }]));
  }
  private static fileOf(raw: Raw, agent: string): FileRow {
    return { path: raw.path as string, agent, id: raw.id as string, stamp: raw.stamp as string, info: raw.info === null ? null : JSON.parse(raw.info as string) };
  }
  filesOf(agent: string, id: string): FileRow[] {
    return (this.sql('SELECT path, id, stamp, info FROM files WHERE agent = ? AND id = ?').all(agent, id) as Raw[]).map(raw => SessionIndex.fileOf(raw, agent));
  }
  /** The files of `agent` directly in `dir`. */
  filesIn(agent: string, dir: string): FileRow[] {
    return (this.sql('SELECT path, id, stamp, info FROM files INDEXED BY files_dir WHERE agent = ? AND dir = ?').all(agent, dir) as Raw[]).map(raw => SessionIndex.fileOf(raw, agent));
  }
  fileInfo(file: string): unknown {
    const raw = this.sql('SELECT info FROM files WHERE path = ?').get(file) as Raw | undefined;
    return raw?.info ? JSON.parse(raw.info as string) : null;
  }
  /** The Claude sessions whose transcripts say they continued in one of `ids`. */
  continuedInto(ids: string[]): string[] {
    if (!ids.length) return [];
    return (this.sql("SELECT DISTINCT id FROM files INDEXED BY files_cont WHERE agent = 'claude' AND cont IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify(ids)) as Raw[]).map(raw => raw.id as string);
  }
  /** The sessions of `agent` none of whose files names a folder. */
  unplaced(agent: string): string[] {
    return (this.sql("SELECT id FROM files WHERE agent = ? GROUP BY id HAVING COUNT(json_extract(info, '$.folder')) = 0 AND MAX(json_extract(info, '$.listed')) = 1")
      .all(agent) as Raw[]).map(raw => raw.id as string);
  }
  putFile(file: FileRow): void {
    const cont = (file.info as { cont?: unknown } | null)?.cont;
    this.sql(`INSERT INTO files (path, agent, id, stamp, info, dir, cont) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (path) DO UPDATE SET agent = excluded.agent,
      id = excluded.id, stamp = excluded.stamp, info = excluded.info, dir = excluded.dir, cont = excluded.cont`)
      .run(file.path, file.agent, file.id, file.stamp, file.info === null || file.info === undefined ? null : JSON.stringify(file.info), path.dirname(file.path),
        typeof cont === 'string' ? cont : null);
  }
  dropFile(file: string): void { this.sql('DELETE FROM files WHERE path = ?').run(file); }
  dropFiles(agent: string): void { this.sql('DELETE FROM files WHERE agent = ?').run(agent); }

  put(row: IndexRow): void {
    this.sql(`INSERT OR REPLACE INTO sessions (${columns}) VALUES (${columns.split(', ').map(() => '?').join(', ')})`).run(
      row.agent, row.id, row.title, row.folder, row.branch, row.createdAt, row.updatedAt, row.size, row.messages, row.kind, row.archived ? 1 : 0,
      row.parent, row.log, row.model, row.worktree?.main ?? null, row.worktree?.name ?? null, row.real, row.there, row.away ? 1 : 0,
      nameKey(row.title), row.words);
  }
  remove(agent: string, id: string): void { this.sql('DELETE FROM sessions WHERE agent = ? AND id = ?').run(agent, id); }
  /** Every row of `agent` but those in `keep`. */
  removeExcept(agent: string, keep: ReadonlySet<string>): void {
    for (const raw of this.sql('SELECT id FROM sessions WHERE agent = ?').all(agent) as Raw[]) {
      if (!keep.has(raw.id as string)) this.remove(agent, raw.id as string);
    }
  }
  ids(agent: string): Map<string, string> {
    return new Map((this.sql('SELECT id, updated FROM sessions WHERE agent = ?').all(agent) as Raw[]).map(raw => [raw.id as string, raw.updated as string]));
  }
  row(agent: string, id: string): IndexRow | null {
    const raw = this.sql(`SELECT ${columns} FROM sessions WHERE agent = ? AND id = ?`).get(agent, id) as Raw | undefined;
    return raw ? rowOf(raw) : null;
  }
  count(agent: string): number {
    return Number((this.sql('SELECT COUNT(*) AS n FROM sessions WHERE agent = ?').get(agent) as Raw).n);
  }
  /** Each folder of a session in a linked worktree, with that worktree as its rows keep it. */
  linkedFolders(): { folder: string; main: string; name: string }[] {
    return (this.sql('SELECT DISTINCT folder, wt_main, wt_name FROM sessions WHERE wt_main IS NOT NULL AND folder IS NOT NULL').all() as Raw[])
      .map(raw => ({ folder: raw.folder as string, main: raw.wt_main as string, name: (raw.wt_name as string | null) ?? '' }));
  }
  /** Every agent's rows of the sessions in `folder`. */
  rowsIn(folder: string): IndexRow[] {
    return (this.sql(`SELECT ${columns} FROM sessions WHERE folder = ?`).all(folder) as Raw[]).map(rowOf);
  }
  /** Each folder that was not there when its sessions' rows were placed (`away`). */
  awayFolders(): string[] {
    return (this.sql('SELECT DISTINCT folder FROM sessions INDEXED BY sessions_away WHERE away = 1').all() as Raw[]).map(raw => raw.folder as string);
  }
  /** Every agent's rows placed while `folder` was not there. */
  awayIn(folder: string): IndexRow[] {
    return (this.sql(`SELECT ${columns} FROM sessions INDEXED BY sessions_away WHERE away = 1 AND folder = ?`).all(folder) as Raw[]).map(rowOf);
  }

  /** One page of rows, as History shows them (`public/final-sidebar/history.js` `filtered`), with its counts. */
  query(q: ListQuery): ListPage {
    const json = (value: unknown) => JSON.stringify(value);
    // `+`: the agents are most of the rows, so SQLite reads the rows newest first by `updated`, not by agent then sorts.
    const base = '+s.agent IN (SELECT value FROM json_each(?)) AND s.id NOT IN (SELECT value FROM json_each(?))';
    const baseArgs: SQLInputValue[] = [json(q.agents), json(q.held)];
    // A sub-agent whose parent is listed stands under it, unless words are searched.
    const notChild = 'NOT (s.parent IS NOT NULL AND EXISTS (SELECT 1 FROM sessions p WHERE p.agent = s.agent AND p.id = s.parent))';
    const hit: string[] = [];
    const hitArgs: SQLInputValue[] = [];
    q.words.forEach((word, at) => {
      const roots = q.wordRoots[at] ?? [];
      hit.push(roots.length ? `(instr(s.words, ?) > 0 OR ${inProject})` : 'instr(s.words, ?) > 0');
      hitArgs.push(word, ...(roots.length ? [json(roots), json(roots), json(roots)] : []));
    });
    const hits = hit.length ? hit.join(' AND ') : '1';
    const viewed = `s.agent NOT IN (SELECT value FROM json_each(?)) AND (CASE WHEN s.archived = 1 THEN ? = 0 ELSE s.kind NOT IN (SELECT value FROM json_each(?)) END)${
      q.hideEmpty ? " AND NOT ((s.title = '' OR s.size = 0) AND NOT EXISTS (SELECT 1 FROM sessions c WHERE c.agent = s.agent AND c.parent = s.id))" : ''}`;
    const viewedArgs: SQLInputValue[] = [json(q.hiddenAgents), q.hiddenKinds.includes('archived') ? 1 : 0, json(q.hiddenKinds.filter(kind => kind !== 'archived'))];
    const scope = q.scope;
    const [scoped, scopeArgs]: [string, SQLInputValue[]] = scope.kind === 'all' ? ['1', []]
      : scope.kind === 'none' ? ['0', []]
        : scope.kind === 'folder' ? ["(s.folder = ? OR substr(s.folder, 1, length(?) + 1) = ? || '/')", [scope.folder, scope.folder, scope.folder]]
          : [`${inProject} AND NOT ${inProject}`, [json(scope.roots), json(scope.roots), json(scope.roots), json(scope.except), json(scope.except), json(scope.except)]];
    // A word that is a session's whole ID finds it whatever the scope, Show and View options.
    const exact = q.words.length ? 'lower(s.id) IN (SELECT value FROM json_each(?))' : '0';
    const exactArgs: SQLInputValue[] = q.words.length ? [json(q.words)] : [];
    const listed = q.sessions ? `(${q.words.length ? '' : `${notChild} AND `}${viewed} AND ${scoped} AND ${hits})` : '0';
    const listedArgs: SQLInputValue[] = q.sessions ? [...viewedArgs, ...scopeArgs, ...hitArgs] : [];
    const where = `${base} AND (${listed} OR (${exact} AND ${hits}))`;
    const whereArgs = [...baseArgs, ...listedArgs, ...exactArgs, ...hitArgs];
    // Where words or a scope pass few rows, the table is read once and those few sorted (`+` keeps SQLite from walking the
    // `updated` index row by row through all the rest); else the index gives the newest at once.
    const few = q.words.length > 0 || scope.kind !== 'all' ? '+' : '';
    const order = q.sort === 'name' ? 's.name ASC, s.id ASC'
      : q.sort === 'size' ? 'COALESCE(s.size, -1) DESC, s.id ASC'
        : q.sort === 'created' ? 'COALESCE(s.created, s.updated) DESC, s.id ASC' : `${few}s.updated DESC, s.id ASC`;
    const limit = Math.max(1, Math.min(q.limit, 5000));
    const rows = (this.sql(`SELECT ${columns.split(', ').map(name => `s.${name}`).join(', ')} FROM sessions s WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`)
      .all(...whereArgs, limit + 1, Math.max(0, q.offset)) as Raw[]).map(rowOf);
    const next = rows.length > limit ? q.offset + limit : null;
    rows.length = Math.min(rows.length, limit);
    const number = (text: string, args: SQLInputValue[]) => Number((this.sql(text).get(...args) as Raw).n);
    // The counts of a query are kept until the index changes: its next pages, and History asking again, count nothing.
    const { offset: _offset, limit: _limit, ...asked } = q;
    const countKey = `${this.generation}\0${json(asked)}`;
    if (this.counted?.key !== countKey) {
      this.counted = {
        key: countKey,
        count: number(`SELECT COUNT(*) AS n FROM sessions s WHERE ${where}`, whereArgs),
        more: q.sessions && q.words.length && scope.kind !== 'all'
          ? number(`SELECT COUNT(*) AS n FROM sessions s WHERE ${base} AND ${viewed} AND ${hits} AND NOT (${scoped}) AND NOT (${exact})`, [...baseArgs, ...viewedArgs, ...hitArgs, ...scopeArgs, ...exactArgs])
          : 0,
      };
    }
    const { count, more } = this.counted;
    const totalKey = `${this.generation}\0${json(q.agents)}\0${json(q.held)}`;
    if (this.totals?.key !== totalKey) {
      this.totals = {
        key: totalKey,
        total: number(`SELECT COUNT(*) AS n FROM sessions s WHERE ${base} AND ${notChild}`, baseArgs),
        kinds: (this.sql('SELECT DISTINCT kind FROM sessions WHERE agent IN (SELECT value FROM json_each(?))').all(json(q.agents)) as Raw[]).map(raw => raw.kind as string),
      };
    }
    const { total } = this.totals;
    const first = q.offset === 0;
    const held = first && q.held.length
      ? (this.sql(`SELECT ${columns} FROM sessions WHERE agent IN (SELECT value FROM json_each(?)) AND id IN (SELECT value FROM json_each(?))`).all(json(q.agents), json(q.held)) as Raw[]).map(rowOf)
      : [];
    const kinds = first ? this.totals.kinds : [];
    const parents = [...rows, ...held];
    const children = parents.length
      ? (this.sql(`SELECT ${columns} FROM sessions INDEXED BY sessions_parent WHERE agent IN (SELECT value FROM json_each(?)) AND parent IN (SELECT value FROM json_each(?))`).all(json(q.agents), json(parents.map(row => row.id))) as Raw[])
        .map(rowOf).filter(child => parents.some(parent => parent.agent === child.agent && parent.id === child.parent))
      : [];
    return { rows, next, count, more, total, held, kinds, children };
  }
}
