// Lists and reads external CLI projects and sessions for import and History: the Codex app's projects, the folders where
// the user's Claude Code sessions and Codex threads ran, every session of each CLI for History, and a session's earlier
// messages and tool calls. Uses only each CLI's own APIs or read-only native stores: the Claude Agent SDK's session
// functions, a pooled idle-reaped `codex app-server` (`withCodex`), and Antigravity's read-only SQLite summary DB and
// transcripts. Sessions are deleted or archived only through their CLI's own API, at the user's request.
// This module runs in a warm, idle-reaped multiplexed child of the engine (`CALLS`, at the end).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import type { SessionMessage } from '@anthropic-ai/claude-agent-sdk';
import { antigravityTranscriptPath, forkAcpSession, listAcpSessions, readAcpSession, readAntigravityTranscript } from './acp.ts';
import { findCommand, resolveBinary, NATIVE_NAMES as NAMES } from './binaries.ts';
import { CodexClient, forkThread } from './codex.ts';
import { PolyError, type Agent, type CliSession, type ErrorCode, type FileChange, type ImportSources, type StepKind } from './contract.ts';
import type { CodexMemories, CodexMemoriesInput, FolderTrust, Plugin } from './contract.ts';
import type { IntegrationInput } from './final-machines/integrations.ts';
import { isLinkedWorktreeAsync, readHead, treeName, treeOf } from './worktree.ts';
import { claudeHome, codexHome, refusedPaths } from '../server/explorer.ts';
import { recordStamp } from './log.ts';
import { claudeRecords, claudeText, codexRecords, threadItems, type CodexItem, type SessionRecord } from './session-records.ts';
export type { SessionRecord } from './session-records.ts';

export interface AcpLaunch { bin: string; args: string[] }

// ACP binaries that validly initialized without `sessionCapabilities.list` + load/resume (skipped until `fresh: true`),
// plus a 60 s negative cache for failed initializations or list errors so broken/unconfigured CLIs are not re-spawned on
// every History open without permanently hiding newly configured ones.
const ACP_FAIL_CACHE_MS = 60_000;
const acpUnsupportedList = new Set<string>();
const acpFailedList = new Map<string, { until: number; error: Error | null }>();
const acpCacheKey = (agent: Agent, acp: AcpLaunch) => `${agent}\0${acp.bin}\0${acp.args.join('\0')}`;

// Fork a native Claude, Codex, or ACP session in place. A Codex thread is forked by an app-server of its own, not the
// pooled one, on the provider it runs on (`forkThread`). For ACP agents, returns the new session id when
// `sessionCapabilities.fork` is advertised, or null when the agent does not expose native forking.
async function forkNative(
  agent: string, session: string, folder: string, target: string, anchor?: string, modelProvider: string | null = null, acp?: AcpLaunch | null,
): Promise<string | null> {
  if (agent === 'claude') {
    const sdk = await import('@anthropic-ai/claude-agent-sdk');
    // Under the folder the transcript is kept in, which need not be the chat's now (`claudeTranscript`): the SDK's fork
    // looks only under the folder it is given and throws "Session … not found in project directory" otherwise.
    const { dir } = await claudeTranscript(session, folder);
    return (await sdk.forkSession(session, { ...(dir !== null ? { dir } : {}), ...(anchor ? { upToMessageId: anchor } : {}) })).sessionId;
  }
  if (agent === 'codex') return forkThread(session, target, anchor, modelProvider);
  if (!acp?.bin) return null;
  const result = await forkAcpSession(agent, acp.bin, acp.args, session, target);
  return result.supported ? result.sessionId : null;
}
const DAY_MS = 86_400_000;

/**
 * Metadata for a folder as History and Recent folders use it: its real path (null if missing), directory identity (`key`,
 * by device and inode; null if not a directory), whether it is a linked Git worktree of another folder, and its Git
 * working tree info (root, main checkout, and display name `treeName`) read from Git's files. Each folder in a listing is
 * inspected once concurrently (`looks`) so slow storage does not accumulate serially. CLI session stores are skipped
 * (`refusedPaths`).
 */
interface Look { real: string | null; key: string | null; linked: boolean; main: string | null; tree: { top: string; main: string; linked: boolean; name: string } | null }
async function look(folder: string): Promise<Look> {
  const real = await fs.promises.realpath(folder).catch(() => null);
  if (!real || refusedPaths([real]).length) return { real, key: null, linked: false, main: null, tree: null };
  const [stat, linked] = await Promise.all([fs.promises.stat(folder).catch(() => null), isLinkedWorktreeAsync(folder)]);
  const found = stat?.isDirectory() ? treeOf(real) : null;
  const tree = found ? { top: found.top, main: found.main, linked: found.linked, name: treeName({ top: found.top, branch: readHead(found.top)?.branch ?? null }) } : null;
  // `main`: for a folder in a linked worktree, its main checkout's top folder, whose project holds it.
  return { real, key: stat?.isDirectory() ? `${stat.dev}:${stat.ino}` : null, linked, main: tree?.linked ? tree.main : null, tree };
}
const looks = async (folders: string[]): Promise<Record<string, Look>> => Object.fromEntries(await Promise.all(
  [...new Set(folders)].filter(folder => path.isAbsolute(folder) && !refusedPaths([folder]).length).map(async folder => [folder, await look(folder)])));

/**
 * A Codex thread as `thread/list` and `thread/read` give it (`v2/thread.rs`, `v2/thread_data.rs`);
 * `createdAt` and `updatedAt` in seconds.
 */
interface CodexThread {
  id: string; cwd?: string; name?: string | null; preview?: string; createdAt?: number; updatedAt?: number; gitInfo?: { branch?: string | null } | null;
  /** Its origin (`SessionSource`: `cli`, `vscode`, `exec`, `appServer`, `{ custom }`, `{ subAgent }`), originator,
   *  sub-agent parent, rollout path, and model. */
  source?: unknown; originator?: string | null; parentThreadId?: string | null; path?: string | null; model?: string | null;
  turns?: { startedAt?: number | null; completedAt?: number | null; items?: CodexItem[] }[];
}

const iso = (ms: number | null | undefined): string | null => (typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : null);
const isDirectory = (folder: string) => fs.promises.stat(folder).then(stat => stat.isDirectory(), () => false);

const CODEX_IDLE_MS = 60_000;
interface PooledCodex {
  bin: string;
  client: CodexClient;
  ready: Promise<void>;
  active: number;
  timer: NodeJS.Timeout | null;
}
const codexPool = new Map<string, PooledCodex>();
let shuttingDown = false;

/**
 * Pooled, idle-reaped `codex app-server` keyed by binary path. Every Codex RPC in `importer.ts` and
 * `integrations.ts` passes `cwd` / `cwds` explicitly, so one isolated app-server per binary serves concurrent
 * JSON-RPC requests across folders, reaps after 60 s idle, and recreates automatically if it closes or errors.
 */
async function useCodex<T>(bin: string, call: (client: CodexClient) => Promise<T>): Promise<T> {
  if (shuttingDown) throw new PolyError('unavailable', 'Poly is stopping.');
  let entry = codexPool.get(bin);
  if (!entry || entry.client.closed) {
    if (entry) {
      if (entry.timer) clearTimeout(entry.timer);
      codexPool.delete(bin);
    }
    const client = new CodexClient({ bin, cwd: os.homedir(), isolated: true });
    client.setMaxListeners(64);
    const created: PooledCodex = { bin, client, ready: client.initialize(), active: 0, timer: null };
    const evict = () => {
      if (codexPool.get(bin) === created) {
        if (created.timer) { clearTimeout(created.timer); created.timer = null; }
        codexPool.delete(bin);
      }
    };
    client.once('closed', evict);
    created.ready.catch(() => { evict(); client.close(); });
    codexPool.set(bin, created);
    entry = created;
  }
  entry.active += 1;
  if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
  try {
    await entry.ready;
    return await call(entry.client);
  } finally {
    entry.active = Math.max(0, entry.active - 1);
    if (entry.active === 0 && !entry.client.closed && codexPool.get(bin) === entry && !shuttingDown) {
      const target = entry;
      target.timer = setTimeout(() => {
        target.timer = null;
        if (target.active === 0 && codexPool.get(bin) === target) {
          codexPool.delete(bin);
          target.client.close();
        }
      }, CODEX_IDLE_MS);
      target.timer.unref?.();
    }
  }
}

async function closeCodexPoolAsync(timeoutMs = 1500): Promise<void> {
  const entries = [...codexPool.values()];
  codexPool.clear();
  if (!entries.length) return;
  const exits = entries.map(entry => {
    if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
    if (entry.client.closed || entry.client.child.exitCode !== null || entry.client.child.signalCode !== null) return Promise.resolve();
    return new Promise<void>(resolve => {
      const done = () => resolve();
      entry.client.child.once('exit', done);
      entry.client.child.once('close', done);
      entry.client.close();
    });
  });
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.all(exits),
    new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); timer.unref?.(); }),
  ]);
  if (timer) clearTimeout(timer);
  for (const entry of entries) {
    if (entry.client.child.exitCode === null && entry.client.child.signalCode === null) {
      try { entry.client.child.kill('SIGKILL'); } catch { /* Already gone. */ }
    }
  }
}

/**
 * A call through the reader worker's pooled isolated `codex app-server`; null where Codex is not installed, which a
 * terminal without Codex would show too. It runs no turn, so it starts isolated, as Poly's probes do (`src/providers.ts`).
 */
async function withCodex<T>(_cwd: string, call: (client: CodexClient) => Promise<T>, bin = resolveBinary('codex')): Promise<T | null> {
  if (!bin) return null;
  return useCodex(bin, call);
}

/**
 * Threads as Codex's own resume picker reads them: newest first, every page, from its state database, and with a full
 * scan only where that lists nothing or fails (`tui/src/resume_picker.rs:645-649`, `:1863-1864` at `rust-v0.167.0`).
 */
async function codexThreads(client: CodexClient, filter: Record<string, unknown>, archived = false): Promise<CodexThread[]> {
  const read = async (stateDbOnly: boolean) => {
    const found: CodexThread[] = [];
    let cursor: string | null | undefined;
    do {
      const page = await client.request<{ data: CodexThread[]; nextCursor?: string | null }>('thread/list', {
        ...filter, limit: 100, sortKey: 'updated_at', archived,
        ...(stateDbOnly ? { useStateDbOnly: true } : {}), ...(cursor ? { cursor } : {}),
      });
      found.push(...page.data);
      cursor = page.nextCursor;
    } while (cursor);
    return found;
  };
  const fromDb = await read(true).catch(() => []);
  return fromDb.length ? fromDb : read(false);
}

const notInstalled = (agent: 'claude' | 'codex') =>
  new PolyError('not-installed', `${NAMES[agent]}'s CLI was not found. Install it, or set POLY_${agent.toUpperCase()}_BIN to its path.`);

/**
 * Sources offered for project import, in two groups (each readable independently via `from` so one can load or fail
 * without blocking the other). `codex`: the Codex app's own projects via `project/list`, preserving each project's name
 * and folder order (first folder as primary). `recent`: folders where the user's interactive Claude Code sessions and
 * Codex threads ran (newest first, with session counts and last-used timestamps; Git repositories with at least three
 * sessions used in the last 30 days are pre-checked). Excludes temporary folders, Poly's `dataDir`, and refused paths
 * (`refusedPaths`). Linked Git worktrees are folded into their main checkout, and duplicate paths pointing to the same
 * directory are merged under the most recently used path. Missing folders are omitted. Each CLI is read independently so
 * one failure is reported in `failed` without dropping the other's results. With `codex`, also reads the Codex app's
 * remote machine projects (`codexRemoteProjects`).
 */
/** A project the Codex app keeps for another machine: its remote folder, display name, SSH alias (`host`), and machine label. */
export interface CodexRemoteProject { host: string; machine: string; path: string; name: string }
/**
 * Reads the Codex app's remote machine projects from `$CODEX_HOME/.codex-global-state.json` (`remote-projects` and
 * `codex-managed-remote-connections`, falling back to the alias in `remote-ssh-discovered:<alias>`), since Codex's
 * app-server has no RPC returning them. Reads only those two keys; returns an empty list if the file does not exist, or
 * records the error in `failed` if the file exists but cannot be read.
 */
function codexRemoteProjects(failed: ImportSources['failed']): CodexRemoteProject[] {
  const file = path.join(codexHome(), '.codex-global-state.json');
  const unread = (reason: string) => { failed.push({ agent: 'codex', code: 'failed', message: `The Codex app's projects on other machines could not be read from ${file}: ${reason}` }); return []; };
  let state: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return unread('it holds no object.');
    state = value as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    return unread((error as Error).message || String(error));
  }
  const hosts = new Map<string, { alias: string; name: string }>();
  for (const host of Array.isArray(state['codex-managed-remote-connections']) ? state['codex-managed-remote-connections'] as Record<string, unknown>[] : []) {
    if (typeof host?.hostId === 'string' && typeof host.alias === 'string') hosts.set(host.hostId, { alias: host.alias, name: typeof host.displayName === 'string' ? host.displayName : host.alias });
  }
  return (Array.isArray(state['remote-projects']) ? state['remote-projects'] as Record<string, unknown>[] : []).flatMap(project => {
    if (typeof project?.hostId !== 'string' || typeof project.remotePath !== 'string' || !project.remotePath.startsWith('/')) return [];
    const host = hosts.get(project.hostId) ?? (/^remote-ssh-[a-z]+:(.+)$/.exec(project.hostId) ? { alias: project.hostId.replace(/^remote-ssh-[a-z]+:/, ''), name: project.hostId.replace(/^remote-ssh-[a-z]+:/, '') } : null);
    if (!host) return [];
    const name = typeof project.label === 'string' && project.label ? project.label : project.remotePath.split('/').filter(Boolean).pop() ?? project.remotePath;
    return [{ host: host.alias, machine: host.name, path: project.remotePath, name }];
  });
}

export async function importSources(from?: 'codex' | 'recent', dataDir?: string): Promise<ImportSources & { remoteProjects: CodexRemoteProject[] }> {
  const failed: ImportSources['failed'] = [];
  const attempt = async <T>(agent: 'claude' | 'codex', read: () => Promise<T | null>): Promise<T | null> => {
    try {
      const result = await read();
      if (result === null) throw notInstalled(agent);
      return result;
    } catch (error) {
      const code = error instanceof PolyError && error.code === 'not-installed' ? 'not-installed' : 'failed';
      failed.push({ agent, code, message: (error as Error).message || String(error) });
      return null;
    }
  };
  const projectsOf = async (): Promise<ImportSources['codexProjects']> => {
    const projects = await attempt('codex', () => withCodex(os.homedir(), async client => {
      const found: { id?: string; name: string; roots: { path: string }[] }[] = [];
      let cursor: string | null | undefined;
      do {
        const page = await client.request<{ data: typeof found; nextCursor?: string | null }>('project/list', { limit: 100, ...(cursor ? { cursor } : {}) });
        found.push(...page.data);
        cursor = page.nextCursor;
      } while (cursor);
      return found;
    }));
    // Preserve every Codex project by its id and root order (first root as primary), keeping missing roots in `missing`
    // rather than dropping them.
    return Promise.all((projects ?? []).filter(project => Array.isArray(project.roots) && project.roots.length).map(async project => {
      const folders = project.roots.map(root => root?.path).filter((folder): folder is string => typeof folder === 'string' && path.isAbsolute(folder));
      const there = await Promise.all(folders.map(isDirectory));
      return { id: typeof project.id === 'string' ? project.id : null, path: folders[0], name: project.name, folders, missing: folders.filter((_, index) => !there[index]) };
    })).then(rows => rows.filter(row => row.path));
  };
  const foldersOf = async (): Promise<ImportSources['folders']> => {
    const [claude, codex] = await Promise.all([
      attempt('claude', async () => {
        if (!resolveBinary('claude')) return null;
        return (await import('@anthropic-ai/claude-agent-sdk')).listSessions({ includeProgrammatic: false });
      }),
      // The kinds of session and every provider, as `codex resume` lists them (`tui/src/resume_picker.rs:624`).
      attempt('codex', () => withCodex(os.homedir(), client => codexThreads(client, { modelProviders: [] }))),
    ]);
    const now = Date.now();
    const ran = new Map<string, { sessions: number; last: number }>();
    const count = (folder: string | undefined, at: number) => {
      if (!folder || !path.isAbsolute(folder)) return;
      const known = ran.get(folder) ?? { sessions: 0, last: 0 };
      ran.set(folder, { sessions: known.sessions + 1, last: Math.max(known.last, at) });
    };
    for (const session of claude ?? []) count(session.cwd, session.lastModified);
    for (const thread of codex ?? []) count(thread.cwd, (thread.updatedAt ?? 0) * 1000);
    // The temporary folder, by its name and its real path (a CLI records the real one), and Poly's data folder.
    let temporary = os.tmpdir();
    try { temporary = fs.realpathSync(temporary); } catch { /* As it is named. */ }
    const parents = [...new Set([os.tmpdir(), temporary, '/tmp', '/private/tmp'].map(folder => path.resolve(folder))), ...(dataDir ? [dataDir] : [])];
    const offered = (folder: string) => !refusedPaths([folder]).length
      && !parents.some(parent => folder === parent || folder.startsWith(`${parent}${path.sep}`));
    // Each folder offered by its path is looked at, and counts toward the row of the directory it is.
    const seen = await looks([...ran.keys()].filter(offered));
    // Count a linked worktree's sessions toward its main checkout when that checkout exists and is offered.
    const mains = await looks([...new Set(Object.values(seen).flatMap(at => (at.linked && at.main && offered(at.main) ? [at.main] : [])))]);
    const rows = new Map<string, { path: string; sessions: number; last: number }>();
    for (const [given, count] of ran) {
      const there = seen[given];
      const folder = there?.linked && there.main && mains[there.main] ? there.main : given;
      const at = folder === given ? there : mains[folder];
      if (!at?.real || !at.key || at.linked || (at.real !== folder && !offered(at.real))) continue;
      const row = rows.get(at.key);
      if (!row) rows.set(at.key, { path: folder, ...count });
      else rows.set(at.key, { path: count.last > row.last ? folder : row.path, sessions: row.sessions + count.sessions, last: Math.max(row.last, count.last) });
    }
    const repository = (folder: string) => fs.promises.access(path.join(folder, '.git')).then(() => true, () => false);
    return Promise.all([...rows.values()].sort((a, b) => b.last - a.last).map(async row => ({
      path: row.path,
      sessions: row.sessions,
      lastUsed: iso(row.last) ?? new Date(0).toISOString(),
      ticked: row.sessions >= 3 && row.last >= now - 30 * DAY_MS && row.last <= now && await repository(row.path),
    })));
  };
  const [codexProjects, folders] = await Promise.all([
    from === 'recent' ? [] : projectsOf(),
    from === 'codex' ? [] : foldersOf(),
  ]);
  return { codexProjects, folders, failed, remoteProjects: from === 'recent' ? [] : codexRemoteProjects(failed) };
}

/** What started a session, shown as its label and used for filtering: Claude Code terminal or programmatic (`-p`, Agent
 *  SDK, Poly), and Codex terminal, IDE, `codex exec`, Codex app, sub-agent, or other. */
export type SessionKind = 'terminal' | 'script' | 'exec' | 'app' | 'ide' | 'subagent' | 'other';
/**
 * A session as History lists it: `size` (transcript/rollout bytes), `messages` (null if unread), `archived` (for Codex),
 * `parent` (a Codex sub-agent's parent thread), `log` (the session's file for Open Log / Reveal Log), `model` (when
 * provided), and `worktree` (main checkout and display name when its folder is a linked worktree).
 */
export interface ListedSession extends CliSession {
  size: number | null; messages: number | null; kind: SessionKind; archived: boolean; parent: string | null; log: string | null;
  model: string | null; worktree: { main: string; name: string } | null;
}

/** Where Claude Code keeps a session's transcript, `<home>/projects/<folder>/<id>.jsonl`, the folder named as Claude Code
 *  names it (every character but a letter or digit made `-`, a name over 200 cut with its hash after it, `sdk.mjs` `ju`):
 *  the folder found by its name, a long one by the start of it; null where none is there. Nothing in it is opened. */
function claudeLog(folder: string, id: string, folders: string[] | null): string | null {
  const name = folder.replace(/[^a-zA-Z0-9]/g, '-');
  const root = path.join(claudeHome(), 'projects');
  const dir = name.length <= 200 ? name : (folders ?? []).find(entry => entry.startsWith(`${name.slice(0, 200)}-`));
  return dir ? path.join(root, dir, `${id}.jsonl`) : null;
}

// What Claude's own listing reads of a transcript (`sdk.mjs` `Gi`, `En`): its first 64 KiB, and its last 64 KiB.
const CLAUDE_HEAD = 65_536;
// How far into a transcript History looks for its folder where Claude's listing found none.
const CLAUDE_CWD_SCAN = 1_048_576;
// A session ID as Claude's listing takes one from a transcript's name (`sdk.mjs` `Ve`).
const CLAUDE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The entry points of a session started by the Agent SDK or `-p` (`sdk.mjs` `tRe`).
const CLAUDE_SCRIPTED = new Set(['sdk-cli', 'sdk-ts', 'sdk-py']);

/** A string value as Claude's listing unescapes one (`sdk.mjs` `EL`). */
const claudeUnescaped = (text: string): string => {
  if (!text.includes('\\')) return text;
  try { return JSON.parse(`"${text}"`) as string; } catch { return text; }
};
/** The string value of `key` at its first place in `text`, found as Claude's listing finds it, unparsed (`sdk.mjs` `tl`). */
function claudeFirst(text: string, key: string): string | undefined {
  for (const pattern of [`"${key}":"`, `"${key}": "`]) {
    const at = text.indexOf(pattern);
    if (at < 0) continue;
    const start = at + pattern.length;
    for (let end = start; end < text.length; end++) {
      if (text[end] === '\\') { end++; continue; }
      if (text[end] === '"') return claudeUnescaped(text.slice(start, end));
    }
  }
  return undefined;
}
/** The string value of `key` at its last place in `text`, as Claude's listing finds it (`sdk.mjs` `Qt`). */
function claudeLast(text: string, key: string): string | undefined {
  let found: string | undefined;
  let best = -1;
  for (const pattern of [`"${key}":"`, `"${key}": "`]) {
    for (let from = 0; ;) {
      const at = text.indexOf(pattern, from);
      if (at < 0) break;
      const start = at + pattern.length;
      let end = start;
      while (end < text.length) {
        if (text[end] === '\\') { end += 2; continue; }
        if (text[end] === '"') {
          if (at > best) { found = claudeUnescaped(text.slice(start, end)); best = at; }
          break;
        }
        end++;
      }
      from = end + 1;
    }
  }
  return found;
}

/**
 * Whether a transcript is a programmatic session's, decided as Claude's listing decides it to leave one out without
 * `includeProgrammatic` (`sdk.mjs` `SL`, from `oF`): its entry point, first in its first 64 KiB else last in its last
 * 64 KiB, the Agent SDK's or `-p`'s; or a daemon's `sessionKind` on its first entry with a `"parentUuid":`. Null where
 * the file cannot be read or is empty (which that listing leaves out too).
 */
async function claudeScripted(file: string): Promise<boolean | null> {
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(file, 'r');
    const buffer = Buffer.allocUnsafe(CLAUDE_HEAD);
    const { bytesRead } = await handle.read(buffer, 0, CLAUDE_HEAD, 0);
    if (bytesRead === 0) return null;
    const head = buffer.toString('utf8', 0, bytesRead);
    let entry = claudeFirst(head, 'entrypoint');
    if (entry === undefined) {
      const { size } = await handle.stat();
      const tail = size > CLAUDE_HEAD ? buffer.toString('utf8', 0, (await handle.read(buffer, 0, CLAUDE_HEAD, size - CLAUDE_HEAD)).bytesRead) : head;
      entry = claudeLast(tail, 'entrypoint');
    }
    if (entry && CLAUDE_SCRIPTED.has(entry)) return true;
    // The first line holding "parentUuid": (that listing's `head.split('\n').find(…) ?? head`), cut out unsplit.
    const at = head.indexOf('"parentUuid":');
    const end = at < 0 ? -1 : head.indexOf('\n', at);
    const kind = claudeFirst(at < 0 ? head : head.slice(head.lastIndexOf('\n', at) + 1, end < 0 ? head.length : end), 'sessionKind');
    return kind === 'daemon' || kind === 'daemon-worker';
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** A transcript's first absolute `cwd`, read entry by entry through its first 1 MiB; null for none there. */
async function claudeFirstCwd(file: string): Promise<string | null> {
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(file, 'r');
    const buffer = Buffer.allocUnsafe(CLAUDE_CWD_SCAN);
    let filled = 0;
    while (filled < CLAUDE_CWD_SCAN) {
      const { bytesRead } = await handle.read(buffer, filled, CLAUDE_CWD_SCAN - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    for (const line of buffer.toString('utf8', 0, filled).split('\n')) {
      if (!line.includes('"cwd":')) continue;
      try {
        const cwd = (JSON.parse(line) as { cwd?: unknown } | null)?.cwd;
        if (typeof cwd === 'string' && path.isAbsolute(cwd)) return cwd;
      } catch { /* An entry cut at 1 MiB, or not JSON. */ }
    }
    return null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Whether `dir`, a folder of Claude's projects folder, is the one Claude Code names for `folder` (`claudeLog`). */
function claudeDirOf(folder: string, dir: string): boolean {
  const name = folder.replace(/[^a-zA-Z0-9]/g, '-');
  return name.length <= 200 ? dir === name : dir.startsWith(`${name.slice(0, 200)}-`);
}

/**
 * Every transcript in Claude's projects folder by its session ID (`<projects>/<dir>/<id>.jsonl`, where Claude's listing
 * finds them, `sdk.mjs` `Bve`, `cg`), with the names in that folder (for `claudeLog`). History's listing and the lookup of
 * one session's transcript (`claudeTranscript`) both find transcripts by this.
 */
async function claudeFiles(root: string): Promise<{ names: string[] | null; files: Map<string, string[]> }> {
  const files = new Map<string, string[]>();
  const entries = await fs.promises.readdir(root, { withFileTypes: true }).catch(() => null);
  if (!entries) return { names: null, files };
  const dirs = entries.filter(entry => entry.isDirectory()).map(entry => entry.name);
  for (let at = 0; at < dirs.length; at += 64) {
    await Promise.all(dirs.slice(at, at + 64).map(async dir => {
      for (const name of await fs.promises.readdir(path.join(root, dir)).catch(() => [] as string[])) {
        const id = name.endsWith('.jsonl') ? name.slice(0, -6) : '';
        if (!CLAUDE_ID.test(id)) continue;
        const list = files.get(id);
        if (list) list.push(path.join(root, dir, name));
        else files.set(id, [path.join(root, dir, name)]);
      }
    }));
  }
  return { names: entries.map(entry => entry.name), files };
}

/**
 * Every transcript by its session ID and the projects folder's names (`claudeFiles`), with each transcript's kind:
 * `script` where every transcript of its ID is a programmatic session's (`claudeScripted`), else `terminal`, as Claude's
 * listing without `includeProgrammatic` keeps a session any of whose transcripts is not.
 */
async function claudeTranscripts(root: string): Promise<{ names: string[] | null; files: Map<string, string[]>; kinds: Map<string, SessionKind> }> {
  const { names, files } = await claudeFiles(root);
  const kinds = new Map<string, SessionKind>();
  const ids = [...files.keys()];
  for (let at = 0; at < ids.length; at += 64) {
    await Promise.all(ids.slice(at, at + 64).map(async id => {
      const scripted = await Promise.all((files.get(id) ?? []).map(claudeScripted));
      kinds.set(id, scripted.includes(true) && !scripted.includes(false) ? 'script' : 'terminal');
    }));
  }
  return { names, files, kinds };
}

/** Maps a Codex thread's `SessionSource` and `originator` ("Codex Desktop") to a `SessionKind`. */
function codexKind(thread: CodexThread): SessionKind {
  const source = thread.source;
  if (source && typeof source === 'object') return 'subAgent' in source ? 'subagent' : 'script';
  if (thread.originator === 'Codex Desktop') return 'app';
  return source === 'cli' ? 'terminal' : source === 'vscode' ? 'ide' : source === 'exec' ? 'exec' : source === 'appServer' ? 'script' : 'other';
}
// Every origin Codex lists (`v2/thread.rs`, `ThreadSourceKind`): with none named, `thread/list` gives only `cli` and `vscode`.
const CODEX_KINDS = ['cli', 'vscode', 'exec', 'appServer', 'subAgent', 'subAgentReview', 'subAgentCompact', 'subAgentThreadSpawn', 'subAgentOther', 'unknown'];

const antigravitySummaryDb = () => path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversation_summaries.db');

function parseAgyWorkspace(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  let candidates: unknown[];
  try {
    const parsed: unknown = JSON.parse(raw);
    candidates = Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    candidates = [raw];
  }
  for (const item of candidates) {
    if (typeof item !== 'string' || !item.trim()) continue;
    const trimmed = item.trim();
    if (trimmed.startsWith('file://')) {
      try {
        const local = fileURLToPath(trimmed);
        if (path.isAbsolute(local)) return local;
      } catch { /* Try next URI. */ }
    } else if (path.isAbsolute(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

function parseAgyTime(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('0001-')) return null;
  const normalized = trimmed.includes('T') ? trimmed : trimmed.replace(' ', 'T');
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
}

function readAntigravityTitle(id: string): string | null {
  const dbPath = antigravitySummaryDb();
  if (!fs.existsSync(dbPath)) return null;
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare('SELECT title, preview FROM conversation_summaries WHERE conversation_id = ?').get(id) as
      { title?: unknown; preview?: unknown } | undefined;
    if (!row) return null;
    const title = typeof row.title === 'string' && row.title.trim() ? row.title.trim() : '';
    const preview = typeof row.preview === 'string' && row.preview.trim() ? row.preview.trim() : '';
    return title || preview || null;
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* Ignore close errors. */ }
  }
}

/**
 * Lists every session of one CLI on this machine, newest first, with its folder (`cwd`), branch, and History metadata
 * (`ListedSession`): Claude's `listSessions` with `includeProgrammatic`, once, programmatic sessions labeled `script`
 * (`claudeTranscripts`), a session whose folder it did not find kept with the folder its transcript or a sibling names,
 * or with none (`folder` null); Codex's `thread/list` across all providers, origins, live and archived threads via the
 * pooled app-server (`withCodex`); Antigravity's read-only `conversation_summaries.db` (top-level conversations).
 * Other sessions without an absolute folder are skipped. An uninstalled CLI returns []; read errors throw in the CLI's
 * words.
 */
export async function listAllSessions(agent: Agent, options: { fresh?: boolean; acp?: AcpLaunch | null } = {}): Promise<ListedSession[]> {
  const newest = <T extends CliSession>(sessions: T[]) => sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const placed = (folder: string | undefined | null): folder is string => typeof folder === 'string' && path.isAbsolute(folder);
  const tree = new Map<string, ListedSession['worktree']>();
  const worktreeOf = (folder: string): ListedSession['worktree'] => {
    if (!tree.has(folder)) {
      const found = treeOf(folder);
      tree.set(folder, found?.linked ? { main: found.main, name: treeName({ top: found.top, branch: readHead(found.top)?.branch ?? null }) } : null);
    }
    return tree.get(folder) ?? null;
  };
  if (agent !== 'claude' && agent !== 'codex' && agent !== 'antigravity') {
    const acp = options.acp;
    if (!acp?.bin) return [];
    const key = acpCacheKey(agent, acp);
    if (!options.fresh) {
      if (acpUnsupportedList.has(key)) return [];
      const cachedFailure = acpFailedList.get(key);
      if (cachedFailure) {
        if (Date.now() < cachedFailure.until) {
          if (cachedFailure.error) throw cachedFailure.error;
          return [];
        }
        acpFailedList.delete(key);
      }
    }
    let listed: Awaited<ReturnType<typeof listAcpSessions>>;
    try {
      listed = await listAcpSessions(agent, acp.bin, acp.args);
    } catch (error) {
      const failureError = error instanceof Error ? error : new Error(String(error));
      acpFailedList.set(key, { until: Date.now() + ACP_FAIL_CACHE_MS, error: failureError });
      throw failureError;
    }
    if (!listed.supported) {
      if (listed.initFailed) {
        acpUnsupportedList.delete(key);
        acpFailedList.set(key, { until: Date.now() + ACP_FAIL_CACHE_MS, error: null });
      } else {
        acpFailedList.delete(key);
        acpUnsupportedList.add(key);
      }
      return [];
    }
    acpUnsupportedList.delete(key);
    acpFailedList.delete(key);
    const mapped = listed.sessions
      .filter(session => placed(session.folder))
      .map((session): ListedSession => ({
        agent,
        id: session.id,
        title: session.title,
        folder: session.folder,
        branch: null,
        createdAt: null,
        updatedAt: session.updatedAt,
        size: null,
        messages: null,
        kind: 'terminal',
        archived: false,
        parent: null,
        log: null,
        model: null,
        worktree: worktreeOf(session.folder),
      }));
    // Preserve native order for undated sessions (e.g. `dsh` returns newest-first without timestamps); sort dated ones descending.
    return mapped.some(session => Boolean(session.updatedAt)) ? newest(mapped) : mapped;
  }
  if (agent === 'antigravity') {
    const dbPath = antigravitySummaryDb();
    if (!fs.existsSync(dbPath)) return [];
    interface AgySummaryRow {
      conversation_id?: unknown;
      title?: unknown;
      preview?: unknown;
      step_count?: unknown;
      last_modified_time?: unknown;
      workspace_uris?: unknown;
      app_data_dir?: unknown;
    }
    let rows: AgySummaryRow[] = [];
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      rows = db.prepare(
        "SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, app_data_dir FROM conversation_summaries WHERE nesting_depth = 0 AND (parent_conversation_id = '' OR parent_conversation_id IS NULL)",
      ).all() as AgySummaryRow[];
    } catch (error) {
      const message = (error as Error)?.message || '';
      if (/no such table|unable to open|ENOENT/i.test(message)) return [];
      throw error;
    } finally {
      try { db?.close(); } catch { /* Ignore close errors. */ }
    }
    const entries = rows.flatMap(row => {
      const id = typeof row.conversation_id === 'string' ? row.conversation_id.trim() : '';
      const folder = parseAgyWorkspace(row.workspace_uris);
      if (!id || !placed(folder)) return [];
      return [{ row, id, folder, transcript: antigravityTranscriptPath(id, typeof row.app_data_dir === 'string' ? row.app_data_dir : null) }];
    });
    const stats = new Map<string, fs.Stats | null>();
    const paths = [...new Set(entries.map(entry => entry.transcript).filter((file): file is string => file !== null))];
    for (let at = 0; at < paths.length; at += 64) {
      await Promise.all(paths.slice(at, at + 64).map(async file => stats.set(file, await fs.promises.stat(file).catch(() => null))));
    }
    return newest(entries.map(({ row, id, folder, transcript }): ListedSession => {
      const stat = transcript ? stats.get(transcript) ?? null : null;
      const title = (typeof row.title === 'string' && row.title.trim()) ? row.title.trim()
        : (typeof row.preview === 'string' ? row.preview.trim() : '');
      const updatedAt = parseAgyTime(row.last_modified_time) ?? (stat ? iso(stat.mtimeMs) : null) ?? new Date(0).toISOString();
      const createdAt = stat ? iso(stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs) : null;
      return {
        agent: 'antigravity' as CliSession['agent'],
        id,
        title,
        folder,
        branch: null,
        createdAt,
        updatedAt,
        size: stat ? stat.size : null,
        messages: typeof row.step_count === 'number' ? row.step_count : null,
        kind: row.app_data_dir === 'antigravity' ? 'ide' : 'terminal',
        archived: false,
        parent: null,
        log: stat && transcript ? transcript : null,
        model: null,
        worktree: worktreeOf(folder),
      };
    }));
  }
  if (agent === 'claude') {
    if (!resolveBinary('claude')) return [];
    const sdk = await import('@anthropic-ai/claude-agent-sdk');
    // One listing with every session; which are the terminal's ("IDE session pickers pass `false` for parity with
    // terminal `/resume`", `sdk.d.ts`) read from each transcript's head as that listing would (`claudeTranscripts`).
    const [every, { names, files, kinds }] = await Promise.all([sdk.listSessions({ includeProgrammatic: true }), claudeTranscripts(path.join(claudeHome(), 'projects'))]);
    // A session whose folder Claude's listing did not find (its first `cwd` past the 64 KiB it reads): the first `cwd` in
    // its transcript's first 1 MiB, else the folder every other session in its projects folder names, where Claude Code
    // names that projects folder for it, else none (History's "Folder unknown"). Claude Code's name for a folder maps
    // every character but letters and digits to `-`, so `foo_bar`, `foo-bar` and `foo.bar` share one: where the sessions
    // there name more than one folder, which is this one's is not known (`null` below).
    const found = new Map<string, { folder: string | null; log: string | null }>();
    const unplaced = every.filter(session => !placed(session.cwd));
    for (const session of unplaced) {
      const own = files.get(session.sessionId) ?? [];
      let folder: string | null = null;
      let log = own[0] ?? null;
      for (const file of own) {
        folder = await claudeFirstCwd(file);
        if (folder) { log = file; break; }
      }
      found.set(session.sessionId, { folder, log });
    }
    if (unplaced.some(session => found.get(session.sessionId)?.folder === null)) {
      // Each projects folder's one folder named by every session there whose folder is known, or null where they name more.
      const siblings = new Map<string, string | null>();
      for (const other of every) {
        const folder = placed(other.cwd) ? other.cwd : found.get(other.sessionId)?.folder ?? null;
        if (folder === null) continue;
        for (const file of files.get(other.sessionId) ?? []) {
          const dir = path.dirname(file);
          const named = siblings.get(dir);
          siblings.set(dir, named === undefined || named === folder ? folder : null);
        }
      }
      for (const session of unplaced) {
        const kept = found.get(session.sessionId)!;
        if (kept.folder !== null) continue;
        for (const file of files.get(session.sessionId) ?? []) {
          const folder = siblings.get(path.dirname(file)) ?? null;
          if (folder && claudeDirOf(folder, path.basename(path.dirname(file)))) {
            found.set(session.sessionId, { folder, log: file });
            break;
          }
        }
      }
    }
    return newest(every.map((session): ListedSession => {
      const kept = placed(session.cwd) ? null : found.get(session.sessionId);
      const folder = kept ? kept.folder : session.cwd as string;
      return {
        agent: 'claude', id: session.sessionId, title: session.summary, folder, branch: session.gitBranch || null,
        createdAt: iso(session.createdAt), updatedAt: iso(session.lastModified) ?? new Date(0).toISOString(),
        size: typeof session.fileSize === 'number' ? session.fileSize : null, messages: null,
        kind: kinds.get(session.sessionId) ?? 'terminal', archived: false, parent: null,
        log: kept ? kept.log : claudeLog(folder as string, session.sessionId, names), model: null, worktree: folder ? worktreeOf(folder) : null,
      };
    }));
  }
  // Every origin, every provider, with no `cwd`; live and archived, as Codex keeps them apart (`archived`).
  const threads = await withCodex(os.homedir(), async client => {
    const filter = { sourceKinds: CODEX_KINDS, modelProviders: [] };
    const [live, archived] = await Promise.all([codexThreads(client, filter), codexThreads(client, filter, true)]);
    return [...live.map(thread => ({ thread, archived: false })), ...archived.map(thread => ({ thread, archived: true }))];
  });
  // A rollout's size by a `stat` of the path Codex gave, a few at a time; no rollout is opened.
  const sizes = new Map<string, number | null>();
  const files = [...new Set((threads ?? []).map(({ thread }) => thread.path).filter((file): file is string => typeof file === 'string' && path.isAbsolute(file)))];
  for (let at = 0; at < files.length; at += 64) {
    await Promise.all(files.slice(at, at + 64).map(async file => sizes.set(file, (await fs.promises.stat(file).catch(() => null))?.size ?? null)));
  }
  return newest((threads ?? []).filter(({ thread }) => placed(thread.cwd)).map(({ thread, archived }): ListedSession => ({
    agent: 'codex', id: thread.id, title: thread.name || thread.preview || '', folder: thread.cwd as string, branch: thread.gitInfo?.branch || null,
    createdAt: iso((thread.createdAt ?? NaN) * 1000), updatedAt: iso((thread.updatedAt ?? 0) * 1000) ?? new Date(0).toISOString(),
    size: thread.path ? sizes.get(thread.path) ?? null : null, messages: null, kind: codexKind(thread), archived,
    parent: thread.parentThreadId || null, log: thread.path || null, model: thread.model || null, worktree: worktreeOf(thread.cwd as string),
  })));
}

/**
 * Permanently deletes a session through its own CLI at the user's request (none of these CLIs use the Trash):
 * Claude's `deleteSession` (removing its transcript and sub-agent folder, checking its folder's project first and falling
 * back to all projects); Codex's `thread/delete` (removing its rollout and spawned sub-agents); and Antigravity's
 * `agy conversations clean --yes <id>`.
 */
async function deleteCliSession(agent: Agent, id: string, folder: string, bin?: string | null): Promise<void> {
  if (agent === 'claude') {
    const sdk = await import('@anthropic-ai/claude-agent-sdk');
    try { await sdk.deleteSession(id, path.isAbsolute(folder) ? { dir: folder } : {}); }
    catch (error) { if (!path.isAbsolute(folder)) throw error; await sdk.deleteSession(id); }
    return;
  }
  if (agent === 'antigravity') {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) throw new PolyError('invalid', 'Invalid Antigravity conversation id.');
    const agy = bin || findCommand('agy');
    if (!agy) throw new PolyError('not-installed', "Antigravity's CLI was not found. Install it, or set its program in Settings › Agents.");
    await new Promise<void>((resolve, reject) => {
      execFile(agy, ['conversations', 'clean', '--yes', id], { timeout: 60_000, env: { ...process.env } }, (error, stdout, stderr) => {
        if (!error) { resolve(); return; }
        const detail = (stderr || stdout || error.message).trim();
        reject(new PolyError('unavailable', detail || 'Antigravity could not delete this conversation.'));
      });
    });
    return;
  }
  if (agent !== 'codex') throw new PolyError('invalid', `Poly cannot delete sessions for "${agent}". Delete them from that CLI directly.`);
  const done = await withCodex(os.homedir(), client => client.request('thread/delete', { threadId: id }));
  if (done === null) throw notInstalled('codex');
}

/** Archives or unarchives a Codex thread via `thread/archive` and `thread/unarchive`. Other CLIs have no native archive. */
async function archiveCliSession(agent: Agent, id: string, archived: boolean): Promise<void> {
  if (agent !== 'codex') throw new PolyError('invalid', `${agent} has no archive for its sessions.`);
  const done = await withCodex(os.homedir(), client => client.request(archived ? 'thread/archive' : 'thread/unarchive', { threadId: id }));
  if (done === null) throw notInstalled('codex');
}


import { execFile } from 'node:child_process';
import { codexConfigUserAgent } from './codex.ts';
import type { NativeConfigAction, NativeConfigLayer, NativeConfigResult, NativeModelProvider } from './contract.ts';
import { askedFields, chosen, codexProviderNames, filled, makerListFile, makerListText, matchAddress, withoutKey } from './final-machines/provider-catalogue.ts';
import { openExternal } from './platform/index.ts';
interface ConfigRead {
  config: Record<string, unknown>;
  layers?: { name: { type: string; file?: string; dotCodexFolder?: string; profile?: string | null }; version: string; config: Record<string, unknown>; disabledReason?: string }[];
}
// Return only settings this page manages, never arbitrary config or credentials.
const CONFIG_KEYS = ['web_search', 'model_reasoning_summary', 'model_verbosity'];
const BUILTIN_PROVIDERS = ['openai', 'amazon-bedrock', 'amazon-bedrock-runtime', 'gcp', 'ollama', 'lmstudio'];
function providerList(config: Record<string, unknown>, builtins = false): NativeModelProvider[] {
  const configured = config.model_providers && typeof config.model_providers === 'object' ? config.model_providers as Record<string, Record<string, unknown>> : {};
  return [...new Set([...(builtins ? BUILTIN_PROVIDERS : []), ...Object.keys(configured)])].map(id => {
    const item = configured[id] || {};
    let baseUrl = '';
    try {
      const url = new URL(String(item.base_url || ''));
      if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash) baseUrl = url.href;
    } catch { /* an absent or credential-bearing URL is not returned to the page */ }
    const found = baseUrl ? matchAddress('codex', baseUrl) : null;
    return { id, name: typeof item.name === 'string' ? item.name : id, baseUrl,
      envKey: typeof item.env_key === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(item.env_key) ? item.env_key : '', builtIn: BUILTIN_PROVIDERS.includes(id),
      named: found && { maker: found.maker.id, makerName: found.maker.name, option: found.option.id, optionLabel: found.option.label, fields: found.fields, provider: found.option.provider.id },
      hasToken: typeof item.experimental_bearer_token === 'string' && item.experimental_bearer_token.trim() !== '' };
  });
}
/**
 * A maker of the catalogue (`provider-catalogue.ts`) saved by its name, as its page gives it and as Codex's own provider
 * write does ("Applies provider field patches without selecting a provider", `config_manager_service_provider_write.rs`):
 * its `model_providers.<id>` table alone, the key in `experimental_bearer_token`, where Codex keeps one in its
 * configuration (codex-rs 0.173.0 `model-provider-info`, `bearer_auth_for_provider`), and nothing else in config.toml.
 * Edit writes the same table, another plan of the same provider id included; a plan that is a provider of its own is
 * added. A chat runs on it by choosing one of its models (`provider-catalogue.ts` `codexModel`).
 */
function makerEdits(action: NonNullable<NativeConfigAction['provider']>, data: ConfigRead, layer: NativeConfigLayer): { edits: { keyPath: string; value: unknown }[]; key: string | null; id: string; list: string | null } {
  if (layer.kind !== 'user') throw new Error('A provider is added in Codex’s user configuration.');
  const raw = data.layers?.find(item => JSON.stringify(item.name) === layer.id)?.config ?? {};
  const tables = (raw.model_providers && typeof raw.model_providers === 'object' ? raw.model_providers : {}) as Record<string, Record<string, unknown>>;
  const { maker, option } = chosen('codex', action.maker, action.option);
  const fields = askedFields(option, action.fields);
  const id = option.provider.id;
  if (action.edit && action.id !== id) throw new PolyError('invalid', 'That plan is a provider of its own: add it with Add….');
  const table = tables[id];
  // A table under this id that Poly did not write, another maker's or the person's own (one that reads its key from a shell
  // variable, `env_key`, or a command, `auth`, or keeps none in the file), is never rewritten: Edit or Remove is theirs.
  const own = table && (table.env_key !== undefined || table.auth !== undefined
    || typeof table.experimental_bearer_token !== 'string' || !table.experimental_bearer_token.trim());
  if (table && (own || matchAddress('codex', table.base_url)?.maker.id !== maker.id)) throw new PolyError('invalid', `Codex already has a provider named ${id}. Edit or remove it first.`);
  if (typeof action.key === 'string' && action.key.length > 10_000) throw new PolyError('invalid', 'The API key is one line of text.');
  const key = typeof action.key === 'string' && action.key.trim() ? action.key.trim() : null;
  if (key && /[\r\n\0]/.test(key)) throw new PolyError('invalid', 'The API key is one line of text.');
  // A key left empty keeps the one saved for this same address alone: another plan's address takes its own key.
  const sameAddress = typeof table?.base_url === 'string' && table.base_url.replace(/\/+$/, '') === filled(option.provider.base_url, fields).replace(/\/+$/, '');
  if (!key && !(sameAddress && typeof table?.experimental_bearer_token === 'string' && table.experimental_bearer_token.trim())) throw new PolyError('invalid', `Enter your ${maker.name} API key.`);
  const at = `model_providers.${JSON.stringify(id)}`;
  const edits: { keyPath: string; value: unknown }[] = [];
  for (const [name, given] of Object.entries(option.provider)) if (name !== 'id') edits.push({ keyPath: `${at}.${name}`, value: typeof given === 'string' ? filled(given, fields) : given });
  if (key) edits.push({ keyPath: `${at}.experimental_bearer_token`, value: key });
  return { edits, key, id, list: makerListText(option) };
}
/**
 * Another of a maker's kept keys (`final-machines/keys.ts`) put where its Save put the one in use: its table's
 * `experimental_bearer_token`, by Codex's own `config/batchWrite`, that one key path and nothing else in config.toml. A
 * table holding a key Poly does not keep (`listed`, the maker's keys as Poly keeps them), or none, is never written over:
 * false, and nothing written. A key never comes back in an error, whatever the CLI's own refusal quotes.
 */
async function codexKey(id: string, listed: string[], key: string, bin?: string | null): Promise<boolean> {
  try {
    const done = await withCodex(os.homedir(), async client => {
      const data = await client.request<ConfigRead>('config/read', { includeLayers: true });
      const layer = data.layers?.find(item => item.name.type === 'user' && item.name.file);
      const tables = (layer?.config.model_providers && typeof layer.config.model_providers === 'object' ? layer.config.model_providers : {}) as Record<string, Record<string, unknown> | null>;
      const now = tables[id]?.experimental_bearer_token;
      if (!layer || typeof now !== 'string' || !listed.includes(now)) return false;
      if (now === key) return true;
      await client.request('config/batchWrite', {
        edits: [{ keyPath: `model_providers.${JSON.stringify(id)}.experimental_bearer_token`, value: key, mergeStrategy: 'replace' }],
        filePath: layer.name.file, expectedVersion: layer.version, reloadUserConfig: false,
      });
      return true;
    }, bin || resolveBinary('codex'));
    if (done === null) throw notInstalled('codex');
    return done;
  } catch (error) {
    throw [...listed, key].reduce<unknown>((clean, each) => withoutKey(clean, each), error);
  }
}
function providerEdits(action: NonNullable<NativeConfigAction['provider']>, data: ConfigRead, layer: NativeConfigLayer) {
  const { id, operation } = action;
  if (operation === 'select' && id === '') return [{ keyPath: 'model_provider', value: null }];
  if (typeof id !== 'string' || !id || id.length > 100) throw new Error('A provider needs an id.');
  const key = `model_providers.${JSON.stringify(id)}`;
  const selected = data.config.model_provider;
  if (operation === 'select') {
    if (!providerList(data.config, true).some(provider => provider.id === id)) throw new Error('No such native provider.');
    return [{ keyPath: 'model_provider', value: id }];
  }
  if (BUILTIN_PROVIDERS.includes(id)) throw new Error('Built-in providers are managed by Codex.');
  const existing = layer.providers.some(provider => provider.id === id);
  if (operation === 'remove') {
    if (!existing) throw new Error('This provider is not configured in the selected layer.');
    if (id === selected || id === data.layers?.find(item => JSON.stringify(item.name) === layer.id)?.config.model_provider) throw new Error('Change the default provider first.');
    return [{ keyPath: key, value: null }];
  }
  if (operation !== 'save') throw new Error('Unknown provider action.');
  if (!action.name?.trim()) throw new Error('Name is required.');
  const url = new URL(action.baseUrl || '');
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('Use an HTTP(S) base URL without credentials, query or fragment.');
  if (action.envKey && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(action.envKey)) throw new Error('Enter an environment-variable name, never its value.');
  // Update individual leaves so other native settings and existing authentication are preserved.
  return [{ keyPath: `${key}.name`, value: action.name.trim() }, { keyPath: `${key}.base_url`, value: url.href },
    { keyPath: `${key}.env_key`, value: action.envKey || null }, ...(!existing ? [{ keyPath: `${key}.wire_api`, value: 'responses' }] : [])];
}
// Credentials and sign-in settings stay out of this page; starting permissions are shown and edited here as in Codex's
// own config file. A provider is not treated as secret except for fields Codex itself treats as secret or auth-related
// (`ModelProviderInfo` redacted/auth fields: `experimental_bearer_token`, `model_catalog_url`, `query_params`,
// `http_headers`, `auth`, `gateway_oauth`, `aws`, `credential_file`, `env_http_headers`), or fields with secret-like
// names; provider metadata (`name`, `base_url`, `env_key`, `wire_api`, `capabilities`, `project_id`, `location`,
// retries, timeouts, and `model_provider`) passes through.
const PROVIDER_SECRETS = new Set(['experimental_bearer_token', 'model_catalog_url', 'query_params', 'http_headers', 'auth', 'gateway_oauth', 'aws', 'credential_file', 'env_http_headers']);
const SECRET = /(^|[._-])(api_key|token|secret|password|credential|authorization)([._-]|$)/i;
const privateConfigPath = (parts: string[]): boolean => (parts[0] === 'model_providers'
  ? parts.length > 2 && (PROVIDER_SECRETS.has(parts[2]) || parts.slice(2).some(part => SECRET.test(part)))
  : parts.some(part => SECRET.test(part) || /(^|[._-])(http_headers|env|env_http_headers|auth)([._-]|$)/i.test(part) || part === 'forced_login_method'));
function publicConfig(value: unknown, at: string[] = []): unknown {
  if (Array.isArray(value)) return value.map(item => publicConfig(item, at));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([key]) => !privateConfigPath([...at, key])).map(([key, entry]) => [key, publicConfig(entry, [...at, key])]));
  return value;
}
// A table written whole keeps what this page does not show of it: its credentials and sign-in settings stay as the file
// has them, so that saving what is shown never takes them away.
function keepHidden(written: unknown, current: unknown, at: string[]): unknown {
  const table = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  if (!table(written) || !table(current)) return written;
  const out: Record<string, unknown> = { ...written };
  for (const [key, value] of Object.entries(current)) {
    if (privateConfigPath([...at, key])) out[key] = value;
    else if (key in out) out[key] = keepHidden(out[key], value, [...at, key]);
  }
  return out;
}
const configValues = (value: Record<string, unknown>) => ({ ...(publicConfig(value) as Record<string, unknown>),
  ...((value.features as Record<string, unknown> | undefined)?.default_mode_request_user_input !== undefined
    ? { 'features.default_mode_request_user_input': (value.features as Record<string, unknown>).default_mode_request_user_input } : {}) });
async function nativeConfig(cwd: string, action?: NativeConfigAction, bin?: string | null): Promise<NativeConfigResult> {
  const { readProjectConfig, writeProjectConfig, projectConfigKeys } = await import('./final-settings/project-config.ts');
  const result = await withCodex(cwd, async client => {
    const read = () => client.request<ConfigRead>('config/read', { includeLayers: true, cwd });
    const data = await read();
    const requirements = await client.request<{ requirements: { allowed_web_search_modes?: string[] | null } | null }>('configRequirements/read', {});
    const version = /\b(\d+)\.(\d+)\.\d+\b/.exec(codexConfigUserAgent(client));
    const knownSchema = Boolean(version && (Number(version[1]) > 0 || Number(version[2]) >= 167));
    const supported: Record<string, string[]> = { web_search: requirements.requirements?.allowed_web_search_modes
      || (knownSchema ? ['disabled', 'cached', 'indexed', 'live'] : []),
      model_reasoning_summary: knownSchema ? ['auto', 'concise', 'detailed', 'none'] : [],
      model_verbosity: knownSchema ? ['low', 'medium', 'high'] : [],
    };
    let cursor: string | undefined;
    let requestUserInput: boolean | undefined;
    do {
      const features = await client.request<{ data: { name: string; enabled: boolean; stage: string }[]; nextCursor?: string | null }>('experimentalFeature/list', { limit: 100, ...(cursor ? { cursor } : {}) });
      const feature = features.data.find(item => item.name === 'default_mode_request_user_input' && item.stage !== 'removed');
      if (feature) requestUserInput = feature.enabled;
      cursor = features.nextCursor || undefined;
    } while (cursor);
    const layers = await Promise.all((data.layers || []).map(async layer => {
      const kind = layer.name.type;
      const file = layer.name.file || (kind === 'project' && layer.name.dotCodexFolder ? path.join(layer.name.dotCodexFolder, 'config.toml') : null);
      return { id: JSON.stringify(layer.name), kind, file, version: kind === 'project' && file ? (await readProjectConfig(file)).version : layer.version,
        editable: ['user', 'project'].includes(kind) && Boolean(file) && !layer.disabledReason,
        writableKeys: kind === 'project' ? projectConfigKeys : null,
        reason: layer.disabledReason || (!['user', 'project'].includes(kind) ? 'Managed or read-only configuration layer.' : !file ? 'This layer has no editable file.' : null),
        values: configValues(layer.config), providers: providerList(layer.config) } satisfies NativeConfigLayer;
    }));
    const view = { layers, values: configValues(data.config), userAgent: codexConfigUserAgent(client), supported, requestUserInput,
      providers: providerList(data.config, knownSchema), selectedProvider: typeof data.config.model_provider === 'string' ? data.config.model_provider : null };
    if (!action) return view;
    const layer = layers.find(row => row.id === action.layer);
    if (!layer) throw new Error('The configuration layer changed. Refresh and try again.');
    if (action.operation === 'open') {
      if (!layer.file) throw new Error('This configuration layer has no file to open.');
      await openExternal(layer.file, { textEditor: true });
      return view;
    }
    if (action.operation !== 'write' || !layer.editable || !layer.file) throw new Error(layer.reason || 'This configuration layer cannot be edited.');
    if (!action.version || action.version !== layer.version) throw new Error('Configuration changed since it was read. Refresh before saving.');
    const named = action.provider?.operation === 'named' ? makerEdits(action.provider, data, layer) : null;
    const given = named ? named.edits : action.provider ? providerEdits(action.provider, data, layer) : action.edits;
    if (!Array.isArray(given) || !given.length) throw new Error('No configuration edits were supplied.');
    const raw = data.layers?.find(item => JSON.stringify(item.name) === layer.id)?.config ?? {};
    const edits = action.custom && !action.provider ? given.map(edit => {
      const parts = typeof edit.keyPath === 'string' ? edit.keyPath.split('.') : [];
      if (!/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/.test(edit.keyPath) || privateConfigPath(parts)
        || JSON.stringify(publicConfig(edit.value, parts)) !== JSON.stringify(edit.value)) throw new Error('Credentials and sign-in settings are outside this editor.');
      const current = parts.reduce<unknown>((at, part) => (at && typeof at === 'object' ? (at as Record<string, unknown>)[part] : undefined), raw);
      return { ...edit, value: keepHidden(edit.value, current, parts) };
    }) : given;
    for (const edit of action.provider || action.custom ? [] : edits) {
      if (edit.keyPath === 'features.default_mode_request_user_input' && requestUserInput !== undefined && typeof edit.value === 'boolean') continue;
      if (!CONFIG_KEYS.includes(edit.keyPath)) throw new Error('Unsupported configuration setting.');
      if (!supported[edit.keyPath]?.includes(String(edit.value))) throw new Error('This setting value is not supported by this installation.');
    }
    type Saved = { status: string; version: string; filePath: string; overriddenMetadata?: { message: string } | null };
    const write = (): Promise<Saved> => (layer.kind === 'project' ? writeProjectConfig(layer.file!, action.version, edits) : client.request<Saved>('config/batchWrite', {
      edits: edits.map(edit => ({ ...edit, mergeStrategy: 'replace' })), filePath: layer.file,
      expectedVersion: action.version, reloadUserConfig: false,
    }));
    let saved: Saved;
    if (named) {
      // The maker's model list, a file of Poly's own (`makerListFile`), by Codex's own `fs/writeFile`, in place before the
      // table that a chat would start on it with; gone where the plan gives none. If the configuration's write then fails,
      // a list this save made goes again. A key never comes back in an error, whatever the CLI's own refusal quotes.
      const target = makerListFile(named.id);
      const there = fs.existsSync(target);
      try {
        if (named.list) await client.request('fs/writeFile', { path: target, dataBase64: Buffer.from(named.list, 'utf8').toString('base64') });
        try { saved = await write(); } catch (error) {
          if (named.list && !there) await client.request('fs/remove', { path: target, recursive: false, force: true }).catch(() => {});
          throw error;
        }
        if (!named.list && there) await client.request('fs/remove', { path: target, recursive: false, force: true });
      } catch (error) { throw withoutKey(error, named.key); }
    } else saved = await write();
    const after = await read();
    // A maker's provider removed: its model list goes with it.
    const removed = action.provider?.operation === 'remove' && Object.hasOwn(codexProviderNames(), action.provider.id) ? makerListFile(action.provider.id) : null;
    if (removed && fs.existsSync(removed)) await client.request('fs/remove', { path: removed, recursive: false, force: true });
    if (layer.kind === 'project' && edits.some(edit => edit.value !== null && after.config[edit.keyPath] !== edit.value)) {
      saved.status = 'okOverridden'; saved.overriddenMetadata = { message: 'A higher configuration layer or managed policy sets the effective value.' };
    }
    return { ...view, requestUserInput: (after.config.features as Record<string, unknown> | undefined)?.default_mode_request_user_input as boolean | undefined ?? requestUserInput,
      providers: providerList(after.config, knownSchema), selectedProvider: typeof after.config.model_provider === 'string' ? after.config.model_provider : null,
      values: configValues(after.config), layers: layers.map(row => row.id === layer.id ? { ...row, version: saved.version,
      values: configValues(after.layers?.find(item => JSON.stringify(item.name) === layer.id)?.config || {}),
      providers: providerList(after.layers?.find(item => JSON.stringify(item.name) === layer.id)?.config || {}) } : row),
      saved: { status: saved.status, filePath: saved.filePath, message: saved.overriddenMetadata?.message || null } };
  }, bin);
  if (!result) throw notInstalled('codex');
  return result;
}

/**
 * Reads one session's title, earlier messages, and full activity (`records`: messages and tool calls with output), which
 * the engine writes into the chat's log as an imported turn: for Claude, `getSessionInfo` and `getSessionMessages` via
 * `claudeRecords`; for Codex, its items via `threadItems` and `codexRecords`. Sub-agent messages and reasoning are
 * excluded, matching live turns.
 */
export async function readSession(
  agent: Agent, id: string, folderPath: string, acp?: AcpLaunch | null,
): Promise<{ title: string | null; messages: { role: 'user' | 'assistant'; text: string; at: string | null }[]; records: SessionRecord[] }> {
  const messagesOf = (records: SessionRecord[]) => records.flatMap(record => (record.type === 'message' ? [{ role: record.role, text: record.text, at: record.at }] : []));
  if (agent === 'claude') {
    const sdk = await import('@anthropic-ai/claude-agent-sdk');
    // No folder (History's "Folder unknown"): Claude's functions look in every project folder for the ID.
    const where = path.isAbsolute(folderPath) ? { dir: folderPath } : {};
    const [info, messages] = await Promise.all([sdk.getSessionInfo(id, where), sdk.getSessionMessages(id, where)]);
    const records = await claudeRecords(messages as SessionMessage[], folderPath);
    return { title: info?.summary || null, messages: messagesOf(records), records };
  }
  if (agent === 'codex') {
    const read = await withCodex(folderPath, client => threadItems<CodexThread>(client, id));
    if (!read) throw new PolyError('not-installed', 'Codex\'s CLI was not found. Install it, or set POLY_CODEX_BIN to its path.');
    const records = await codexRecords(read.items, folderPath);
    return { title: read.thread.name || null, messages: messagesOf(records), records };
  }
  if (agent === 'antigravity') {
    const [title, records] = await Promise.all([Promise.resolve(readAntigravityTitle(id)), readAntigravityTranscript(id, folderPath)]);
    return { title, messages: messagesOf(records), records };
  }
  if (!acp?.bin) throw new PolyError('not-installed', `${agent} was not found. Install it, or set its program in Settings › Agents.`);
  return readAcpSession(agent, acp.bin, acp.args, id, folderPath);
}

/**
 * Where Claude Code keeps a session's transcript: the project folder named for the folder the session began in, which
 * need not be the chat's folder now (the chat follows its session to another working tree and back, `engine.ts`
 * `follow`), while Claude Code resumes the session from any folder (CLI 2.1.340, run on 2026-12-09). The SDK's reader
 * looks only under
 * the folder it is given and the roots of that repository's worktrees, and gives no message at all for a session it does
 * not find there (`getSessionMessages`: "empty array if session not found"; SDK 0.3.318 `ws`): a session begun in a
 * subfolder of another worktree read 0 messages from the repository's or that worktree's root, and all 5 from its own
 * folder or with no folder (`…/probes/sdk-dir-probe.out`). So the file is looked for under the chat's folder first,
 * else among every project folder's transcripts (`claudeFiles`), as the reader does when given no folder (`dir` null).
 */
async function claudeTranscript(id: string, folderPath: string): Promise<{ file: string | null; dir: string | null }> {
  const root = path.join(claudeHome(), 'projects');
  const there = async (file: string | null) => Boolean(file) && (await fs.promises.stat(file!).then(stat => stat.isFile(), () => false));
  const long = folderPath.replace(/[^a-zA-Z0-9]/g, '-').length > 200;
  const own = claudeLog(folderPath, id, long ? await fs.promises.readdir(root).catch(() => null) : null);
  if (await there(own)) return { file: own, dir: folderPath };
  return { file: (await claudeFiles(root)).files.get(id)?.[0] ?? null, dir: null };
}

/**
 * Reads the minimal record the engine needs from a session's own store to tell what the session lacks: its messages'
 * roles and text in order, each with its image count (keeping image-only messages so none are missed), and its latest
 * compaction timestamp. For Claude, reads `getSessionMessages` (which starts at the latest `isCompactSummary` entry) and
 * counts `image` content blocks; for Codex, reads `threadItems` and counts `image` / `localImage` inputs.
 */
export async function ownRecord(agent: 'claude' | 'codex', id: string, folderPath: string): Promise<{ messages: { role: 'user' | 'assistant'; text: string; images: number; shell?: true }[]; compactedAt: string | null; file: string | null; stamp: string | null }> {
  if (agent === 'claude') {
    // Capture the transcript file's size and mtime before reading so the engine caches this read only until the file
    // changes (`src/engine.ts`, `sessionRecord`).
    const { file, dir } = await claudeTranscript(id, folderPath);
    const stamp = await recordStamp(file);
    const sdk = await import('@anthropic-ai/claude-agent-sdk');
    const read = await sdk.getSessionMessages(id, dir === null ? {} : { dir }) as (SessionMessage & { isCompactSummary?: boolean; timestamp?: string })[];
    const imagesOf = (message: unknown) => {
      const content = (message as { content?: unknown } | null)?.content;
      return Array.isArray(content) ? content.filter(block => block?.type === 'image').length : 0;
    };
    const messages = read.filter(message => (message.type === 'user' || message.type === 'assistant') && !message.parent_tool_use_id)
      .map(message => ({ role: message.type as 'user' | 'assistant', text: claudeText(message.message), images: imagesOf(message.message) }))
      .filter(message => message.text.trim() || message.images);
    const summary = read.findLast(message => message.isCompactSummary === true);
    return { messages, compactedAt: typeof summary?.timestamp === 'string' ? summary.timestamp : null, file: stamp ? file : null, stamp };
  }
  // Capture the thread's rollout file size and mtime after metadata and before items, as with Claude's transcript above.
  let file: string | null = null;
  let stamp: string | null = null;
  const read = await withCodex(folderPath, client => threadItems<CodexThread>(client, id, async thread => {
    stamp = await recordStamp(thread.path ?? null);
    file = stamp ? thread.path ?? null : null;
  }));
  if (!read) throw new PolyError('not-installed', 'Codex\'s CLI was not found. Install it, or set POLY_CODEX_BIN to its path.');
  const messages = read.items.flatMap(({ item }): { role: 'user' | 'assistant'; text: string; images: number; shell?: true }[] => {
    if (item.type === 'userMessage') {
      const text = (item.content ?? []).filter(input => input?.type === 'text' && typeof input.text === 'string').map(input => input.text as string).join('\n');
      const images = (item.content ?? []).filter(input => input?.type === 'image' || input?.type === 'localImage').length;
      return text.trim() || images ? [{ role: 'user', text, images }] : [];
    }
    // A shell command the user ran (`!`, `source: 'userShell'`), keyed by its id, which Poly's step keeps.
    if (item.type === 'commandExecution' && (item as { source?: unknown }).source === 'userShell') return [{ role: 'user', text: String(item.id), images: 0, shell: true }];
    return item.type === 'agentMessage' && typeof item.text === 'string' && item.text.trim() ? [{ role: 'assistant', text: item.text, images: 0 }] : [];
  });
  return { messages, compactedAt: null, file, stamp };
}

/**
 * Lists Codex's installed, enabled, non-admin-disabled plugins for `folder` via `plugin/installed`, returning `id` and
 * `name`. Returns an empty list if Codex is not installed.
 */
async function codexPlugins(folder: string): Promise<Plugin[]> {
  type Summary = { id?: unknown; name?: unknown; installed?: unknown; enabled?: unknown; availability?: unknown };
  const read = await withCodex(os.homedir(), client => client.request<{ marketplaces?: { plugins?: Summary[] }[] }>('plugin/installed', { cwds: [folder] }));
  return (read?.marketplaces ?? []).flatMap(marketplace => marketplace?.plugins ?? [])
    .filter(plugin => plugin?.installed === true && plugin.enabled === true && plugin.availability !== 'DISABLED_BY_ADMIN'
      && typeof plugin.id === 'string' && typeof plugin.name === 'string')
    .map(plugin => ({ id: plugin.id as string, name: plugin.name as string }));
}

/** Path keys as Codex looks up folder trust: real path first, then the path as given (`normalized_project_trust_keys`). */
async function trustKeys(folder: string): Promise<string[]> {
  const real = await fs.promises.realpath(folder).catch(() => folder);
  return real === folder ? [folder] : [real, folder];
}
const there = (file: string) => fs.promises.stat(file).then(() => true, () => false);

/** Nearest ancestor of `cwd` holding one of `markers`, requiring a `.git` directory to contain `HEAD` (`discover_project_root`). */
async function markedRoot(cwd: string, markers: string[]): Promise<string | null> {
  for (let at = cwd; ; at = path.dirname(at)) {
    for (const marker of markers) {
      const stat = await fs.promises.stat(path.join(at, marker)).catch(() => null);
      if (stat && !(marker === '.git' && stat.isDirectory() && !(await there(path.join(at, '.git', 'HEAD'))))) return at;
    }
    if (path.dirname(at) === at) return null;
  }
}

/** Resolves a `.git` file's `gitdir:` target relative to its folder when it is a small plain file (`read_gitdir_file`). */
async function gitdirOf(dotGit: string): Promise<string | null> {
  const stat = await fs.promises.lstat(dotGit).catch(() => null);
  if (!stat?.isFile() || stat.size > 64 * 1024) return null;
  const target = (await fs.promises.readFile(dotGit, 'utf8')).trim().match(/^gitdir:\s*(.+)$/)?.[1]?.trim();
  return target ? path.resolve(path.dirname(dotGit), target) : null;
}

/**
 * Resolves the repository that determines folder trust without running Git (`resolve_root_git_project_for_trust`): the
 * nearest ancestor with a `.git` (skipping `.git` directories without `HEAD`), and for a linked worktree, its main
 * checkout whose `.git` matches the worktree's common Git directory.
 */
async function trustRepository(cwd: string): Promise<string | null> {
  let base = (await isDirectory(cwd)) ? cwd : path.dirname(cwd);
  let root: string;
  for (;;) {
    let found: string | null = null;
    for (let at = base; ; at = path.dirname(at)) {
      if (await there(path.join(at, '.git'))) { found = at; break; }
      if (path.dirname(at) === at) break;
    }
    if (found === null) return null;
    const dotGit = path.join(found, '.git');
    if (!(await isDirectory(dotGit)) || (await there(path.join(dotGit, 'HEAD')))) { root = found; break; }
    if (path.dirname(found) === found) return null;
    base = path.dirname(found);
  }
  if (await isDirectory(path.join(root, '.git'))) return root;
  const gitdir = await gitdirOf(path.join(root, '.git'));
  if (!gitdir || !(await isDirectory(gitdir))) return null;
  const canonical = await fs.promises.realpath(gitdir).catch(() => null);
  if (!canonical || path.basename(path.dirname(canonical)) !== 'worktrees') return null;
  const main = path.dirname(path.dirname(path.dirname(gitdir)));
  const mainGit = path.join(main, '.git');
  const mainDir = (await isDirectory(mainGit)) ? mainGit : await gitdirOf(mainGit);
  const common = mainDir ? await fs.promises.realpath(mainDir).catch(() => null) : null;
  return common === path.dirname(path.dirname(canonical)) ? main : null;
}

/**
 * Reads a folder's trust level as Codex's onboarding screen does (`read_remote_project_trust`): queries
 * `config/read { includeLayers: true, cwd }` and resolves the trust key from a saved entry, a disabled project layer's
 * message or folder, the project root, or the repository. An enabled project layer with none waiting indicates a trusted
 * folder.
 */
async function readTrust(client: CodexClient, cwd: string): Promise<FolderTrust> {
  type Layer = { name?: { type?: unknown; dotCodexFolder?: unknown } | null; disabledReason?: unknown };
  type Read = { config?: { projects?: Record<string, { trust_level?: unknown } | null> | null; project_root_markers?: unknown } | null; layers?: Layer[] | null };
  const read = await client.request<Read>('config/read', { includeLayers: true, cwd });
  const layers = (read.layers ?? []).filter(layer => layer?.name?.type === 'project');
  const waiting = layers.findLast(layer => typeof layer.disabledReason === 'string');
  const reason = typeof waiting?.disabledReason === 'string' ? waiting.disabledReason : null;
  const projects = read.config?.projects ?? {};
  const saved = (keys: string[]) => keys.find(key => typeof projects[key]?.trust_level === 'string');
  const own = saved(await trustKeys(cwd));
  const after = reason?.includes(', add ') ? reason.slice(reason.indexOf(', add ') + ', add '.length) : null;
  const cut = after?.lastIndexOf(' as a trusted project in ') ?? -1;
  const named = after && cut >= 0 ? after.slice(0, cut) : null;
  const dot = waiting?.name?.dotCodexFolder;
  let key = own ?? named ?? (typeof dot === 'string' && dot.endsWith('/.codex') ? dot.slice(0, -'/.codex'.length) : null);
  // Its `projectless`: no project marker from the folder up, by the config's markers nor by the default `.git`.
  let projectless = false;
  // Read local project markers as Codex does, skipping refused paths (`refusedPaths`).
  if (key === null && !refusedPaths([cwd]).length) {
    const given = read.config?.project_root_markers;
    const markers = Array.isArray(given) ? given.filter((item): item is string => typeof item === 'string') : ['.git'];
    const [root, repository] = await Promise.all([markedRoot(cwd, markers), trustRepository(cwd)]);
    projectless = root === null && (markers.includes('.git') || (await markedRoot(cwd, ['.git'])) === null);
    const rootKeys = await trustKeys(root ?? cwd);
    const repositoryKeys = repository ? await trustKeys(repository) : [];
    key = saved(rootKeys) ?? saved(repositoryKeys) ?? repositoryKeys[0] ?? rootKeys[0];
  }
  key ??= cwd;
  const saidLevel = projects[key]?.trust_level;
  const untrusted = own === undefined && reason !== null && Object.entries(projects)
    .some(([folder, project]) => project?.trust_level === 'untrusted' && reason.startsWith(`${folder} is marked as untrusted`));
  const level = untrusted ? 'untrusted' : saidLevel === 'trusted' || saidLevel === 'untrusted' ? saidLevel : !waiting && layers.length ? 'trusted' : null;
  // Its screen asks only with no decision, under a project marker (it returns none for a trusted or projectless folder);
  // an untrusted one Poly does not trust from here (`writeTrust`), so the bar does not ask either.
  return { folder: cwd, key, level, ask: level === null && !projectless };
}

/**
 * Marks a folder as trusted on the user's click via Codex's `config/batchWrite` (`projects."<key>".trust_level` = `trusted`,
 * with `reloadUserConfig: true`), then re-reads trust state. Folders explicitly marked `untrusted` are refused.
 */
async function writeTrust(client: CodexClient, cwd: string): Promise<FolderTrust> {
  const now = await readTrust(client, cwd);
  if (now.level === 'trusted') return now;
  if (now.level === 'untrusted') throw new PolyError('invalid', 'This folder is marked untrusted in config.toml.');
  const key = (await trustKeys(now.key))[0].replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  await client.request('config/batchWrite', {
    edits: [{ keyPath: `projects."${key}".trust_level`, value: 'trusted', mergeStrategy: 'replace' }], reloadUserConfig: true,
  });
  return readTrust(client, cwd);
}

/** Runs a trust lookup or update through the pooled isolated Codex app-server. */
async function withTrust(folder: string, call: (client: CodexClient, folder: string) => Promise<FolderTrust>): Promise<FolderTrust> {
  const answer = await withCodex(os.homedir(), client => call(client, folder));
  if (answer === null) throw notInstalled('codex');
  return answer;
}

/** Codex's `/memories` for `cwd`, read as `CodexMemories` says. */
async function readMemories(client: CodexClient, cwd: string): Promise<CodexMemories> {
  let enabled = false;
  let cursor: string | undefined;
  do {
    const page = await client.request<{ data: { name: string; enabled: boolean }[]; nextCursor?: string | null }>('experimentalFeature/list', { limit: 100, ...(cursor ? { cursor } : {}) });
    const feature = page.data.find(item => item.name === 'memories');
    if (feature) enabled = feature.enabled === true;
    cursor = page.nextCursor || undefined;
  } while (cursor);
  const read = await client.request<{ config?: { memories?: { use_memories?: unknown; generate_memories?: unknown } | null } | null }>('config/read', { includeLayers: false, cwd });
  const memories = read.config?.memories ?? {};
  return { enabled, use: memories.use_memories !== false, generate: memories.generate_memories !== false };
}

/**
 * A choice of Codex's `/memories`, by the requests its screen sends (Codex 0.173): `enable`, `features.memories` and
 * its older key `features.memory_tool` on (`tui/src/app/experimental_features.rs`, `enable_feature_for_new_threads`);
 * `save`, the two keys (`tui/src/config_update.rs`, `build_memory_settings_edits`); each by `config/batchWrite` into the
 * user's `config.toml`, as `write_config_batch` sends it. `reset`: `memory/reset`. `overridden` is Codex's own words where a
 * layer above the user's file decides the key; `before`, the memories before the choice.
 */
async function writeMemories(client: CodexClient, cwd: string, input: CodexMemoriesInput): Promise<{ before: CodexMemories; after: CodexMemories; overridden: string | null }> {
  const before = await readMemories(client, cwd);
  let overridden: string | null = null;
  if (input.action === 'reset') await client.request('memory/reset', {});
  else {
    const edits = input.action === 'enable'
      ? [{ keyPath: 'features.memories', value: true, mergeStrategy: 'replace' }, { keyPath: 'features.memory_tool', value: true, mergeStrategy: 'replace' }]
      : [{ keyPath: 'memories.use_memories', value: input.use, mergeStrategy: 'replace' }, { keyPath: 'memories.generate_memories', value: input.generate, mergeStrategy: 'replace' }];
    const write = await client.request<{ status?: string; overriddenMetadata?: { message?: string } | null }>('config/batchWrite', { edits, reloadUserConfig: true });
    if (write.status !== 'ok') overridden = write.overriddenMetadata?.message || 'the effective config is overridden by a higher-priority layer';
  }
  return { before, after: await readMemories(client, cwd), overridden };
}

/** A `/memories` call through an app-server of the reading child's own, as trust's (`withTrust`). */
async function withMemories<T>(call: (client: CodexClient) => Promise<T>): Promise<T> {
  const answer = await withCodex(os.homedir(), call);
  if (answer === null) throw notInstalled('codex');
  return answer;
}

/** A call's failure as the engine raises it again (`src/engine.ts`, `raised`): its words, and its code where it is Poly's. */
export type Failure = { message: string; code: ErrorCode | null; status?: number };
const failure = (error: unknown): { error: Failure } => {
  const status = (error as { status?: unknown } | null)?.status;
  return { error: { message: (error as Error)?.message || String(error), code: error instanceof PolyError ? error.code : null, ...(typeof status === 'number' ? { status } : {}) } };
};

/** What the engine asks of its warm reader child (`src/engine.ts`, `read`), multiplexed by request id. */
const CALLS = {
  nativeConfig,
  codexKey,
  integrations: async (
    cwd: string,
    input: IntegrationInput,
    programs: { codex: string | null; claude: string | null; antigravity?: string | null },
  ) => {
    const pooled = <T>(_dir: string, fn: (client: CodexClient) => Promise<T>): Promise<T> => {
      if (!programs.codex) return Promise.reject(new PolyError('not-installed', 'Codex is not installed.'));
      return useCodex(programs.codex, fn);
    };
    const runner = readIntegration as (
      cwd: string,
      input: IntegrationInput,
      programs: { codex: string | null; claude: string | null; antigravity?: string | null },
      withCodex?: <T>(dir: string, fn: (client: CodexClient) => Promise<T>) => Promise<T>,
    ) => Promise<unknown>;
    return runner(cwd, input, programs, pooled);
  },
  forkNative,
  importSources,
  readSession,
  // A session's own messages and latest compaction timestamp, used to determine what a resumed session lacks.
  ownRecord,
  // History's listing along with folder metadata for each session's working directory.
  history: async (agent: Agent, options: { fresh?: boolean; acp?: AcpLaunch | null }) => {
    const sessions = await listAllSessions(agent, options);
    return { sessions, looks: await looks(sessions.flatMap(session => (session.folder === null ? [] : [session.folder]))) };
  },
  // Resolves the folder and reads the session for Continue in Poly, checking real path and linked-worktree status
  // (skipping refused paths); read errors are returned for the engine to handle after its checks.
  continueRead: async (agent: Agent, id: string, folder: string, acp?: AcpLaunch | null) => {
    const real = await fs.promises.realpath(folder).catch(() => null);
    const [linked, read] = await Promise.all([
      real !== null && !refusedPaths([folder, real]).length && isLinkedWorktreeAsync(real), readSession(agent, id, folder, acp).catch(failure),
    ]);
    // A linked worktree's main checkout, whose project the chat belongs to.
    return { real, linked, main: linked && real ? treeOf(real)?.main ?? null : null, read };
  },
  // Reads a Claude Code sub-agent's own transcript to continue it as its own session.
  subagentTranscript,
  // Deletes a session, or archives/unarchives a Codex thread, through its own CLI.
  deleteSession: deleteCliSession,
  archiveSession: archiveCliSession,
  // Codex plugins listed by `@` for a chat's folder.
  plugins: codexPlugins,
  // Reads or grants Codex folder trust on the user's click.
  trust: (folder: string) => withTrust(folder, readTrust),
  trustFolder: (folder: string) => withTrust(folder, writeTrust),
  // Codex's `/memories` for a chat's folder: read; and a choice made in it.
  memories: (folder: string) => withMemories(client => readMemories(client, folder)),
  memoriesWrite: (folder: string, input: CodexMemoriesInput) => withMemories(client => writeMemories(client, folder, input)),
  // A thread's memory mode where no Codex of Poly's holds it, as Codex's screen sets it (`thread/memoryMode/set`).
  memoryMode: (threadId: string, mode: 'enabled' | 'disabled') => withMemories(client => client.request('thread/memoryMode/set', { threadId, mode })),
};
import { subagentTranscript } from './final-conversation/claude-subagent.ts';
import { readIntegration } from './final-machines/integrations.ts';
export type Calls = typeof CALLS;

type ReaderMessage = { id: number; call: keyof Calls; args: unknown[] } | { shutdown: true };

if (process.send) {
  // libuv starts its pool at the first call that needs it, here, with the engine's `UV_THREADPOOL_SIZE` (libuv 1.52.1,
  // `src/threadpool.c:207-217`, `:281`); the size then leaves the environment, so a `codex app-server` started here has the
  // engine's.
  fs.stat('.', () => {});
  delete process.env.UV_THREADPOOL_SIZE;
  const gracefulShutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await closeCodexPoolAsync(1500);
    process.exit(0);
  };
  // An engine that goes away takes this child's group with it, as it takes a worker's (`src/provider-worker.ts`).
  process.once('disconnect', () => {
    shuttingDown = true;
    for (const entry of codexPool.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.client.close();
    }
    codexPool.clear();
    try { process.kill(-process.pid, 'SIGKILL'); } catch { /* Already gone. */ }
    process.exit(0);
  });
  process.on('message', (message: ReaderMessage) => {
    if (!message || typeof message !== 'object') return;
    if ('shutdown' in message && message.shutdown === true) {
      void gracefulShutdown();
      return;
    }
    if (!('call' in message) || typeof message.id !== 'number') return;
    const { id, call, args } = message;
    const handler = CALLS[call] as ((...params: unknown[]) => Promise<unknown>) | undefined;
    if (typeof handler !== 'function') {
      if (process.connected) process.send?.({ id, ...failure(new PolyError('invalid', `Unknown reader call: ${String(call)}`)) });
      return;
    }
    void Promise.resolve().then(() => handler(...(Array.isArray(args) ? args : [])))
      .then(value => ({ id, value }), error => ({ id, ...failure(error) }))
      .then(reply => { if (process.connected) process.send?.(reply); });
  });
}
