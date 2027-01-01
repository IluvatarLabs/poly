// The GUI's HTTP/stdio request handlers, transport-agnostic. `server/main.ts` serves them over HTTP for a browser;
// `server/stdio.ts` serves them over the Mac app's pipe with no port, so both transports expose the exact same API.
// A request is a method, a path with its query, and (for POST) a JSON object; the reply is a status, content type,
// and body. The event stream (`/api/events`) belongs to each transport. Requests targeting a remote machine's project,
// chat, or terminal are forwarded to that machine's engine unless handled locally.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findCommand } from '../src/binaries.ts';
import { checkLog, issueContext, listReferences, readChecks, sayReadFailure } from '../src/checks.ts';
import { withState } from '../src/services/chat-state.ts';
import { readImageFile } from '../src/services/image-files.ts';
import { openExternal, revealInFileManager } from '../src/platform/index.ts';
import { destination, shellWord } from '../src/remote.ts';
import { isVSCode, remoteEditorAddress } from '../src/final-machines/editors.ts';
import {
  gitAbort, gitBranch, gitBranches, gitContinue, gitDiff, gitDiffBase, gitFetch, gitForcePush, gitIn, gitPr, gitPull, gitRevert, gitStage,
  gitUnstage, gitUpdateFromBase, workspaceGit,
} from '../src/git.ts';
import { PolyError, listModels, providerUsage } from '../src/index.ts';
import type {
  Agent, Answer, ChatState, ChatSummary, CloneRepoInput, ConnectionStatus, CuaControlInput, Editor, Engine, ErrorCode, HistoryAgent, Project, ProjectFolder, RelayReply,
  RemoteAccessSettings, SearchHit, Selection, SendInput, SettingsPatch, Terminals,
} from '../src/index.ts';
import type { CodexMemoriesInput, EditInput, FindOptions, FollowUpInput, GitPatchSource, GitView, HandoffInput, HunkInput, KeyAction, ReviewInput } from '../src/index.ts';
import type { Readable } from 'node:stream';
import {
  cliFolders, copyEntry, createFile, fileLocation, findInFiles, importEntries, listFolder, makeFolder, openMedia, readAsset, readRaw, readText,
  refusedPaths, renameEntry, searchFiles, trashEntry, verifyOpenable, writeText, type ConfineOptions, type ListSort, type OpenOptions,
} from './explorer.ts';

export type Body = Record<string, unknown>;
/**
 * An empty `type` means no body, and no Content-Type. `headers` override defaults. A `Buffer` body is raw bytes
 * (images, files), carried over the app's pipe as `body64` or chunked when large; a `Readable` streams bytes from disk
 * in pieces over the pipe (`server/stdio.ts`) or piped over HTTP (`server/main.ts`). Callers must consume or destroy it.
 */
export interface Reply { status: number; type: string; body: string | Buffer | Readable; headers?: Record<string, string> }
/** Extra GET metadata alongside the URL: the page's `Range` header for media streaming. */
export interface Asked { range?: string; atOnce?: true }
/** What an HTTP host says of a request: a paired remote device's, or (`backup`) from the backup page, whose browser sends few at once. */
export interface RequestContext { remoteClient?: { deviceId: string }; backup?: true }
type Folder = { id: string; name: string; path: string };
/** The folder a request works in, plus lazy access to the project's other folders when needed. */
interface Place { where: Folder; others(): Promise<Folder[]> }

const PUBLIC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.map': 'application/json; charset=utf-8',
  '.json': 'application/manifest+json; charset=utf-8', '.png': 'image/png', '.html': 'text/html; charset=utf-8',
};
// The page's files: all of public/ but its two pages (`page`), its libraries' build inputs and its licences. A remote
// machine's engine has no public/.
const STATIC = new Set((fs.existsSync(PUBLIC) ? fs.readdirSync(PUBLIC, { recursive: true, encoding: 'utf8' }) : [])
  .filter(file => Object.hasOwn(TYPES, path.extname(file)) && !/^[^/]+\.html$|-entry\.js$/.test(file)).map(file => `/${file}`));
const STATIC_HEADERS: Record<string, Record<string, string>> = {
  '/sw.js': { 'Service-Worker-Allowed': '/', 'Cache-Control': 'no-cache' },
  '/final-conversation/diagram-frame.html': { 'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'self'; base-uri 'none'; form-action 'none'" },
  '/final-files/html-preview.html': { 'Content-Security-Policy': "default-src 'self' 'unsafe-inline' 'unsafe-eval' https: http: data: blob:; frame-ancestors 'self'" },
};

/** The page's own files, which a browser fetches with no header of the page's (`server/main.ts`, the token). */
export const isPageFile = (where: string): boolean => STATIC.has(where);
// Base Content-Security-Policy. Two replies override it: `style-src` on the main page (per-load nonce) and
// `frame-ancestors` on PDF responses and their errors rendered inside an iframe. `img-src` takes `blob:` for the page's
// own object addresses: a chat on another machine shows its images from the bytes it read (`conversation.js` `showBytes`).
const policy = (style: string, ancestors = "'none'") => `default-src 'self'; script-src 'self'; style-src ${style}; connect-src 'self'; img-src 'self' data: blob:; frame-src 'self' https: http:; media-src 'self' blob: data:; object-src 'none'; frame-ancestors ${ancestors}; base-uri 'none'; form-action 'self'`;
export const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': policy("'self'"),
};
const PDF_HEADERS = { 'Content-Security-Policy': policy("'self'", "'self'") };
const ASSET_HEADERS = { 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'; sandbox" };
// A refused action's code as an HTTP status: a malformed request, a missing thing, or a state that does not allow it.
const STATUS: Record<ErrorCode, number> = {
  invalid: 400, 'not-found': 404, running: 409, idle: 409, 'not-steerable': 409, 'reused-id': 409, unavailable: 409, 'not-installed': 409,
  conflict: 409, cancelled: 409, uncertain: 503,
};
// The fields each route forwards; nothing else in a body reaches the engine.
// Selection fields `speed` and `plan` are accepted on send, edit, and select.
const SEND_FIELDS = ['text', 'continue', 'requestId', 'agent', 'model', 'effort', 'access', 'approval', 'options', 'speed', 'plan', 'images', 'imageNames', 'clearContext'];
// `POST /api/settings`: fields editable in Settings; `connections` is managed via `/api/connections`, and
// `worktreeRootDefault` is read-only.
const SETTINGS_FIELDS = ['order', 'atLimit', 'keepAwake', 'agents', 'start', 'programs', 'hidden', 'hiddenModels', 'tags', 'autoDeleteWorktrees', 'worktreesToKeep', 'largeFileMb', 'agentDefaults', 'worktreeRoot', 'upstreamRefresh', 'bypassNeverAsks', 'deleteAgentHistory', 'resumeOnRestart', 'continueEnabled', 'chatMessageLimit', 'notifications', 'provider', 'sitrep', 'claudeChrome', 'localOverrides', '_sharedSync', '_localOnly', '_markOverride', '_clearOverride'];
const SELECTION_FIELDS = ['agent', 'model', 'effort', 'access', 'approval', 'options', 'speed', 'plan'];

export function fail(message: string, status: number): never {
  throw Object.assign(new Error(message), { status });
}
const invalid = (message: string) => new PolyError('invalid', message);
// Serialized here, before anything is sent, so a value that cannot be serialized still gets an error answer.
export const json = (status: number, value: unknown): Reply => ({ status, type: 'application/json; charset=utf-8', body: JSON.stringify(value) });
const bytes = (file: { type: string; data: Buffer }): Reply => ({ status: 200, type: file.type, body: file.data });
/**
 * Streams a media file from disk, whole (200) or single byte range (206), following standard HTTP Range semantics:
 * unsatisfiable ranges return 416 with a `Content-Range` giving only the total size; non-`bytes=`, malformed, or
 * multi-part ranges return the full file. Each 206 response is capped at `PART` bytes from the requested start so
 * paused playback never buffers unbounded data across the stdio pipe (`server/stdio.ts`) or a remote SSH link
 * (`src/remote.ts`).
 */
const PART = 8 * 1024 * 1024;
function media(file: { type: string; size: number; stream: (start: number, end: number) => Readable; close: () => Promise<void> }, range: string | undefined): Reply {
  const whole = { status: 200, type: file.type, headers: { 'Accept-Ranges': 'bytes', 'Content-Length': String(file.size) } };
  // `bytes=<first>-<last>`, `bytes=<first>-` or `bytes=-<count>` (the last bytes).
  const [, first, last] = /^ *bytes= *(\d*) *- *(\d*) *$/.exec(range ?? '') ?? [];
  if (first || last) {
    const start = first ? Number(first) : Math.max(0, file.size - Number(last));
    const end = Math.min(first && last ? Number(last) : file.size - 1, file.size - 1, start + PART - 1);
    if (start > end) {
      void file.close();
      return { ...json(416, { error: 'This part of the file is not there.' }), headers: { 'Content-Range': `bytes */${file.size}` } };
    }
    return { status: 206, type: file.type, body: file.stream(start, end), headers: { 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${file.size}`, 'Content-Length': String(end - start + 1) } };
  }
  if (file.size === 0) { void file.close(); return { ...whole, body: Buffer.alloc(0) }; }
  return { ...whole, body: file.stream(0, file.size - 1) };
}
// A PolyError by its code; an error of a transport or of the file and Git helpers by the status it carries; anything
// else is a 500, logged here and sent with its message. A PolyError's code goes with its words, so that the page tells
// one refusal from another by the code and never by the words. A file that changed on disk since it was read is refused
// with its new time, for the page's Keep mine or Load from disk.
export function errorReply(error: unknown, includeStatus = false): Reply {
  const carried = (error as { status?: unknown } | null)?.status;
  const status = error instanceof PolyError ? STATUS[error.code] ?? 500 : typeof carried === 'number' ? carried : 500;
  if (status >= 500) console.error('Request failed:', error);
  const answer: Body = { error: error instanceof Error ? error.message : String(error) };
  if (includeStatus) answer.status = status;
  if (error instanceof PolyError) answer.code = error.code;
  if (error instanceof PolyError && error.code === 'conflict') answer.mtime = (error as PolyError & { mtime?: unknown }).mtime;
  const reply = json(status, answer);
  const retryAfter = (error as { retryAfter?: unknown } | null)?.retryAfter;
  if (typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter > 0) {
    reply.headers = { 'Retry-After': String(Math.ceil(retryAfter)) };
  }
  return reply;
}

function pick(body: Body, names: string[]): Body {
  const picked: Body = {};
  for (const name of names) if (body[name] !== undefined) picked[name] = body[name];
  return picked;
}
function segment(value: string): string {
  try { return decodeURIComponent(value); } catch { return fail('Invalid address.', 400); }
}
// Expand leading `~/` to the user's home directory wherever a folder path is entered.
const homeExpanded = (value: unknown) => (typeof value === 'string' && (value === '~' || value.startsWith('~/')) ? path.join(os.homedir(), value.slice(1)) : value);
const homeExpandedEach = (value: unknown) => (Array.isArray(value) ? value.map(homeExpanded) : value);
const isDirectory = (folder: string) => {
  try { return fs.statSync(folder).isDirectory(); } catch { return false; }
};

// Each load of the page gets a fresh CSP nonce in both the header and `<meta name="poly-style-nonce">`, which the page
// passes to runtime-injected library `<style>` elements; no other inline styles are allowed.
function page(file = 'index.html'): Reply {
  const nonce = randomBytes(16).toString('base64');
  const html = fs.readFileSync(path.join(PUBLIC, file), 'utf8')
    .replace('<meta name="poly-style-nonce" content=""', `<meta name="poly-style-nonce" content="${nonce}"`);
  return { status: 200, type: 'text/html; charset=utf-8', body: html, headers: { 'Content-Security-Policy': policy(`'self' 'nonce-${nonce}'`) } };
}

function projectById(poly: Engine, id: string | null): Project {
  const project = poly.projects().find(item => item.id === id);
  if (!project) throw new PolyError('not-found', 'No such project.');
  return project;
}
/**
 * Resolves the folder a request operates on: a chat's `cwd` (its worktree if it has one, otherwise the folder it began
 * in), or a project's primary folder. When `asked` (`&folder=`) is given, verifies it belongs to the project. `others`
 * lazily lists the project's other available folders (excluding the chat's folder and, for a worktree chat, the folder
 * it was created from). When `cli` is true, `asked` may also match one of the CLI config folders (`cliFolders`).
 */
function place(poly: Engine, chatId: string | null, projectId: string | null, asked: string | null = null, cli = false): Place {
  const chat = chatId ? poly.chatFolder(chatId) : null;
  const project = projectById(poly, chat ? chat.project : projectId);
  const own = chat ? chat.cwd : project.path;
  const named = (item: ProjectFolder): Folder => ({ id: item.path, name: item.name, path: item.path });
  if (asked === null || asked === own) {
    // A chat's folder may differ from the project's primary folder, so check it directly; a project checks its primary.
    // A chat's own folder gone, as a worktree removed: the Codex app's words for it (`worktreeRestoreBanner.missing.body`).
    if (!(chat ? isDirectory(own) : project.available)) throw new PolyError('unavailable', chat ? 'This chat’s working directory no longer exists.' : `The folder ${own} is missing.`);
    const others = async () => {
      const first = chat?.worktree ? (await poly.records(chat.id, { after: 0, limit: 1 })).records[0] : null;
      const begun = first?.type === 'chat' ? first.project : own;
      return project.folders.filter(item => item.available && item.path !== own && item.path !== begun).map(named);
    };
    return { where: { id: project.id, name: project.name, path: own }, others: asked === null ? others : async () => [] };
  }
  const folder = project.folders.find(item => item.path === asked);
  const theirs = !folder && cli ? cliFolders().find(item => item.path === asked) : undefined;
  if (theirs) return { where: theirs, others: async () => [] };
  if (!folder) throw invalid(`${asked} is not a folder of this project.`);
  if (!folder.available) throw new PolyError('unavailable', `The folder ${asked} is missing.`);
  return { where: named(folder), others: async () => [] };
}
// Files, Git and `/api/open` name it by `?chatId=`, else by `?projectId=`, and one of its folders by `&folder=`; Files'
// requests and `/api/open`, which Files' menus send, also one of the CLIs' own folders (never for remote clients).
const folderOf = (poly: Engine, url: URL, context?: RequestContext): Place => place(
  poly,
  url.searchParams.get('chatId'),
  url.searchParams.get('projectId'),
  url.searchParams.get('folder'),
  !context?.remoteClient && /^\/api\/(?:files(?:\/|$)|open$)/.test(url.pathname),
);

function isSafeRemoteRelativePath(raw: string): boolean {
  if (!raw) return true;
  if (raw.includes('\0') || raw.startsWith('/') || raw === '~' || raw.startsWith('~/')) return false;
  return !raw.split(/[/\\]/).includes('..');
}

// For `/api/files`, `/api/files/read`, `/api/files/raw`, `/api/files/asset`, and `/api/files/media`: when `path` is an explicit absolute
// or `~/` path and no project/chat scope is provided (or the chat/project folder is unavailable), synthesize a local
// folder handle so browsing/opening outside-project paths still works cleanly while `explorer.ts` enforces session-store
// and existence checks. Remote clients are strictly confined to scoped chat/project folders.
function fileRequestFolder(poly: Engine, url: URL, context?: RequestContext): Place {
  if (context?.remoteClient) {
    const query = url.searchParams;
    if (!query.get('chatId') && !query.get('projectId')) {
      fail('Remote file requests require a chat or project.', 403);
    }
    return folderOf(poly, url, context);
  }
  const query = url.searchParams;
  const rawPath = query.get('path') || '';
  const isExternal = rawPath === '~' || rawPath.startsWith('~/') || rawPath.startsWith('/');
  const scoped = Boolean(query.get('chatId') || query.get('projectId'));
  if (scoped) {
    try { return folderOf(poly, url); }
    catch (error) {
      if (!isExternal || !(error instanceof PolyError && error.code === 'unavailable')) throw error;
    }
  }
  if (isExternal) {
    const expanded = path.resolve(homeExpanded(rawPath) as string);
    const base = url.pathname === '/api/files' ? expanded : path.dirname(expanded);
    return { where: { id: base, name: path.basename(base) || '/', path: base }, others: async () => [] };
  }
  return folderOf(poly, url);
}

const FILE_WRITE_ROUTES = new Set([
  '/api/files/write',
  '/api/files/create',
  '/api/files/mkdir',
  '/api/files/rename',
  '/api/files/trash',
  '/api/files/copy',
  '/api/files/import',
]);

// For `/api/files/{write,create,mkdir,rename,trash,copy,import}`: when `!context?.remoteClient`, allow local mutations
// on explicit absolute or `~/` paths outside a project (or when the scoped folder is unavailable), matching
// `fileRequestFolder`. `explorer.ts` `resolveInside(..., { change: true })` still strictly refuses CLI session stores.
// Remote Access clients (`context?.remoteClient`) are always strictly confined via `folderOf(poly, url, context)`.
function fileWriteFolder(poly: Engine, url: URL, body: Body, context?: RequestContext): Place {
  if (context?.remoteClient) {
    return folderOf(poly, url, context);
  }
  const where = url.pathname;
  const rawPath = where === '/api/files/import'
    ? (typeof body.to === 'string' ? body.to : '')
    : (typeof body.path === 'string' ? body.path : '');
  const isExternal = rawPath === '~' || rawPath.startsWith('~/') || rawPath.startsWith('/');
  const query = url.searchParams;
  const scoped = Boolean(query.get('chatId') || query.get('projectId'));
  if (scoped) {
    try { return folderOf(poly, url); }
    catch (error) {
      if (!isExternal || !(error instanceof PolyError && error.code === 'unavailable')) throw error;
    }
  }
  if (isExternal) {
    const expanded = path.resolve(homeExpanded(rawPath) as string);
    const base = where === '/api/files/import' ? expanded : path.dirname(expanded);
    return { where: { id: base, name: path.basename(base) || '/', path: base }, others: async () => [] };
  }
  return folderOf(poly, url);
}

// Lightweight file existence check for terminal path links (`GET /api/files/exists`). Resolves `path` against `cwd` or
// the scoped chat/project folder, refusing CLI session stores and returning `{ exists: boolean }`.
async function fileExists(poly: Engine, url: URL, context?: RequestContext): Promise<Reply> {
  const query = url.searchParams;
  const rawPath = (query.get('path') || '').trim();
  if (context?.remoteClient) {
    const chatId = query.get('chatId') || query.get('chat');
    const projectId = query.get('projectId') || query.get('project');
    if (!chatId && !projectId) return json(403, { error: 'Remote file requests require a chat or project.' });
    if (!rawPath || !isSafeRemoteRelativePath(rawPath)) {
      return json(403, { error: 'Remote clients may only access files inside the project folder.' });
    }
    const base = place(poly, chatId, projectId, query.get('folder'), false).where;
    try {
      const target = fileLocation(base, rawPath, { confine: true });
      const real = await fs.promises.realpath(target);
      if (refusedPaths([target, real]).length) return json(200, { exists: false });
      const stat = await fs.promises.stat(real);
      return json(200, { exists: stat.isFile() });
    } catch (error) {
      if ((error as { status?: number } | null)?.status === 403) return errorReply(error);
      return json(200, { exists: false });
    }
  }
  if (!rawPath || rawPath.includes('\0')) return json(200, { exists: false });
  let target: string;
  if (rawPath === '~' || rawPath.startsWith('~/')) {
    target = path.resolve(homeExpanded(rawPath) as string);
  } else if (path.isAbsolute(rawPath)) {
    target = path.resolve(rawPath);
  } else {
    const rawCwd = (query.get('cwd') || '').trim();
    let base: string | null = null;
    if (rawCwd && !rawCwd.includes('\0')) {
      const expanded = homeExpanded(rawCwd) as string;
      if (path.isAbsolute(expanded)) base = path.resolve(expanded);
    }
    if (!base) {
      const chatId = query.get('chatId') || query.get('chat');
      const projectId = query.get('projectId') || query.get('project');
      const folder = query.get('folder');
      if (chatId || projectId) {
        try { base = place(poly, chatId, projectId, folder, true).where.path; } catch { base = null; }
      }
    }
    if (!base) return json(200, { exists: false });
    target = path.resolve(base, rawPath);
  }
  try {
    const real = await fs.promises.realpath(target);
    if (refusedPaths([target, real]).length) return json(200, { exists: false });
    const stat = await fs.promises.stat(real);
    return json(200, { exists: stat.isFile() });
  } catch {
    return json(200, { exists: false });
  }
}

// Mutating Git operations (branch switch, pull, sync, abort) require no agent at work in the target folder: a turn, or a
// sub-agent at work after one (`working`); the chat's worktree, or the project folder shared by non-worktree chats.
function idleIn(poly: Engine, url: URL, context?: RequestContext): void {
  if (url.searchParams.has('folder')) return poly.reviewIdle(folderOf(poly, url, context).where);
  const chatId = url.searchParams.get('chatId');
  const chat = chatId ? poly.chatFolder(chatId) : null;
  const running = chat?.worktree
    ? poly.working(chat.id)
    : poly.chats(chat ? chat.project : url.searchParams.get('projectId') ?? '').some(item => !item.worktree && poly.working(item.id));
  if (running) throw new PolyError('running', 'An agent is working in this folder.');
}
const IDLE_ONLY = new Set(['/api/git/branch', '/api/git/pull', '/api/git/abort', '/api/git/continue', '/api/git/update-base']);

// Verify that a path passed to `open` is visible in the explorer's listing (`listFolder`, locally or remotely) so
// session-store and hidden-path restrictions are enforced consistently.
type Lister = (parent: string, offset: number) => Promise<{ path?: string; folder?: string; entries: { path: string }[]; nextOffset: number | null }>;
async function shown(list: Lister, relative: string): Promise<void> {
  if (!relative) return;
  const cut = relative.lastIndexOf('/');
  const parent = cut < 0 ? '' : cut === 0 ? '/' : relative.slice(0, cut);
  for (let offset: number | null = 0; offset !== null;) {
    const listing = await list(parent, offset);
    if (listing.entries.some(entry => entry.path === relative)) return;
    offset = listing.nextOffset;
  }
  throw new PolyError('not-found', `Poly does not open ${relative}.`);
}

// Validates a session folder shown in Finder without reading its contents; CLI session stores are refused (`refusedPaths`).
function sessionFolder(folder: string): string {
  if (!path.isAbsolute(folder)) throw invalid('Give the folder as an absolute path.');
  let real: string;
  try { real = fs.realpathSync(folder); } catch { throw new PolyError('unavailable', `There is no folder at ${folder}.`); }
  if (refusedPaths([folder, real]).length) throw invalid(`${folder} is in a CLI's own session store, which Poly leaves to its CLI.`);
  if (!isDirectory(real)) throw new PolyError('unavailable', `${folder} is not a folder.`);
  return folder;
}

// Opens a web URL in the default browser, a file in the user's configured editor or default app, or reveals a file or
// session folder in the system file manager (`src/platform/index.ts`). Remote machine files open only in Zed or VS Code over SSH.
async function open(poly: Engine, url: URL, body: Body): Promise<Reply> {
  const relative = typeof body.path === 'string' ? body.path : '';
  if (body.target === 'browser') {
    let address: URL | null = null;
    try { address = new URL(String(body.url)); } catch { /* refused below */ }
    if (address?.protocol !== 'http:' && address?.protocol !== 'https:') throw invalid('Only a web address opens in the browser.');
    await openExternal(address.href);
  } else if (body.target === 'editor' || body.target === 'finder') {
    const app = body.target === 'editor' && typeof body.app === 'string' && body.app ? body.app : null;
    const machine = machineFor(poly, url);
    const query = url.searchParams;
    if (machine) {
      const address = await zedAddress(poly, machine, url, body.target, app, relative);
      if (isVSCode(app)) await openExternal(address, { app: app!, args: [relative ? '--file-uri' : '--folder-uri'] });
      else await openExternal(address);
    } else {
      let target: string;
      if (body.target === 'finder' && !relative && !query.get('chatId') && !query.get('projectId') && query.has('folder')) {
        const rawFolder = homeExpanded(query.get('folder') as string) as string;
        target = sessionFolder(path.isAbsolute(rawFolder) ? path.resolve(rawFolder) : rawFolder);
      } else {
        // Absolute or `~/` paths resolve directly in O(1) via `verifyOpenable` (supporting trailing slashes, root `/`,
        // and parent folders with >200 siblings while strictly refusing CLI session stores and hidden entries).
        const given = homeExpanded(relative) as string;
        const whole = given && path.isAbsolute(given) ? path.resolve(given) : null;
        const where: Folder = whole
          ? { id: 'file', name: path.basename(path.dirname(whole)) || '/', path: path.dirname(whole) }
          : folderOf(poly, url).where;
        target = verifyOpenable(where, whole ?? relative);
        // Terminal apps open the file's containing directory rather than the file itself.
        if (app && TERMINALS.has(app) && !isDirectory(target)) target = path.dirname(target);
      }
      if (body.target === 'finder') await revealInFileManager(target);
      else await openExternal(target, { app });
    }
  } else {
    throw invalid('Open in the browser, the editor or Finder.');
  }
  return json(200, {});
}

/**
 * Builds a remote editor URI for a file or folder on another machine: `zed://ssh/[<user>@]<host>[:<port>]/<path>` for
 * Zed or a Remote-SSH URI for VS Code, verifying access via the remote machine's listing (`shown`). Finder and other
 * apps are refused.
 */
async function zedAddress(poly: Engine, machine: string, url: URL, target: 'editor' | 'finder', app: string | null, relative: string): Promise<string> {
  const connection = poly.remotes.list().find(item => item.id === machine);
  const name = connection?.name ?? machine;
  if (target === 'finder' || !app || (!/^zed\b/i.test(path.basename(app, '.app')) && !isVSCode(app))) {
    throw invalid(`${target === 'finder' ? 'Finder' : app ?? 'The default app'} can't open files on ${name}.`);
  }
  if (!connection) throw new PolyError('not-found', 'There is no such connection.');
  const query = url.searchParams;
  const named = new URLSearchParams();
  for (const key of ['chatId', 'projectId', 'folder']) if (query.get(key)) named.set(key, query.get(key) as string);
  const list: Lister = (parent, offset) => {
    const asked = new URLSearchParams(named);
    asked.set('path', parent);
    asked.set('offset', String(offset));
    return ask(poly, machine, `/api/files?${asked}`);
  };
  // The listing of the folder itself is that machine's refusal of a folder it does not take, where no file is named.
  const cleanRelative = relative && relative !== '/' ? relative.replace(/\/+$/, '') : relative;
  let expandedRelative = cleanRelative;
  let verified = false;
  if (cleanRelative === '~' || cleanRelative.startsWith('~/')) {
    const homeListing = await list('~', 0);
    const home = homeListing.folder || homeListing.path;
    if (!home || !path.posix.isAbsolute(home)) throw new PolyError('unavailable', `Could not resolve home folder on ${name}.`);
    expandedRelative = cleanRelative === '~' ? home : path.posix.resolve(home, cleanRelative.slice(2));
    verified = expandedRelative === home;
  }
  if (!verified) {
    if (expandedRelative && expandedRelative !== '/') await shown(list, expandedRelative);
    else await list(expandedRelative || '', 0);
  }
  let full: string;
  if (expandedRelative && path.posix.isAbsolute(expandedRelative)) {
    full = path.posix.resolve(expandedRelative);
  } else {
    const chatId = query.get('chatId');
    const root = query.get('folder')
      || (chatId ? (await ask<{ chat: ChatState }>(poly, machine, `/api/chats/${encodeURIComponent(chatId)}?limit=1`)).chat.cwd
        : projectById(poly, query.get('projectId')).path);
    full = expandedRelative ? path.posix.join(root, expandedRelative) : root;
  }
  return remoteEditorAddress(connection, full, isVSCode(app));
}

// ---- Remote machines ------------------------------------------------------------------------------------------------

/**
 * Returns the remote connection id owning the project, chat, or terminal named by a request (`Project.connection` or
 * `Remotes.machineOf`), or null if the resource is local. A chat's read names its machine (`?connection=`) for an engine
 * just started, which has not read that machine's list yet (`public/core.js` `readChat`).
 */
function machineFor(poly: Engine, url: URL): string | null {
  const where = url.pathname;
  const query = url.searchParams;
  const chat = /^\/api\/chats\/([^/]+)/.exec(where);
  const chatId = chat ? segment(chat[1]) : query.get('chatId');
  if (chatId) return poly.remotes.machineOf({ chat: chatId }) ?? (chat ? query.get('connection') : null);
  const terminal = /^\/api\/terminals\/([^/]+)/.exec(where);
  if (terminal) return poly.remotes.machineOf({ terminal: segment(terminal[1]) });
  const project = /^\/api\/projects\/([^/]+)\//.exec(where);
  const projectId = project ? segment(project[1]) : query.get('projectId');
  return projectId ? poly.projects().find(item => item.id === projectId)?.connection ?? null : null;
}

/**
 * File-opening options matching VS Code's confirmation behavior: `&anyway=1` bypasses the large-file warning;
 * `&remote=1` marks a cross-machine read so the remote engine applies the lower remote confirmation threshold.
 */
const OPENED = new Set(['/api/files/read', '/api/files/raw', '/api/files/media', '/api/files/asset']);
const opening = (query: URLSearchParams, context?: RequestContext): OpenOptions => ({
  anyway: query.get('anyway') === '1',
  ...(query.get('remote') === '1' ? { confirmBytes: Number(query.get('limit')) * 1024 * 1024 } : {}),
  ...(context?.remoteClient ? { confine: true } : {}),
});

/**
 * Forwards a request to a remote machine's engine as a single protocol line and returns its response (errors, raw bytes,
 * or streamed pieces). Strips local-only `connection` and `token` parameters and applies the local PDF CSP header.
 */
async function carried(poly: Engine, machine: string, url: URL, body?: Body, asked: Asked = {}, context?: RequestContext): Promise<Reply> {
  const query = new URLSearchParams(url.searchParams);
  query.delete('connection');
  query.delete('token');
  // Mark cross-machine file reads with `remote=1` and the Mac's live threshold so the remote engine applies it immediately.
  if (!body && OPENED.has(url.pathname)) {
    query.set('remote', '1');
    query.set('limit', String(poly.settings().largeFileMb ?? 100));
  }
  const address = `${url.pathname}${query.size ? `?${query}` : ''}`;
  // Asked while a link that just dropped is away, a request waits for it (`remote.ts` `linked`), but not one that would
  // rather have a refusal (`atOnce`), nor the backup page's reads: a few waiting take all its browser sends at once.
  const waits = !asked.atOnce && (Boolean(body) || !context?.backup || /^\/api\/chats\/[^/]+$/.test(url.pathname));
  const remoteFlag = { waits, ...(context?.remoteClient ? { remoteClient: true } : {}) };
  let reply: RelayReply;
  if (body) {
    const sent = { ...body };
    delete sent.connection;
    reply = await poly.remotes.request(machine, { method: 'POST', path: address, body: JSON.stringify(sent), ...remoteFlag });
  } else {
    reply = await poly.remotes.request(machine, { method: 'GET', path: address, ...(asked.range ? { range: asked.range } : {}), ...remoteFlag });
  }
  // Preserve text-file metadata headers (`X-Poly-*`) and HTTP range headers, streaming `pieces` when present.
  const kept = Object.fromEntries(Object.entries(reply.headers ?? {}).filter(([name]) => /^(?:x-poly-|content-range$|content-length$|accept-ranges$)/i.test(name)));
  const policy = url.pathname === '/api/files/asset' ? ASSET_HEADERS : reply.type === 'application/pdf' ? PDF_HEADERS : {};
  const headers = { ...kept, ...policy };
  return { status: reply.status, type: reply.type, body: reply.pieces ?? reply.body, ...(Object.keys(headers).length ? { headers } : {}) };
}

/** Resolves local Mac `{ path }` entries in `body.images` to base64 payloads before forwarding a compare request over SSH. */
async function resolveCompareImages(poly: Engine, remote: string, body: Body, context?: RequestContext): Promise<Body> {
  if (!Array.isArray(body.images) || !body.images.length) return body;
  const images = await Promise.all(body.images.map(async item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const entry = item as Record<string, unknown>;
    const hasSavedOnRemote = typeof entry.chatId === 'string' && entry.chatId.trim()
      && typeof entry.file === 'string' && entry.file.trim()
      && poly.remotes.machineOf({ chat: entry.chatId.trim() }) === remote;
    if (hasSavedOnRemote) {
      const { path: _ignored, ...rest } = entry;
      return rest;
    }
    if (typeof entry.path === 'string' && entry.path.trim()) {
      if (context?.remoteClient && !isRemoteStagedFile(poly, entry.path)) fail(REMOTE_STAGED_ERR, 403);
      const read = await readImageFile(entry.path);
      return {
        name: typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : read.name,
        type: read.type,
        data: read.data,
      };
    }
    return entry;
  }));
  return { ...body, images };
}

/** A carried answer's JSON, or its refusal raised again with the code and the words that machine's engine gave it. */
function answerOf<T>(reply: Reply | RelayReply): T {
  if (!(typeof reply.body === 'string' || Buffer.isBuffer(reply.body))) return fail(`Another machine's engine answered ${reply.status} with no reply Poly can read.`, 502);
  const text = typeof reply.body === 'string' ? reply.body : reply.body.toString('utf8');
  let value: unknown;
  try { value = JSON.parse(text); } catch { return fail(`Another machine's engine answered ${reply.status} with no reply Poly can read.`, 502); }
  if (reply.status < 300) return value as T;
  const said = (value ?? {}) as { error?: unknown; code?: unknown };
  const message = typeof said.error === 'string' ? said.error : `Another machine's engine answered ${reply.status}.`;
  if (typeof said.code === 'string' && Object.hasOwn(STATUS, said.code)) throw new PolyError(said.code as ErrorCode, message);
  return fail(message, reply.status);
}
/** One GET of another machine's engine, for what this engine merges or reads there itself. */
async function ask<T>(poly: Engine, machine: string, address: string): Promise<T> {
  return answerOf<T>(await poly.remotes.request(machine, { method: 'GET', path: address }));
}
// A disconnected machine contributes nothing to merged responses; other errors propagate.
const unlessGone = <T>(fallback: T) => (error: unknown): T => {
  if (error instanceof PolyError && error.code === 'unavailable') return fallback;
  throw error;
};
// Connected remote machines; when `projects` is passed, filtered to those holding at least one listed project.
function connected(poly: Engine, projects?: Project[]): string[] {
  const ids = poly.remotes.list().filter(item => item.state === 'connected').map(item => item.id);
  if (!projects) return ids;
  const held = new Set(projects.map(project => project.connection));
  return ids.filter(id => held.has(id));
}
/**
 * Rejects a host whose resolved SSH user/host/port matches an existing connection so two connections never share one
 * control master and remote data directory.
 */
async function notListed(poly: Engine, host: unknown, options: Parameters<typeof destination>[1] = {}): Promise<void> {
  const listed = poly.remotes.list();
  if (typeof host !== 'string' || !host.trim() || !listed.length || listed.some(item => item.host === host.trim())) return;
  const [there, ...theirs] = await Promise.all([destination(host.trim(), options), ...listed.map(item => destination(item.host, item))]);
  const same = there === null ? -1 : theirs.indexOf(there);
  if (same >= 0) throw invalid(`${host.trim()} is already a connection, as ${listed[same].name}.`);
}
// Extracts the required `connection` id from a POST body.
function connectionIn(body: Body): string {
  if (typeof body.connection !== 'string' || !body.connection) throw invalid('Name the connection.');
  return body.connection;
}

type Listed = Project & { chats: ChatSummary[] };
// Each remote project as last read there in this launch, shown while its machine is away or after Undo.
const lastListed = new Map<string, Partial<Listed>>();
// Tracks remote projects also removed on their remote machine so Undo restores them there first.
const takenOut = new Map<string, { machine: string; path: string }>();
/** How long the list waits for a machine that is connected: one whose engine is frozen must not keep the others' chats, or its own as last read, off the screen. */
const LIST_WAIT = 3_000;
/**
 * Returns local projects with their chats, merged with `available`, `repo`, `folders`, and `chats` from each remote
 * machine as last read there: now, where it is connected and answers within `LIST_WAIT`. What a later answer changes is
 * told as any change of the list is.
 */
async function projectList(poly: Engine): Promise<Listed[]> {
  await Promise.all(connected(poly).map(async machine => {
    let late = false;
    const read = ask<Listed[]>(poly, machine, '/api/projects').then(listed => {
      const before = JSON.stringify(listed.map(project => lastListed.get(project.id)));
      for (const project of listed) {
        if (project.standalone) poly.keepRemoteStandalone(machine, project);
        lastListed.set(project.id, { available: project.available, repo: project.repo, folders: project.folders, chats: project.chats.map(withState), updatedAt: project.updatedAt });
      }
      if (late && JSON.stringify(listed.map(project => lastListed.get(project.id))) !== before) poly.index();
    }).catch(error => {
      if (!(error instanceof PolyError && error.code === 'unavailable')) console.error(`The projects of connection ${machine} could not be read:`, error);
    });
    await Promise.race([read, new Promise(resolve => { setTimeout(resolve, LIST_WAIT).unref(); })]);
    late = true;
  }));
  return poly.projects().map(project => {
    if (!project.connection) return { ...project, chats: poly.chats(project.id, { sides: true }) };
    const there = lastListed.get(project.id);
    return { ...project, chats: [], ...there, updatedAt: [project.updatedAt, there?.updatedAt].filter((v): v is string => Boolean(v)).sort().at(-1) };
  });
}

/**
 * The list with its version, a hash of its text, in `X-Poly-List`. Asked `?unless=<version>` while the list is still that
 * one, the answer is 204 with no body: the page checking that the list it holds is current (`public/core.js`
 * `readProjects`) is sent nothing more. What only a read tells (a folder gone or become a repository, a branch, another
 * machine's list) is in the text, so it changes the version.
 */
function listReply(listed: Listed[], unless: string | null): Reply {
  const body = JSON.stringify(listed);
  const headers = { 'X-Poly-List': createHash('sha1').update(body).digest('hex') };
  if (unless === headers['X-Poly-List']) return { status: 204, type: '', body: '', headers };
  return { status: 200, type: 'application/json; charset=utf-8', body, headers };
}

/**
 * Searches message text across this Mac and all connected remote machines, newest first up to `limit` (default 50);
 * a `projectId` queries only its owning machine.
 */
async function search(poly: Engine, url: URL, context?: RequestContext): Promise<Reply> {
  const query = url.searchParams;
  const words = query.get('q') || '';
  const limit = query.has('limit') ? Number(query.get('limit')) : undefined;
  const projectId = query.get('projectId') || undefined;
  const one = projectId ? machineFor(poly, url) : null;
  if (one) return carried(poly, one, url, undefined, {}, context);
  const hits = await poly.search(words, { projectId, limit });
  // With no remote machines connected, return local search hits directly.
  const projects = !projectId && connected(poly).length ? poly.projects() : [];
  const machines = projects.length ? connected(poly, projects) : [];
  if (!machines.length) return json(200, hits);
  const listed = new Set(projects.map(project => project.id));
  const asked = new URLSearchParams({ q: words, ...(limit !== undefined ? { limit: String(limit) } : {}) });
  const theirs = await Promise.all(machines.map(machine => ask<SearchHit[]>(poly, machine, `/api/search?${asked}`).catch(unlessGone<SearchHit[]>([]))));
  const all = [...hits, ...theirs.flat().filter(hit => listed.has(hit.project))].sort((a, b) => b.at.localeCompare(a.at));
  return json(200, all.slice(0, limit ?? 50));
}

// Fetches a remote machine's History chats, filtered to projects currently listed.
async function theirChats(poly: Engine, machine: string): Promise<ChatSummary[]> {
  const listed = new Set(poly.projects().filter(project => project.connection === machine).map(project => project.id));
  return (await ask<ChatSummary[]>(poly, machine, '/api/history/chats')).filter(chat => listed.has(chat.project));
}

/**
 * Adds a project folder on a remote machine (letting that machine expand `~` and validate), then registers it locally
 * with the resolved path and connection so both engines compute the same project id.
 */
async function addThere(poly: Engine, url: URL, body: Body, context?: RequestContext): Promise<Reply> {
  const machine = connectionIn(body);
  const reply = await carried(poly, machine, url, body, {}, context);
  if (reply.status >= 300) return reply;
  const there = answerOf<Project & { warning?: string }>(reply);
  const kept = poly.addProject(there.path, there.name, { connection: machine });
  return json(201, { ...kept, available: there.available, repo: there.repo, folders: there.folders, ...(there.warning ? { warning: there.warning } : {}) });
}

// Continues a remote session on its machine, mirroring any newly created project locally.
async function continueThere(poly: Engine, url: URL, body: Body, context?: RequestContext): Promise<Reply> {
  const machine = connectionIn(body);
  const reply = await carried(poly, machine, url, body, {}, context);
  if (reply.status >= 300) return reply;
  const chat = answerOf<ChatSummary>(reply);
  if (!poly.projects().some(project => project.id === chat.project)) {
    const there = (await ask<Listed[]>(poly, machine, '/api/projects')).find(project => project.id === chat.project);
    if (!there) throw new Error(`Connection ${machine} made the chat in a project it does not list.`);
    poly.addProject(there.path, there.name, { connection: machine });
  }
  return reply;
}

/** Wraps a remote machine's resume command in `ssh -t -- <host> '...'` for local execution. */
async function resumeThere(poly: Engine, machine: string, url: URL, body: Body | undefined, context?: RequestContext): Promise<Reply> {
  const reply = await carried(poly, machine, url, body, {}, context);
  if (reply.status >= 300) return reply;
  const { command } = answerOf<{ command: string }>(reply);
  const host = poly.remotes.list().find(item => item.id === machine)?.host;
  if (!host) throw new PolyError('not-found', 'There is no such connection.');
  return json(200, { command: `ssh -t -- ${shellWord(host)} ${shellWord(command)}`, terminalCommand: command });
}

// ---- Installed macOS editors and terminals --------------------------------------------------------------------------

/**
 * Definition for detecting an installed macOS editor or terminal app. `inside`: files that must exist inside the
 * bundle; `paths`: fixed bundle paths outside `/Applications`; `appName`: argument passed to `open -a`.
 */
interface EditorPlace {
  name: string; bundles: string[]; prefix?: string; inside?: string[]; command?: string; toolbox?: { prefix: string; executable: string };
  paths?: string[]; appName?: string; kind?: 'terminal';
}
/**
 * Installed macOS editors and terminals probed via bundle paths under `/Applications`, `~/Applications`, JetBrains
 * Toolbox, or CLI binaries on PATH. Terminals open a file's containing directory via `open -a <appName>`.
 */
const EDITORS: EditorPlace[] = [
  { name: 'VS Code', bundles: ['Visual Studio Code', 'Code'], inside: ['Contents/Resources/app/bin/code'] },
  { name: 'VS Code Insiders', bundles: ['Visual Studio Code - Insiders', 'Code - Insiders'], inside: ['Contents/Resources/app/bin/code'] },
  { name: 'Cursor', bundles: ['Cursor', 'Cursor Preview', 'Cursor Nightly'], prefix: 'Cursor', inside: ['Contents/MacOS/Cursor', 'Contents/Resources/app/out/cli.js'] },
  { name: 'Devin Desktop', bundles: ['Devin'], inside: ['Contents/Resources/app/bin/devin-desktop'] },
  { name: 'BBEdit', bundles: ['BBEdit'], prefix: 'BBEdit' },
  { name: 'Emacs', bundles: ['Emacs'], prefix: 'Emacs' },
  { name: 'Sublime Text', bundles: ['Sublime Text'], prefix: 'Sublime Text', inside: ['Contents/SharedSupport/bin/subl'], command: 'subl' },
  { name: 'Zed', bundles: ['Zed', 'Zed Preview', 'Zed Nightly'], prefix: 'Zed', inside: ['Contents/MacOS/zed'], command: 'zed' },
  { name: 'Windsurf', bundles: ['Windsurf'], inside: ['Contents/Resources/app/bin/windsurf'] },
  { name: 'Antigravity', bundles: ['Antigravity'], inside: ['Contents/Resources/app/bin/antigravity'] },
  { name: 'Terminal', bundles: [], paths: ['/System/Applications/Utilities/Terminal.app'], appName: 'Terminal', kind: 'terminal' },
  { name: 'iTerm2', bundles: ['iTerm', 'iTerm2'], appName: 'iTerm', kind: 'terminal' },
  { name: 'Kitty', bundles: ['kitty'], appName: 'kitty', kind: 'terminal' },
  { name: 'Ghostty', bundles: ['Ghostty'], appName: 'Ghostty', kind: 'terminal' },
  { name: 'Warp', bundles: ['Warp'], appName: 'Warp', kind: 'terminal' },
  // The Codex app also asks `xcode-select -p`, a process; the bundle alone finds it here.
  { name: 'Xcode', bundles: ['Xcode'], prefix: 'Xcode' },
  ...([
    ['Android Studio', 'studio', 'android studio'], ['IntelliJ IDEA', 'idea', 'intellij idea'], ['Rider', 'rider', 'rider'],
    ['GoLand', 'goland', 'goland'], ['RustRover', 'rustrover', 'rustrover'], ['PyCharm', 'pycharm', 'pycharm'],
    ['WebStorm', 'webstorm', 'webstorm'], ['PhpStorm', 'phpstorm', 'phpstorm'],
  ] as const).map(([name, executable, prefix]): EditorPlace => ({
    name, bundles: [name], prefix: name, inside: [`Contents/MacOS/${executable}`], toolbox: { prefix, executable },
  })),
  { name: 'TextMate', bundles: ['TextMate'], prefix: 'TextMate' },
];
/** App names of detected terminal apps, which open a file's parent directory. */
const TERMINALS = new Set(EDITORS.flatMap(editor => (editor.kind === 'terminal' && editor.appName ? [editor.appName] : [])));
// JetBrains Toolbox installs IDEs under apps/<product>/<channel>/<build>/<name>.app; inspect newest first.
function toolboxBundles(): string[] {
  const below = (folder: string) => {
    try { return fs.readdirSync(folder).sort((a, b) => b.localeCompare(a)).map(name => path.join(folder, name)); } catch { return []; }
  };
  return below(path.join(os.homedir(), 'Library/Application Support/JetBrains/Toolbox/apps'))
    .flatMap(below).flatMap(below).flatMap(below).filter(item => item.toLowerCase().endsWith('.app'));
}
/** Detects installed editors and terminals on this machine without spawning subprocesses. */
function availableEditors(): Editor[] {
  const roots = ['/Applications', path.join(os.homedir(), 'Applications')];
  const listed = new Map<string, string[]>();
  const names = (root: string) => {
    if (!listed.has(root)) {
      let found: string[] = [];
      try { found = fs.readdirSync(root); } catch { /* no such folder */ }
      listed.set(root, found);
    }
    return listed.get(root) as string[];
  };
  const holds = (bundle: string, inside: string[] = []) => fs.existsSync(bundle) && inside.every(item => fs.existsSync(path.join(bundle, item)));
  let toolbox: string[] | null = null;
  return EDITORS.flatMap((editor): Editor[] => {
    const found = (app: string): Editor[] => [{ name: editor.name, app: editor.appName ?? app, ...(editor.kind ? { kind: editor.kind } : {}) }];
    if (editor.paths?.some(item => fs.existsSync(item))) return found(editor.name);
    for (const root of roots) {
      for (const bundle of editor.bundles) if (holds(path.join(root, `${bundle}.app`), editor.inside)) return found(bundle);
    }
    const start = editor.prefix?.toLowerCase();
    if (start) {
      for (const root of roots) {
        for (const entry of names(root)) {
          const lower = entry.toLowerCase();
          if (lower.startsWith(start) && lower.endsWith('.app') && holds(path.join(root, entry), editor.inside)) return [{ name: editor.name, app: entry.slice(0, -4) }];
        }
      }
    }
    const jetbrains = editor.toolbox;
    if (jetbrains) {
      toolbox ??= toolboxBundles();
      const found = toolbox.find(bundle => path.basename(bundle).toLowerCase().startsWith(jetbrains.prefix)
        && fs.existsSync(path.join(bundle, 'Contents/MacOS', jetbrains.executable)));
      if (found) return [{ name: editor.name, app: found }];
    }
    if (editor.command && findCommand(editor.command)) return [{ name: editor.name, app: editor.bundles[0] }];
    return [];
  });
}

// ---- The table ------------------------------------------------------------------------------------------------------

/**
 * Annotates each available repository in a Git status reading with `remotes` (whether `git remote` lists any remote)
 * so Checks is only shown when a remote exists. Records any Git listing error on the repository rather than returning false.
 */
async function withRemotes<T extends { repositories: { available: boolean; error?: string | null }[] }>(reading: T, folders: Folder[]): Promise<T> {
  return { ...reading, repositories: await Promise.all(reading.repositories.map(async (repository, index) => {
    if (!repository.available) return repository;
    const listed = await gitIn(folders[index].path)(['remote']);
    if (listed.failed || listed.status !== 0) return { ...repository, error: repository.error || `Git could not list this folder's remotes: ${listed.failed ?? (listed.stderr.trim() || `it exited with status ${listed.status}`)}.` };
    return { ...repository, remotes: listed.stdout.toString('utf8').trim() !== '' };
  })) };
}

// Files and Git, read in the request's folder (`folderOf`); `others`, the project's other folders, where a read lists them.
const READS: Record<string, (where: Folder, query: URLSearchParams, others: () => Promise<Folder[]>, context?: RequestContext) => unknown> = {
  '/api/files': (where, query, _others, context) => {
    const rawSort = query.get('sort') || 'name';
    const sort: ListSort = rawSort === 'mtime' || rawSort === 'size' || rawSort === 'kind' ? rawSort : 'name';
    return listFolder(where, query.get('path') || '', Number(query.get('offset') || 0), {
      confine: Boolean(context?.remoteClient),
      sort,
      order: query.get('order') === 'desc' ? 'desc' : 'asc',
      foldersFirst: query.get('foldersFirst') !== '0',
      hidden: query.get('hidden') !== '0',
      q: query.get('q') || '',
    });
  },
  // Searches the folder's file index on the engine (`searchFiles`), returning top matches across the folder and the
  // project's other folders. Supports `?query=`, `&limit=` (default 80), `&kind=file|directory`, and `&fuzzy=0`.
  '/api/files/search': async (where, query, others, context) => {
    const words = query.get('query') || '';
    const kind = query.get('kind');
    const options = {
      limit: Number(query.get('limit')) || undefined,
      kind: kind === 'file' || kind === 'directory' ? kind : undefined,
      fuzzy: query.get('fuzzy') !== '0',
      ...(context?.remoteClient ? { confine: true } : {}),
    } as const;
    return { ...await searchFiles(where, words, options), others: await Promise.all((await others()).map(async folder => {
      try { return { folder: folder.path, name: folder.name, ...await searchFiles(folder, words, options) }; }
      catch (error) { return { folder: folder.path, name: folder.name, entries: [], truncated: false, error: (error as Error).message }; }
    })) };
  },
  // Searches file contents in the primary folder and each of the project's other folders; per-folder errors are reported
  // alongside that folder's entry without failing the whole request.
  '/api/files/find': async (where, query, others, context) => {
    const words = query.get('q') || '';
    // Optional `&include=` (comma-separated file-type globs) and `&dir=` (subdirectory) filters.
    const include = (query.get('include') || '').split(',').map(item => item.trim()).filter(Boolean);
    const dir = query.get('dir') || '';
    const options: FindOptions & ConfineOptions = {
      regex: query.get('regex') === '1',
      caseSensitive: query.get('case') === '1',
      ...(include.length ? { include } : {}),
      ...(dir ? { dir } : {}),
      ...(context?.remoteClient ? { confine: true } : {}),
    };
    const found = await findInFiles(where, words, options);
    return {
      ...found,
      others: await Promise.all((await others()).map(async folder => {
        const named = { folder: folder.path, name: folder.name };
        try {
          return { ...named, ...await findInFiles(folder, words, options) };
        } catch (error) {
          return { ...named, matches: [], truncated: false, error: error instanceof Error ? error.message : String(error) };
        }
      })),
    };
  },
  // `?view=changes|commits`: reads Git status across the chat's folder and the project's other folders.
  '/api/git': async (where, query, others) => {
    const view = query.get('view');
    if (view === null) return withRemotes(await workspaceGit([where]), [where]);
    if (view !== 'changes' && view !== 'commits') throw invalid('A view is changes or commits.');
    // Optional `&base=` branch chosen by the user; otherwise `workspaceGit` detects the default base.
    const base = query.get('base') || '';
    const options: { view: GitView; base?: string } = { view, ...(base ? { base } : {}) };
    const folders = [where, ...await others()];
    return withRemotes(await workspaceGit(folders, options), folders);
  },
  // `&base=<ref>` diffs against the branch base (`gitDiffBase`); otherwise diffs working tree or staged changes.
  '/api/git/diff': (where, query) => (query.has('base') ? gitDiffBase(where, query.get('path') || '', query.get('base') || '')
    : gitDiff(where, query.get('path') || '', { staged: query.get('staged') === '1' })),
  '/api/git/branches': where => gitBranches(where),
  // `?job=<id>`: returns `{ text }` with failed step logs for a check job (`checkLog`).
  '/api/checks/log': (where, query) => {
    const job = query.get('job');
    if (!job) throw invalid('Name the check\'s job.');
    return checkLog(where, job, query.get('url') || undefined);
  },
};
// Mutating file and Git routes using the user's own Git and `gh` CLI. Each returns `{}` unless the route returns
// specific data (such as a saved file's mtime/hash or a created PR URL).
const done = async (work: unknown) => { await work; return {}; };
const WRITES: Record<string, (where: Folder, body: Body, context?: RequestContext) => unknown> = {
  // `hash` (the file's SHA-256 from `readText`) avoids false conflicts when mtime changes without content changes.
  '/api/files/write': (where, body, context) => writeText(
    where, body.path as string, body.text as string, body.mtime as number | null | undefined, body.hash as string | null | undefined,
    context?.remoteClient ? { confine: true } : {},
  ),
  // Move to Trash (`{ trashed, reason? }`, with `permanent` fallback), Duplicate/Paste (`{ path }`), and Finder drops (`{ paths }`).
  '/api/files/trash': (where, body, context) => trashEntry(
    where, body.path as string, body.permanent === true, context?.remoteClient ? { confine: true } : {},
  ),
  '/api/files/copy': (where, body, context) => copyEntry(
    where, body.path as string, (body.to as string | undefined) ?? null, context?.remoteClient ? { confine: true } : {},
  ),
  '/api/files/import': (where, body, context) => importEntries(
    where, body.paths as string[], (body.to as string | undefined) ?? '', context?.remoteClient ? { confine: true } : {},
  ),
  // Git fetch and non-interactive merge/rebase continue.
  '/api/git/fetch': where => done(gitFetch(where)),
  '/api/git/continue': (where, body) => {
    if (body.kind !== 'merge' && body.kind !== 'rebase') throw invalid('Continue a merge or a rebase.');
    return done(gitContinue(where, body.kind));
  },
  '/api/git/stage': (where, body) => done(gitStage(where, body.paths as string[])),
  '/api/git/unstage': (where, body) => done(gitUnstage(where, body.paths as string[])),
  '/api/git/revert': (where, body) => done(gitRevert(where, body.paths as string[])),
  // Pull requires no active turn in the folder (`idleIn`). Commit, Push, and Sync are handled earlier in `post`.
  '/api/git/pull': where => done(gitPull(where)),
  '/api/git/force-push': where => done(gitForcePush(where)),
  // `{ kind: 'merge' | 'rebase' }`: aborts an in-progress merge or rebase (requires no active turn).
  '/api/git/abort': (where, body) => {
    if (body.kind !== 'merge' && body.kind !== 'rebase') throw invalid('Abort a merge or a rebase.');
    return done(gitAbort(where, body.kind));
  },
  '/api/git/update-base': (where, body) => {
    const base = typeof body.base === 'string' && body.base.trim() ? body.base.trim() : undefined;
    return gitUpdateFromBase(where, base);
  },
  '/api/git/branch': (where, body) => done(gitBranch(where, body.name as string, body.create as boolean | undefined)),
  // Creates a pull request (supporting `draft` and optional `base` branch) and triggers an async Checks refresh so the
  // chat row picks up the new PR.
  '/api/git/pr': async (where, body) => {
    const base = typeof body.base === 'string' && body.base.trim() ? body.base : null;
    const asked: { title: string; body: string; draft: boolean; base?: string } = {
      title: body.title as string, body: body.body as string, draft: body.draft === true, ...(base ? { base } : {}),
    };
    const made = await gitPr(where, asked);
    void readChecks(where, { refresh: true }).catch(error => sayReadFailure(where.path, error));
    return made;
  },
  // File explorer mutations: create empty file, create directory, rename/move in place.
  '/api/files/create': (where, body, context) => done(createFile(where, body.path as string, context?.remoteClient ? { confine: true } : {})),
  '/api/files/mkdir': (where, body, context) => done(makeFolder(where, body.path as string, context?.remoteClient ? { confine: true } : {})),
  '/api/files/rename': (where, body, context) => done(renameEntry(where, body.path as string, body.to as string, context?.remoteClient ? { confine: true } : {})),
};

// Validates a History session reference (`agent`, `id`, `folder`) against any agent known to the engine.
// `folderless`: a folder of '' passes, for a session whose folder is unknown, which the engine takes only where none is
// needed (`HistoryService.checkSession`).
function sessionOf(poly: Engine, value: { agent: unknown; id: unknown; folder: unknown }, { folderless = false }: { folderless?: boolean } = {}): { agent: HistoryAgent; id: string; folder: string } {
  if (typeof value.agent !== 'string' || !poly.agents().some(item => item.id === value.agent)) throw invalid('Name a known agent.');
  if (typeof value.id !== 'string' || !value.id || typeof value.folder !== 'string' || (!value.folder && !folderless)) throw invalid('Name the session and its folder.');
  return { agent: value.agent, id: value.id, folder: value.folder };
}

const SNIPPET_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}\.css$/;
const SNIPPET_MAX_BYTES = 1024 * 1024;
const SNIPPETS_GUIDE = `# Poly CSS Snippets

Place \`.css\` files in this folder, then enable them under **Settings › Appearance & Keys › CSS snippets** (click **Reload** to pick up new or edited files live).

## Stable hooks (safe to style across releases)

### Root attributes (\`:root\`)
- \`data-theme\`: \`dark\` | \`light\`
- \`data-palette\`: active theme id (e.g. \`poly-dark\`, \`minimax-dark\`, \`catppuccin-mocha\`)
- \`data-contrast\`: \`more\` when Increase contrast is active
- \`data-chat-width\`: \`standard\` | \`wide\` | \`full\`
- \`data-chat-style\`: \`bubbles\` | \`plain\` | \`terminal\`
- \`data-agent-marks\`: \`logo\` | \`color\` | \`tag\` | \`none\`

### Core CSS custom properties
Use \`:root\` for radii, spacing, and typography; use \`:root:root[data-palette]\` (or \`:root:root[data-theme="dark"][data-palette]\`) for colour overrides so they match theme-sheet specificity:
- Surfaces: \`--bg\`, \`--sidebar\`, \`--overlay-bg\`, \`--surface-raised\`, \`--surface-input\`, \`--surface-strong\`, \`--bubble-bg\`, \`--code-bg\`
- Text & accents: \`--fg\`, \`--fg-strong\`, \`--fg-muted\`, \`--fg-faint\`, \`--accent\`, \`--on-accent\`, \`--link\`, \`--focus\`
- Borders: \`--border\`, \`--border-strong\`, \`--input-border\`
- Radii: \`--radius-xs\`, \`--radius-sm\`, \`--radius-md\`, \`--radius-lg\`, \`--radius-xl\`, \`--radius-2xl\`
- Typography: \`--font\`, \`--content-font\`, \`--mono\`, \`--text-xs\`, \`--text-sm\`, \`--text-base\`, \`--text-md\`, \`--text-lg\`, \`--text-heading\`, \`--text-reading\`, \`--code-size\`

### Conversation & composer selectors
- \`.conversation\`, \`.chat-column\`, \`.chat-log\`, \`.turn\`, \`.prompt-pin\`, \`.pin-bar\`
- \`.message\`, \`.message-user\`, \`.message-bubble\`, \`.message-reply\`, \`.message-text\`, \`.message-actions\`
- \`.turn-fold\`, \`.step-line\`, \`.step-file\`, \`.step-detail\`
- \`.composer-place\`, \`.composer\`, \`.composer-box\`, \`.composer-rich\`, \`.composer-input\`

## Not stable
Sidebar, tab-bar, and panel internals change between releases. If a snippet breaks Settings, run **Disable CSS Snippets** from \`⌘K\` or remove the \`.css\` file from this folder.
`;

function snippetsFolder(poly: Engine): string {
  return path.join(poly.dataDir, 'snippets');
}
function listSnippets(poly: Engine): { dir: string; snippets: string[] } {
  const dir = snippetsFolder(poly);
  if (!fs.existsSync(dir)) return { dir, snippets: [] };
  let dirReal: string;
  try {
    dirReal = fs.realpathSync(dir);
    if (!fs.statSync(dirReal).isDirectory()) return { dir, snippets: [] };
  } catch { return { dir, snippets: [] }; }
  const snippets: string[] = [];
  for (const entry of fs.readdirSync(dirReal)) {
    if (!SNIPPET_NAME.test(entry)) continue;
    try {
      const target = fs.realpathSync(path.join(dirReal, entry));
      if (!target.startsWith(`${dirReal}${path.sep}`)) continue;
      const stat = fs.statSync(target);
      if (stat.isFile() && stat.size <= SNIPPET_MAX_BYTES) snippets.push(entry);
    } catch { /* skip unreadable or broken links */ }
  }
  snippets.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
  return { dir, snippets };
}
function readSnippet(poly: Engine, rawName: string): Reply {
  let name: string;
  try { name = decodeURIComponent(rawName); } catch { return json(400, { error: 'Invalid snippet name.' }); }
  if (!SNIPPET_NAME.test(name)) return json(404, { error: 'Not found.' });
  const dir = snippetsFolder(poly);
  let dirReal: string;
  let fileReal: string;
  try {
    dirReal = fs.realpathSync(dir);
    fileReal = fs.realpathSync(path.join(dirReal, name));
    if (!fileReal.startsWith(`${dirReal}${path.sep}`)) return json(404, { error: 'Not found.' });
    const stat = fs.statSync(fileReal);
    if (!stat.isFile()) return json(404, { error: 'Not found.' });
    if (stat.size > SNIPPET_MAX_BYTES) return json(413, { error: 'CSS snippet exceeds 1 MiB limit.' });
  } catch { return json(404, { error: 'Not found.' }); }
  return { status: 200, type: TYPES['.css'], body: fs.readFileSync(fileReal, 'utf8'), headers: { 'Cache-Control': 'no-store' } };
}
async function openSnippetsFolder(poly: Engine): Promise<{ dir: string; snippets: string[] }> {
  const dir = snippetsFolder(poly);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const guide = path.join(dir, 'AGENTS.md');
  try { fs.writeFileSync(guide, SNIPPETS_GUIDE, { encoding: 'utf8', flag: 'wx' }); } catch { /* keep existing guide */ }
  await openExternal(dir);
  return listSnippets(poly);
}

const REMOTE_ACCESS_ADMIN_MSG = 'Manage Remote Access from Poly on your Mac.';
const REMOTE_STAGED_ERR = 'Remote uploads must use staged files.';

function requireLocalAdmin(context?: RequestContext, message = 'This action is only available in Poly on your Mac.'): Reply | null {
  return context?.remoteClient ? json(403, { error: message }) : null;
}

function isRemoteStagedFile(poly: Engine, rawPath: unknown): boolean {
  if (typeof rawPath !== 'string' || !rawPath || rawPath.includes('\0') || !path.isAbsolute(rawPath)) return false;
  const stagedRoot = path.join(poly.dataDir, 'staged-remote');
  let stagedReal: string;
  try {
    stagedReal = fs.realpathSync(stagedRoot);
    if (!fs.statSync(stagedReal).isDirectory()) return false;
  } catch {
    return false;
  }
  const prefix = stagedReal.endsWith(path.sep) ? stagedReal : `${stagedReal}${path.sep}`;
  let fileReal: string;
  try {
    if (!fs.lstatSync(rawPath).isFile()) return false;
    fileReal = fs.realpathSync(rawPath);
  } catch {
    return false;
  }
  if (!fileReal.startsWith(prefix)) return false;
  try {
    return fs.statSync(fileReal).isFile();
  } catch {
    return false;
  }
}

function assertRemoteStagedPath(poly: Engine, rawPath: unknown, context?: RequestContext): Reply | null {
  if (!context?.remoteClient) return null;
  return isRemoteStagedFile(poly, rawPath) ? null : json(403, { error: REMOTE_STAGED_ERR });
}

function assertRemoteStagedPaths(poly: Engine, rawPaths: unknown, context?: RequestContext): Reply | null {
  if (!context?.remoteClient) return null;
  if (!Array.isArray(rawPaths)) return json(403, { error: REMOTE_STAGED_ERR });
  for (const item of rawPaths) {
    if (!isRemoteStagedFile(poly, item)) return json(403, { error: REMOTE_STAGED_ERR });
  }
  return null;
}

function assertRemoteCompareImages(poly: Engine, body: Body, context?: RequestContext): Reply | null {
  if (!context?.remoteClient || !Array.isArray(body.images)) return null;
  for (const item of body.images) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    if (entry.path !== undefined) {
      const blocked = assertRemoteStagedPath(poly, entry.path, context);
      if (blocked) return blocked;
    }
  }
  return null;
}

export function sanitizeConnectionForRemote(s: ConnectionStatus): Pick<ConnectionStatus, 'id' | 'name' | 'state' | 'on'> & { color?: string } {
  return {
    id: s.id,
    name: s.name,
    state: s.state,
    on: s.on,
    ...(s.color ? { color: s.color } : {}),
  };
}

function sanitizeSpeechStatusForRemote(status: Awaited<ReturnType<Engine['speech']['status']>>) {
  const { hardwareBackends: _hardwareBackends, ...rest } = status;
  return {
    ...rest,
    settings: {
      ...status.settings,
      customCommand: '',
      cloudBaseUrl: '',
      cleanup: {
        ...status.settings.cleanup,
        customCommand: '',
        cloudBaseUrl: '',
      },
    },
    models: status.models.map(({ path: _path, reusedFrom: _reusedFrom, ...model }) => ({
      ...model,
      ...(model.custom ? { description: 'Linked local GGUF' } : {}),
    })),
    keys: {},
  };
}

function sanitizeSettingsForRemote(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const {
    worktreeRoot: _worktreeRoot,
    worktreeRootDefault: _worktreeRootDefault,
    projectlessFolder: _projectlessFolder,
    programs: _programs,
    connections,
    ...rest
  } = raw as Record<string, unknown>;
  if (Array.isArray(connections)) {
    return {
      ...rest,
      connections: connections.map(item => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
        const c = item as Record<string, unknown>;
        return {
          id: c.id,
          name: c.name,
          on: c.on,
          ...(typeof c.color === 'string' && c.color ? { color: c.color } : {}),
        };
      }),
    };
  }
  return rest;
}

function assertRemoteProjectFolder(poly: Engine, projectId: string, folder: unknown, context?: RequestContext): Reply | null {
  if (!context?.remoteClient || folder === undefined) return null;
  if (typeof folder !== 'string' || !folder) return requireLocalAdmin(context);
  const project = poly.projects().find(item => item.id === projectId);
  if (!project) return requireLocalAdmin(context);
  const allowed = project.path === folder || project.folders.some(item => item.path === folder);
  return allowed ? null : requireLocalAdmin(context);
}

function requireChatTerminal(poly: Engine, terminalId: string, context?: RequestContext): Reply | null {
  if (!context?.remoteClient) return null;
  const remoteHost = poly.remotes.machineOf({ terminal: terminalId });
  if (remoteHost) {
    const chat = poly.remotes.chatOfTerminal(terminalId);
    return chat ? null : requireLocalAdmin(context);
  }
  try {
    const info = poly.terminals.info(terminalId);
    return info.chat ? null : requireLocalAdmin(context);
  } catch {
    return null;
  }
}

function assertRemoteForwardedFileRequest(poly: Engine, remoteHost: string, url: URL, body: Body | undefined, context?: RequestContext): Reply | null {
  if (!context?.remoteClient) return null;
  const where = url.pathname;
  if (where !== '/api/files' && !where.startsWith('/api/files/')) return null;
  const query = url.searchParams;
  const chatId = query.get('chatId') || query.get('chat');
  const projectId = query.get('projectId') || query.get('project');
  if (!chatId && !projectId) return json(403, { error: 'Remote file requests require a chat or project.' });
  const askedFolder = query.get('folder');
  if (askedFolder) {
    if (projectId) {
      const folderBlocked = assertRemoteProjectFolder(poly, projectId, askedFolder, context);
      if (folderBlocked) return folderBlocked;
    } else {
      const allowed = poly.projects().some(p => p.connection === remoteHost && (p.path === askedFolder || p.folders.some(f => f.path === askedFolder)));
      if (!allowed) return requireLocalAdmin(context);
    }
  }
  if (!body) {
    const qPath = query.get('path') || '';
    const qDir = query.get('dir') || '';
    if (!isSafeRemoteRelativePath(qPath) || !isSafeRemoteRelativePath(qDir)) {
      return json(403, { error: 'Remote clients may only access files inside the project folder.' });
    }
    return null;
  }
  if (where === '/api/files/import') return requireLocalAdmin(context);
  if (where === '/api/files/copy' || where === '/api/files/rename' || where === '/api/files/trash') {
    const clean = typeof body.path === 'string' ? body.path.replace(/\/+$/, '') : '';
    if (!clean || clean.split('/').every(part => !part || part === '.')) {
      return json(403, { error: 'Remote clients may only access files inside the project folder.' });
    }
  }
  if (body.path !== undefined && (typeof body.path !== 'string' || !isSafeRemoteRelativePath(body.path))) {
    return json(403, { error: 'Remote clients may only access files inside the project folder.' });
  }
  if (body.to !== undefined && body.to !== null && (typeof body.to !== 'string' || !isSafeRemoteRelativePath(body.to))) {
    return json(403, { error: 'Remote clients may only access files inside the project folder.' });
  }
  return null;
}

function hasNonEmptyTerminalOverride(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.length > 0;
  return true;
}

function resolveConfinedTerminalCwd(poly: Engine, chatId: string, body: Body, context: RequestContext): { cwd: string } | { blocked: Reply } {
  let chatRoot: string;
  try {
    chatRoot = fs.realpathSync(place(poly, chatId, null, null).where.path);
  } catch {
    return { blocked: json(403, { error: 'The project folder is unavailable.' }) };
  }
  const hasCwd = body.cwd !== undefined && body.cwd !== null && body.cwd !== '';
  const requested = hasCwd ? body.cwd : body.folder;
  if (requested === undefined || requested === null || requested === '') return { cwd: chatRoot };
  if (typeof requested !== 'string' || requested.includes('\0') || requested === '~' || requested.startsWith('~/')) {
    return { blocked: requireLocalAdmin(context)! };
  }
  const trimmed = requested.trim();
  if (!trimmed) return { cwd: chatRoot };
  const candidate = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(chatRoot, trimmed);
  let targetReal: string;
  try {
    targetReal = fs.realpathSync(candidate);
  } catch {
    return { blocked: requireLocalAdmin(context)! };
  }
  const fold = (value: string) => (process.platform === 'darwin' ? value.toLowerCase() : value);
  const rootFold = fold(chatRoot);
  const targetFold = fold(targetReal);
  const rootPrefix = rootFold.endsWith(path.sep) ? rootFold : `${rootFold}${path.sep}`;
  if (targetFold !== rootFold && !targetFold.startsWith(rootPrefix)) {
    return { blocked: requireLocalAdmin(context)! };
  }
  try {
    if (!fs.statSync(targetReal).isDirectory()) return { blocked: requireLocalAdmin(context)! };
  } catch {
    return { blocked: requireLocalAdmin(context)! };
  }
  return { cwd: targetReal };
}

/** Every GET but the event stream. */
export async function get(poly: Engine, url: URL, asked: Asked = {}, context?: RequestContext): Promise<Reply> {
  if (url.pathname === '/api/schedules') return json(200, poly.schedules());
  const where = url.pathname;
  const query = url.searchParams;
  if (where === '/' || where === '/index.html') return page();
  if (where === '/pair') return page('pair.html');
  if (STATIC.has(where)) {
    const full = path.join(PUBLIC, where);
    if (!fs.existsSync(full)) return json(404, { error: 'Not found.' });
    const type = TYPES[path.extname(where)];
    return { status: 200, type, body: type === 'image/png' ? fs.readFileSync(full) : fs.readFileSync(full, 'utf8'), headers: STATIC_HEADERS[where] };
  }
  if (where === '/favicon.ico') return { status: 204, type: '', body: '' };
  if (where === '/api/remote-access/session') {
    return json(200, poly.remoteAccessSession(context?.remoteClient?.deviceId ?? null));
  }
  if (where === '/api/remote-access') {
    return requireLocalAdmin(context, REMOTE_ACCESS_ADMIN_MSG) ?? json(200, await poly.remoteAccessStatus());
  }
  if (where === '/api/speech/status') {
    const status = await poly.speech.status();
    return json(200, context?.remoteClient ? sanitizeSpeechStatusForRemote(status) : status);
  }
  if (where === '/api/unread') return json(200, { ids: poly.unreadIds() });
  // Merges local projects with live status and chats from connected remote machines (`listReply`).
  if (where === '/api/projects') return listReply(await projectList(poly), query.get('unless'));
  // Public provider catalogue offered in Settings › Agents (`provider-catalogue.ts`); `?connection=<id>` reads a remote
  // machine's catalogue.
  if (where === '/api/provider-catalogue') {
    return query.get('connection') ? carried(poly, query.get('connection')!, url, undefined, {}, context) : json(200, (await import('../src/final-machines/provider-catalogue.ts')).publicCatalogue());
  }
  if (where === '/api/native-config') {
    const remote = query.get('connection') || machineFor(poly, url);
    if (remote) return carried(poly, remote, url, undefined, {}, context);
    return json(200, await poly.nativeConfig(query.has('chatId') || query.has('projectId') ? folderOf(poly, url, context).where.path : undefined));
  }
  // A provider's several keys by id, name and state, never a key (`src/final-machines/keys.ts`); `?connection=<id>`: that
  // machine's, kept by its engine in its own data folder.
  if (where === '/api/provider-keys') {
    return requireLocalAdmin(context) ?? (query.get('connection') ? carried(poly, query.get('connection')!, url, undefined, {}, context) : json(200, poly.providerKeys()));
  }
  // A key-carrying agent's key window (OpenCode, Kilo, Pi): `final-machines/agent-keys.ts`.
  if (where.startsWith('/api/agent-models/')) return query.get('connection') ? carried(poly, query.get('connection')!, url, undefined, {}, context) : json(200, await poly.agentModels({ agent: decodeURIComponent(where.slice('/api/agent-models/'.length)) }));
  if (where.startsWith('/api/agent-keys/')) {
    return requireLocalAdmin(context) ?? (query.get('connection') ? carried(poly, query.get('connection')!, url, undefined, {}, context) : json(200, await poly.agentKeys(decodeURIComponent(where.slice('/api/agent-keys/'.length)))));
  }
  if (where === '/api/settings') {
    if (query.get('connection')) {
      const reply = await carried(poly, query.get('connection')!, url, undefined, {}, context);
      if (!context?.remoteClient || reply.status >= 300) return reply;
      return json(reply.status, sanitizeSettingsForRemote(answerOf(reply)));
    }
    const settings = poly.settings();
    return json(200, context?.remoteClient ? sanitizeSettingsForRemote(settings) : settings);
  }
  if (where === '/api/appearance/snippets') return json(200, listSnippets(poly));
  if (where.startsWith('/api/appearance/snippets/')) return readSnippet(poly, where.slice('/api/appearance/snippets/'.length));
  if (where === '/api/frame/storage') return url.searchParams.get('connection') ? carried(poly, url.searchParams.get('connection')!, url, undefined, {}, context) : json(200, await poly.storageUsage());
  // `?connection=<id>` forwards machine-scoped reads (agents, running counts, History, import sources) to that remote
  // machine's engine.
  const machine = query.get('connection');
  // Live computer-use viewer endpoints.
  if (where === '/api/cua/status') return requireLocalAdmin(context) ?? (machine ? carried(poly, machine, url, undefined, {}, context) : json(200, await poly.cuaStatus()));
  if (where === '/api/cua/frame') return requireLocalAdmin(context) ?? (machine ? carried(poly, machine, url, undefined, {}, context) : json(200, await poly.cuaFrame()));
  // One group alone with `?from=`, so that each shows or fails as its own read ends.
  if (where === '/api/import') {
    const blocked = requireLocalAdmin(context);
    if (blocked) return blocked;
    if (machine) return carried(poly, machine, url, undefined, {}, context);
    const sources = await poly.importSources((query.get('from') || undefined) as Parameters<Engine['importSources']>[0]);
    // Annotate Codex remote projects with matching local connection ids by SSH host alias.
    const remote = (sources as { remoteProjects?: { host: string }[] }).remoteProjects;
    if (!Array.isArray(remote)) return json(200, sources);
    const connections = poly.remotes.list();
    return json(200, { ...sources, remoteProjects: remote.map(item => ({ ...item, connection: connections.find(connection => connection.host === item.host)?.id ?? null })) });
  }
  if (where === '/api/agents') return machine ? carried(poly, machine, url, undefined, {}, context) : json(200, poly.agents());
  // Local running counts (remote work survives Mac Quit), or a single host's live count with `?connection=<id>`.
  if (where === '/api/running') return machine ? carried(poly, machine, url, undefined, { atOnce: true }, context).catch(unlessGone(json(200, { chats: 0, background: 0, terminals: 0, away: true }))) : json(200, poly.running());
  // Merges search hits across local and connected remote machines; `projectId` queries only its owning machine.
  if (where === '/api/search') return search(poly, url, context);
  // `Editor[]`: installed editors and terminals on this machine.
  if (where === '/api/editors') return json(200, availableEditors());
  // `ConnectionStatus[]`: configured remote SSH connections (sanitized for paired remote clients).
  if (where === '/api/connections') {
    const list = poly.remotes.list();
    return json(200, context?.remoteClient ? list.map(sanitizeConnectionForRemote) : list);
  }
  // Internal local-only mailbox endpoints used by the Mac engine over SSH to reach this machine's chats without recursion.
  if (where === '/api/mailbox/chats') return requireLocalAdmin(context) ?? json(200, poly.localMailboxChats());
  if (where === '/api/mailbox/messages') {
    const blocked = requireLocalAdmin(context);
    if (blocked) return blocked;
    const chatId = query.get('chat') || '';
    if (!chatId) throw invalid('Name the chat by its id.');
    return json(200, await poly.localMailboxMessages(chatId));
  }
  // `ChatSummary[]`: chats for the History view.
  if (where === '/api/history/chats') return json(200, machine ? await theirChats(poly, machine) : poly.historyChats());
  // `?agent=<id>`: `HistorySession[]`, the sessions of that agent the listed chats hold (⌘K's lookup of an ID).
  if (where === '/api/history/sessions') {
    if (machine) return carried(poly, machine, url, undefined, {}, context);
    const agent = query.get('agent');
    if (typeof agent !== 'string' || !poly.agents().some(item => item.id === agent)) throw invalid('Name a known agent.');
    return json(200, await poly.historySessions(agent));
  }
  // `?q=&scope=all|none|folder|project&folder=&project=&sessions=0|1&sort=&hideAgents=a,b&hideKinds=a,b&hideEmpty=1&offset=&limit=&fresh=1&version=&wait=1`:
  // `HistoryList`, one page of the machine's CLI sessions from its own index.
  if (where === '/api/history/list') {
    if (machine) return carried(poly, machine, url, undefined, {}, context);
    const list = (name: string) => (query.get(name) || '').split(',').filter(Boolean);
    const scope = query.get('scope') || 'all';
    const sort = query.get('sort') || 'updated';
    if (!['all', 'none', 'folder', 'project'].includes(scope) || !['updated', 'created', 'name', 'size'].includes(sort)) throw invalid('Name a History scope and sort.');
    const number = (name: string, fallback: number) => { const value = Number(query.get(name) ?? fallback); return Number.isInteger(value) && value >= 0 ? value : fallback; };
    return json(200, await poly.historyList({
      q: query.get('q') || '', scope: scope as 'all', folder: query.get('folder'), project: query.get('project'), sessions: query.get('sessions') !== '0',
      sort: sort as 'updated', hiddenAgents: list('hideAgents'), hiddenKinds: list('hideKinds'), hideEmpty: query.get('hideEmpty') === '1',
      offset: number('offset', 0), limit: Math.min(number('limit', 250) || 250, 5000), fresh: query.get('fresh') === '1', version: query.get('version'), wait: query.get('wait') === '1',
    }));
  }
  // `?agent=&id=&folder=`: `{ lastMessage, lastReply }`.
  if (where === '/api/history/preview') {
    if (machine) return carried(poly, machine, url, undefined, {}, context);
    return json(200, await poly.historyPreview(sessionOf(poly, { agent: query.get('agent'), id: query.get('id'), folder: query.get('folder') }, { folderless: true })));
  }
  if (where === '/api/git/github-repos') {
    if (machine) return carried(poly, machine, url, undefined, {}, context);
    return json(200, await poly.listGithubRepos(query.has('limit') ? Number(query.get('limit')) : undefined));
  }
  if (where === '/api/integrations') {
    if (context?.remoteClient && query.get('kind') !== 'provider') {
      return requireLocalAdmin(context)!;
    }
    const host = machine || machineFor(poly, url);
    if (host) {
      const reply = await carried(poly, host, url, undefined, {}, context);
      if (!context?.remoteClient || reply.status >= 300) return reply;
      const data = answerOf<Record<string, unknown>>(reply);
      if (data && typeof data === 'object' && !Array.isArray(data)) {
        const { file: _ignoredFile, ...safe } = data;
        return json(reply.status, safe);
      }
      return reply;
    }
    const result = await poly.integrations(
      { kind: query.get('kind'), agent: query.get('agent') || 'codex', action: 'list' } as Parameters<Engine['integrations']>[0],
      query.get('projectId') || undefined,
      { fresh: query.get('fresh') === '1' },
    );
    if (context?.remoteClient && result && typeof result === 'object' && !Array.isArray(result)) {
      const { file: _ignoredFile, ...safe } = result as Record<string, unknown>;
      return json(200, safe);
    }
    return json(200, result);
  }
  if (where === '/api/project-ports') {
    const host = machineFor(poly, url);
    return host ? carried(poly, host, url, undefined, {}, context) : json(200, await poly.projectPorts(query.get('projectId') || ''));
  }
  if (where === '/api/ssh-hosts') return requireLocalAdmin(context) ?? json(200, await poly.discoverHosts());
  if (machine && where.startsWith('/api/providers/')) return carried(poly, machine, url, undefined, {}, context);
  if (where === '/api/host-agents') return machine ? carried(poly, machine, url, undefined, {}, context) : json(200, await poly.hostAgents());
  if (where === '/api/folders') return requireLocalAdmin(context) ?? (machine ? carried(poly, machine, url, undefined, {}, context) : json(200, await poly.listFolders(query.get('path') || '~')));
  if (where === '/api/unreadable-chats') {
    const host = query.get('connection');
    return host ? carried(poly, host, url, undefined, {}, context) : json(200, poly.unreadableChats());
  }
  if (where === '/api/sitrep') return json(200, await poly.sitrep());
  const agentSetting = /^\/api\/agents\/([^/]+)\/default-permissions$/.exec(where);
  if (agentSetting) {
    const agent = segment(agentSetting[1]);
    const host = machine || machineFor(poly, url);
    if (host) return carried(poly, host, url, undefined, {}, context);
    const chatId = query.get('chatId') || undefined;
    if (chatId) folderOf(poly, url, context);
    return json(200, await poly.integrations({ kind: 'permissions', agent, action: 'list', ...(chatId ? { chatId } : {}) } as unknown as Parameters<Engine['integrations']>[0], query.get('projectId') || undefined));
  }
  if (where === '/api/files/cli-folders') return requireLocalAdmin(context) ?? json(200, cliFolders());
  if (where === '/api/files/exists') {
    const remote = (!context?.remoteClient ? machine : null)
      || machineFor(poly, url)
      || (query.get('chat') ? poly.remotes.machineOf({ chat: query.get('chat')! }) : null)
      || (query.get('project') ? poly.projects().find(item => item.id === query.get('project'))?.connection ?? null : null);
    if (remote) {
      if (context?.remoteClient) {
        const blocked = assertRemoteForwardedFileRequest(poly, remote, url, undefined, context);
        if (blocked) return blocked;
        const cleanUrl = new URL(url.href);
        cleanUrl.searchParams.delete('cwd');
        return carried(poly, remote, cleanUrl, undefined, {}, context);
      }
      return carried(poly, remote, url, undefined, {}, context);
    }
    return fileExists(poly, url, context);
  }
  if (context?.remoteClient && (where === '/api/history/resume-command' || /^\/api\/chats\/[^/]+\/subagents\/[^/]+\/resume-command$/.test(where))) {
    return requireLocalAdmin(context)!;
  }
  const terminalGet = /^\/api\/terminals\/([^/]+)$/.exec(where);
  if (terminalGet) {
    const blocked = requireChatTerminal(poly, segment(terminalGet[1]), context);
    if (blocked) return blocked;
  }
  const there = machineFor(poly, url) || (!context?.remoteClient && machine && (where === '/api/files' || OPENED.has(where)) ? machine : null);
  if (where === '/api/files/raw') {
    // The PDF iframe must be able to read refusals too. It cannot see HTTP status, so include it in
    // the JSON even when an older remote sent only an error message. Leave successful streams intact.
    try {
      if (there) {
        const blocked = assertRemoteForwardedFileRequest(poly, there, url, undefined, context);
        if (blocked) return blocked;
        const reply = await carried(poly, there, url, undefined, asked, context);
        if (reply.status >= 400 && reply.type.startsWith('application/json')) answerOf(reply);
        return reply;
      }
      const file = await readRaw(fileRequestFolder(poly, url, context).where, query.get('path') || '', opening(query, context));
      return file.type === 'application/pdf' ? { ...bytes(file), headers: PDF_HEADERS } : bytes(file);
    } catch (error) {
      return { ...errorReply(error, true), headers: PDF_HEADERS };
    }
  }
  // Forward all remaining project-, chat-, and terminal-scoped GET requests to their owning remote machine.
  if (there) {
    const blocked = assertRemoteForwardedFileRequest(poly, there, url, undefined, context);
    if (blocked) return blocked;
    const forwardUrl = context?.remoteClient && where === '/api/files/asset'
      ? (() => { const next = new URL(url.href); next.searchParams.delete('root'); return next; })()
      : url;
    return carried(poly, there, forwardUrl, undefined, asked, context);
  }
  // `{ reading: ChecksReading | null }`; `&refresh=1` refreshes via the user's `gh` or `glab` CLI.
  if (where === '/api/checks') return json(200, { reading: await poly.checksReading(folderOf(poly, url, context).where, query.get('chatId'), query.get('refresh') === '1') });
  const hooks = /^\/api\/chats\/([^/]+)\/hooks$/.exec(where);
  if (hooks) return json(200, await poly.reviewHooks(segment(hooks[1])));
  // Returns raw file bytes directly with metadata headers (`X-Poly-Mtime`, `X-Poly-Hash`, `X-Poly-Encoding`).
  if (where === '/api/files/read') {
    const file = await readText(fileRequestFolder(poly, url, context).where, query.get('path') || '', opening(query, context));
    return { status: 200, type: 'application/octet-stream', body: file.bytes, headers: {
      'Content-Length': String(file.size), 'X-Poly-Mtime': String(file.mtime), 'X-Poly-Hash': file.hash, 'X-Poly-Encoding': file.encoding,
    } };
  }
  if (Object.hasOwn(READS, where)) {
    const { where: folder, others } = where === '/api/files' ? fileRequestFolder(poly, url, context) : folderOf(poly, url, context);
    return json(200, await READS[where](folder, query, others, context));
  }
  // `?chatId=&source=unstaged|staged|base|commit|turn[&ref=...]`: `GitPatch`.
  if (where === '/api/review/worktrees') return machine ? carried(poly, machine, url, undefined, {}, context) : json(200, await poly.reviewWorktrees());
  if (where === '/api/git/review-display') return json(200, await poly.gitReviewDisplay(folderOf(poly, url, context).where, {
    source: query.get('source') as GitPatchSource, ref: query.get('ref') || undefined, path: query.get('path') || undefined,
    ignoreWhitespace: query.get('ignoreWhitespace') === '1', words: query.get('words') === '1',
  }));
  if (where === '/api/git/apply-command') return json(200, await poly.gitApplyCommand(folderOf(poly, url, context).where, {
    source: query.get('source') as GitPatchSource, ref: query.get('ref') || undefined,
  }));
  if (where === '/api/git/pdf') {
    const data = await poly.gitReviewPdf(folderOf(poly, url, context).where, {
      path: query.get('path') || '', oldPath: query.get('oldPath') || undefined,
      source: query.get('source') as GitPatchSource, ref: query.get('ref') || undefined, side: query.get('side') as 'old' | 'new',
    });
    if (query.get('metadata') === '1') return json(200, { available: data !== null, bytes: data?.length ?? null });
    return data ? { ...bytes({ type: 'application/pdf', data }), headers: PDF_HEADERS } : { status: 204, type: '', body: '' };
  }
  if (where === '/api/git/patch') {
    return json(200, await poly.gitPatch(folderOf(poly, url, context).where, { source: query.get('source') as GitPatchSource, ref: query.get('ref') || undefined }));
  }
  // `?chatId=&path=[&oldPath=]&source=[&ref=]`: `GitContents`.
  if (where === '/api/git/contents') {
    const asked = { path: query.get('path') || '', oldPath: query.get('oldPath') || undefined, source: query.get('source') as GitPatchSource, ref: query.get('ref') || undefined };
    return json(200, await poly.gitContents(folderOf(poly, url, context).where, asked));
  }
  // `?chatId=`: `{ comments: PrComment[] }`.
  if (where === '/api/checks/comments') return json(200, await poly.linkedPrComments(folderOf(poly, url, context).where, query.get('chatId')));
  if (where === '/api/checks/context') return json(200, await poly.prContext(folderOf(poly, url, context).where, query.get('url') || ''));
  if (where === '/api/checks/detail') return json(200, await poly.reviewDetail(folderOf(poly, url, context).where, query.get('url') || ''));
  if (where === '/api/checks/bases') return json(200, await poly.prBases(folderOf(poly, url, context).where));
  if (where === '/api/checks/instructions') return json(200, { text: poly.reviewInstructions() });
  if (where === '/api/files/asset') {
    const root = context?.remoteClient ? undefined : (query.get('root') || undefined);
    const file = await readAsset(fileRequestFolder(poly, url, context).where, query.get('path') || '', { ...opening(query, context), ...(root ? { root } : {}) });
    return { ...bytes(file), headers: ASSET_HEADERS };
  }
  // Session listing and preview live under `/api/history/*`, scoped by the session's folder.
  if (where === '/api/files/media') return media(await openMedia(fileRequestFolder(poly, url, context).where, query.get('path') || '', opening(query, context)), asked.range);
  if (where === '/api/files/blame') {
    const folder = folderOf(poly, url, context).where;
    const rel = query.get('path') || '';
    if (context?.remoteClient) fileLocation(folder, rel, { confine: true });
    return json(200, await poly.fileBlame(folder, rel));
  }
  if (where === '/api/files/github') {
    const folder = folderOf(poly, url, context).where;
    const rel = query.get('path') || '';
    if (context?.remoteClient) fileLocation(folder, rel, { confine: true });
    return json(200, { url: await poly.fileGithub(folder, rel) });
  }
  if (where === '/api/files/repository-path') {
    const folder = folderOf(poly, url, context).where;
    const rel = query.get('path') || '';
    if (context?.remoteClient) fileLocation(folder, rel, { confine: true });
    return json(200, { path: await poly.fileRepositoryPath(folder, rel) });
  }
  if (where === '/api/terminal-shells') return machine ? carried(poly, machine, url, undefined, {}, context) : json(200, poly.terminalShells());
  const project = /^\/api\/projects\/([^/]+)\/chats$/.exec(where);
  if (project) return json(200, poly.chats(segment(project[1]), { archived: query.get('archived') === '1' }));
  // `WorktreeStart`: whether a new chat in this project can start in a worktree.
  const start = /^\/api\/projects\/([^/]+)\/worktree$/.exec(where);
  if (start) return json(200, await poly.worktreeStart(segment(start[1])));
  const projectPrs = /^\/api\/projects\/([^/]+)\/prs$/.exec(where);
  if (projectPrs) return json(200, await poly.listProjectPrs(segment(projectPrs[1]), query.get('query') || ''));
  // `?agent=`: `CommandsAnswer` for a project before a chat exists.
  const listed = /^\/api\/projects\/([^/]+)\/commands$/.exec(where);
  if (listed) return json(200, await poly.projectCommands(segment(listed[1]), query.get('agent') as Agent));
  const image = /^\/api\/chats\/([^/]+)\/images\/([^/]+)$/.exec(where);
  if (image) return bytes(poly.image(segment(image[1]), segment(image[2])));
  const output = /^\/api\/chats\/([^/]+)\/tasks\/([^/]+)\/output$/.exec(where);
  if (output) return json(200, await poly.taskOutput(segment(output[1]), segment(output[2])));
  const sub = /^\/api\/chats\/([^/]+)\/subagents\/([^/]+)$/.exec(where);
  if (sub) return json(200, await poly.subagent(segment(sub[1]), segment(sub[2])));
  // Chat-scoped Codex reads: `FolderTrust`, `Plugin[]`, and `CodexMemories`.
  const chatRead = /^\/api\/chats\/([^/]+)\/(trust|plugins|memories)$/.exec(where);
  if (chatRead) {
    const id = segment(chatRead[1]);
    return json(200, chatRead[2] === 'trust' ? await poly.folderTrust(id) : chatRead[2] === 'memories' ? await poly.codexMemories(id) : await poly.plugins(id));
  }
  const locations = /^\/api\/chats\/([^/]+)\/locations$/.exec(where);
  if (locations) return json(200, poly.chatLocations(segment(locations[1])));
  if (where === '/api/history/resume-command') {
    const blocked = requireLocalAdmin(context);
    if (blocked) return blocked;
    if (machine) return resumeThere(poly, machine, url, undefined, context);
    const asked = sessionOf(poly, { agent: query.get('agent'), id: query.get('id'), folder: query.get('folder') });
    return json(200, await poly.historyResume(asked));
  }
  if (where === '/api/issue' || where === '/api/git/reference') {
    const ref = where === '/api/issue' ? query.get('ref') || '' : `${query.get('kind') === 'merge' ? '!' : '#'}${query.get('number') || ''}`;
    if (!/^[#!]\d{1,10}$/.test(ref)) throw invalid('Name an issue or a pull request by its number, as #123 or !123.');
    return json(200, await issueContext(folderOf(poly, url, context).where, ref));
  }
  if (where === '/api/git/references') return json(200, await listReferences(folderOf(poly, url, context).where, query.get('query') || ''));
  const trees = /^\/api\/projects\/([^/]+)\/trees$/.exec(where);
  if (trees) return json(200, await poly.projectTrees(segment(trees[1])));
  const engineChat = /^\/api\/chats\/([^/]+)\/(checkpoints|sessions|notes|brief-pins|sitrep|subagents\/([^/]+)\/resume-command)$/.exec(where);
  if (engineChat) {
    const id = segment(engineChat[1]);
    if (engineChat[2] === 'checkpoints') return json(200, await poly.checkpoints(id));
    if (engineChat[2] === 'sessions') return json(200, await poly.chatSessions(id));
    if (engineChat[2] === 'notes') return json(200, await poly.chatNotes(id));
    if (engineChat[2] === 'brief-pins') return json(200, await poly.briefPins(id));
    if (engineChat[2] === 'sitrep') return json(200, await poly.chatSitrep(id));
    return requireLocalAdmin(context) ?? json(200, await poly.subagentResumeCommand(id, segment(engineChat[3])));
  }
  const chat = /^\/api\/chats\/([^/]+)(\/brief|\/terminals|\/mcp|\/worktree|\/commands|\/output)?$/.exec(where);
  if (chat) {
    const id = segment(chat[1]);
    // `?seq=`: returns a step's full persisted output when expanded (`outputLength`).
    if (chat[2] === '/output') return json(200, await poly.stepOutput(id, Number(query.get('seq'))));
    if (chat[2] === '/brief') return json(200, await poly.previewBrief(id, (query.get('agent') || undefined) as Agent | undefined));
    // `CommandsAnswer` for a chat; `?agent=` selects the composer's current agent, defaulting to the chat's agent.
    if (chat[2] === '/commands') return json(200, await poly.commands(id, (query.get('agent') || undefined) as Agent | undefined));
    // Reopens persisted terminal tabs on first access before returning the chat's terminal list.
    if (chat[2] === '/terminals') return json(200, poly.terminals.restore(id));
    // `WorktreeState`: current worktree status and recovery info.
    if (chat[2] === '/worktree') return json(200, await poly.worktreeState(id));
    // `McpServer[]`: live MCP server statuses from the chat's active agent process.
    if (chat[2] === '/mcp') return json(200, await poly.mcpServers(id));
    const range: import('../src/contract.ts').RecordRange = {};
    for (const name of ['after', 'before', 'limit'] as const) if (query.has(name)) range[name] = Number(query.get(name));
    if (query.get('window') === '1') {
      range.window = true;
      if (query.get('history') === '1') range.history = true;
      if (query.get('changes') === 'last') range.changes = 'last';
      for (const name of ['messageId', 'turnId', 'briefs', 'prompts'] as const) if (query.has(name)) range[name] = query.get(name)!;
    }
    let page: Awaited<ReturnType<Engine['records']>>;
    try {
      page = await poly.records(id, range);
    } catch (error) {
      if (error instanceof PolyError && error.code === 'not-found') {
        const remotes = connected(poly);
        if (remotes.length) {
          const replies = await Promise.allSettled(remotes.map(remote => carried(poly, remote, url, undefined, {}, context)));
          for (const result of replies) {
            if (result.status === 'fulfilled' && result.value.status === 200) return result.value;
          }
        }
      }
      throw error;
    }
    return json(200, { chat: await poly.chat(id, range.window), ...page });
  }
  const terminal = /^\/api\/terminals\/([^/]+)$/.exec(where);
  if (terminal) {
    const id = segment(terminal[1]);
    return json(200, { info: poly.terminals.info(id), ...poly.terminals.snapshot(id) });
  }
  // Models and usage probes; an ACP agent's models are its settings list (`acpModels`: `wait=1` waits for a slow list
  // under way). `first=1` skips re-reading if already cached this run.
  const compareGet = /^\/api\/compare\/([^/]+)$/.exec(where);
  if (compareGet) {
    const group = segment(compareGet[1]);
    const remote = machine || poly.remotes.machineOf({ group });
    return remote ? carried(poly, remote, url, undefined, {}, context) : json(200, await poly.compareStatus(group));
  }
  const navigation = /^\/api\/chats\/([^/]+)\/navigation$/.exec(where);
  if (navigation) return json(200, await poly.conversationNavigation(segment(navigation[1]), query.get('window') === '1', query.get('all') === '1', query.get('trace') === '1'));
  async function conversationUsage(agent: Agent, options: Parameters<typeof providerUsage>[1]) {
    const answer = await providerUsage(agent, options);
    if (answer.reading || answer.account) poly.observeConversationUsage(agent, answer.reading ?? null, answer.account);
    return answer;
  }
  const probe = /^\/api\/providers\/([^/]+)\/(models|usage)$/.exec(where);
  if (probe) {
    const agent = segment(probe[1]);
    if (!poly.agents().some(item => item.id === agent)) throw new PolyError('not-found', 'No such agent.');
    const options = {
      workspace: query.has('projectId') ? projectById(poly, query.get('projectId')).path : undefined,
      refresh: query.get('refresh') === '1', first: query.get('first') === '1',
    };
    if (probe[2] === 'models' && agent !== 'antigravity' && poly.agents().some(item => item.id === agent && item.kind === 'acp')) {
      const acpOptions = { refresh: options.refresh, wait: query.get('wait') === '1', force: query.get('force') === '1', workspace: options.workspace };
      return json(200, await poly.acpModels(agent, acpOptions));
    }
    return json(200, probe[2] === 'models' ? await listModels(agent, options) : await conversationUsage(agent, options));
  }
  return json(404, { error: 'Not found.' });
}

export async function post(poly: Engine, url: URL, body: Body, context?: RequestContext): Promise<Reply> {
  const where = url.pathname;
  if (where === '/api/remote-access/settings') {
    return requireLocalAdmin(context, REMOTE_ACCESS_ADMIN_MSG) ?? json(200, await poly.updateRemoteAccessSettings(
      pick(body, ['enabled', 'port', 'tailscale', 'tunnelHost', 'pushEnabled', 'keepAwake']) as Partial<RemoteAccessSettings>,
    ));
  }
  if (where === '/api/remote-access/tailscale') {
    return requireLocalAdmin(context, REMOTE_ACCESS_ADMIN_MSG) ?? json(200, await poly.setRemoteAccessTailscale(body.on as boolean));
  }
  if (where === '/api/remote-access/pair') {
    return requireLocalAdmin(context, REMOTE_ACCESS_ADMIN_MSG) ?? json(200, await poly.createRemoteAccessPairing(body.baseUrl as string | undefined));
  }
  if (where === '/api/remote-access/pair/cancel') {
    return requireLocalAdmin(context, REMOTE_ACCESS_ADMIN_MSG) ?? json(200, await poly.cancelRemoteAccessPairing());
  }
  if (where === '/api/remote-access/pair/approve') {
    return requireLocalAdmin(context, REMOTE_ACCESS_ADMIN_MSG) ?? json(200, await poly.approveRemoteAccessPairing(body.claimId as string));
  }
  if (where === '/api/remote-access/pair/deny') {
    return requireLocalAdmin(context, REMOTE_ACCESS_ADMIN_MSG) ?? json(200, await poly.denyRemoteAccessPairing(body.claimId as string));
  }
  if (where === '/api/remote-access/devices/revoke-all') {
    return requireLocalAdmin(context, REMOTE_ACCESS_ADMIN_MSG) ?? json(200, await poly.revokeAllRemoteAccessDevices());
  }
  const revokeDevice = /^\/api\/remote-access\/devices\/([^/]+)\/revoke$/.exec(where);
  if (revokeDevice) {
    return requireLocalAdmin(context, REMOTE_ACCESS_ADMIN_MSG) ?? json(200, await poly.revokeRemoteAccessDevice(segment(revokeDevice[1])));
  }
  if (where === '/api/push/subscribe') {
    return json(200, poly.pushSubscribe(
      pick(body, ['endpoint', 'keys']) as { endpoint: string; keys: { p256dh: string; auth: string } },
      context?.remoteClient?.deviceId ?? null,
    ));
  }
  if (where === '/api/push/unsubscribe') {
    return json(200, poly.pushUnsubscribe(
      typeof body.endpoint === 'string' ? body.endpoint : undefined,
      context?.remoteClient?.deviceId ?? null,
    ));
  }
  if (where === '/api/push/test') {
    return requireLocalAdmin(context, REMOTE_ACCESS_ADMIN_MSG) ?? json(200, await poly.pushTest());
  }
  if (where === '/api/speech/settings') {
    return requireLocalAdmin(context) ?? json(200, poly.speech.updateSettings(body as Parameters<Engine['speech']['updateSettings']>[0]));
  }
  if (where === '/api/speech/keys') {
    const blocked = requireLocalAdmin(context);
    if (blocked) return blocked;
    const provider = typeof body.provider === 'string' ? body.provider : '';
    const key = typeof body.key === 'string' ? body.key : null;
    return json(200, { keys: poly.speech.setKey(provider as Parameters<Engine['speech']['setKey']>[0], key) });
  }
  if (where === '/api/speech/models/download') {
    const blocked = requireLocalAdmin(context);
    if (blocked) return blocked;
    const modelId = typeof body.modelId === 'string' ? body.modelId.trim() : '';
    if (!modelId) throw invalid('Name the model to download.');
    return json(200, await poly.speech.downloadModel(modelId));
  }
  if (where === '/api/speech/models/cancel') {
    const blocked = requireLocalAdmin(context);
    if (blocked) return blocked;
    const modelId = typeof body.modelId === 'string' ? body.modelId.trim() : '';
    if (!modelId) throw invalid('Name the model download to cancel.');
    return json(200, poly.speech.cancelDownload(modelId));
  }
  if (where === '/api/speech/models/delete') {
    const blocked = requireLocalAdmin(context);
    if (blocked) return blocked;
    const modelId = typeof body.modelId === 'string' ? body.modelId.trim() : '';
    if (!modelId) throw invalid('Name the model to delete.');
    return json(200, poly.speech.deleteModel(modelId));
  }
  if (where === '/api/speech/models/link') {
    const blocked = requireLocalAdmin(context);
    if (blocked) return blocked;
    const targetPath = typeof body.path === 'string' ? body.path.trim() : '';
    if (!targetPath) throw invalid('Choose a .gguf model file or folder.');
    const modelId = typeof body.modelId === 'string' && body.modelId.trim() ? body.modelId.trim() : undefined;
    return json(200, { linked: await poly.speech.linkExternalModel(targetPath, modelId) });
  }
  if (where === '/api/speech/transcribe') {
    if (context?.remoteClient) {
      if (body.wavPath !== undefined && body.wavPath !== null) {
        return json(403, { error: 'Remote clients cannot specify host audio file paths.' });
      }
      return json(200, await poly.speech.transcribe({
        ...(body as Parameters<Engine['speech']['transcribe']>[0]),
        appleAvailable: false,
      }));
    }
    return json(200, await poly.speech.transcribe(body as Parameters<Engine['speech']['transcribe']>[0]));
  }
  if (where === '/api/speech/cleanup') {
    return json(200, await poly.speech.cleanupText(body as unknown as Parameters<Engine['speech']['cleanupText']>[0]));
  }
  if (where === '/api/speech/cleanup/cancel') {
    const requestId = typeof body.requestId === 'string' && body.requestId.trim() ? body.requestId.trim() : undefined;
    if (context?.remoteClient && !requestId) {
      throw invalid('Name the cleanup request to cancel.');
    }
    return json(200, poly.speech.cancelCleanup(requestId));
  }
  if (where === '/api/speech/stream/start') {
    return requireLocalAdmin(context) ?? json(200, await poly.speech.streamStart(body as Parameters<Engine['speech']['streamStart']>[0]));
  }
  if (where === '/api/speech/stream/chunk') {
    return requireLocalAdmin(context) ?? json(200, await poly.speech.streamChunk(body as unknown as Parameters<Engine['speech']['streamChunk']>[0]));
  }
  if (where === '/api/speech/stream/finish') {
    return requireLocalAdmin(context) ?? json(200, await poly.speech.streamFinish(body as unknown as Parameters<Engine['speech']['streamFinish']>[0]));
  }
  if (where === '/api/speech/stream/cancel') {
    const blocked = requireLocalAdmin(context);
    if (blocked) return blocked;
    const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined;
    return json(200, await poly.speech.streamCancel(sessionId));
  }
  if (where === '/api/unread/read') {
    return json(200, { ids: poly.markUnreadRead(body.chatId as string) });
  }
  if (where === '/api/unread/mark') {
    return json(200, { ids: poly.setUnread(body.chatId as string, body.unread as boolean) });
  }
  if (where === '/api/unread/clear') {
    return json(200, { ids: poly.clearUnread() });
  }
  if (where === '/api/presence') {
    poly.setPresence(
      body.clientId as string,
      (body.chatId ?? null) as string | null,
      body.visible as boolean,
      body.chatIds as string[] | undefined,
      context?.remoteClient?.deviceId,
    );
    return json(200, { ok: true });
  }
  if (where === '/api/client-error') {
    const clean = (value: unknown, limit: number) => (typeof value === 'string' ? value.replace(/[\r\n]+/g, ' | ').trim().slice(0, limit) : '');
    const message = clean(body.message, 2000);
    const source = clean(body.source, 500);
    const stack = clean(body.stack, 2000);
    console.error(`[page-error] ${[message || 'Unknown error', source && `(${source})`, stack && `— ${stack}`].filter(Boolean).join(' ')}`);
    return json(200, { ok: true });
  }
  const connectionColor = /^\/api\/connections\/([^/]+)\/color$/.exec(where);
  if (connectionColor) return requireLocalAdmin(context) ?? json(200, poly.setConnectionColor(segment(connectionColor[1]), body.color as string | null));
  if (where === '/api/native-config') {
    const blocked = requireLocalAdmin(context);
    if (blocked) return blocked;
    const remote = url.searchParams.get('connection') || machineFor(poly, url);
    if (remote) return carried(poly, remote, url, body, {}, context);
    const cwd = url.searchParams.has('chatId') || url.searchParams.has('projectId') ? folderOf(poly, url).where.path : undefined;
    return json(200, await poly.writeIn(url.searchParams.get('chatId'), () => poly.nativeConfig(cwd, body as unknown as Parameters<Engine['nativeConfig']>[1])));
  }
  if (where === '/api/integrations') {
    const blocked = requireLocalAdmin(context);
    if (blocked) return blocked;
    const host = url.searchParams.get('connection') || machineFor(poly, url);
    return host ? carried(poly, host, url, body, {}, context) : json(200, await poly.integrations(body as unknown as Parameters<Engine['integrations']>[0], url.searchParams.get('projectId') || undefined));
  }
  if (where === '/api/agents/refresh') {
    const host = url.searchParams.get('connection');
    const agent = (body as { agent?: unknown } | null)?.agent;
    const auth = (body as { auth?: unknown } | null)?.auth === true;
    return host ? carried(poly, host, url, body, {}, context) : json(200, await poly.refreshAgents(typeof agent === 'string' ? agent : undefined, auth ? { auth: true } : undefined));
  }
  if (where === '/api/agent-models') {
    const blocked = requireLocalAdmin(context);
    if (blocked) return blocked;
    const host = url.searchParams.get('connection');
    return host ? carried(poly, host, url, body, {}, context) : json(200, await poly.agentModels(pick(body, ['agent', 'action', 'model', 'changes'])));
  }
  if (where === '/api/agent-keys') {
    const blocked = requireLocalAdmin(context);
    if (blocked) return blocked;
    const host = url.searchParams.get('connection');
    return host ? carried(poly, host, url, body, {}, context) : json(200, await poly.agentKeysAct(pick(body, ['agent', 'action', 'provider', 'key'])));
  }
  if (where === '/api/provider-keys') {
    const blocked = requireLocalAdmin(context);
    if (blocked) return blocked;
    const host = url.searchParams.get('connection');
    return host ? carried(poly, host, url, body, {}, context) : json(200, await poly.providerKeysAct(pick(body, ['action', 'group', 'id', 'cli', 'name', 'to']) as unknown as KeyAction));
  }
  if (where === '/api/cua/control') {
    const blocked = requireLocalAdmin(context);
    if (blocked) return blocked;
    const host = url.searchParams.get('connection');
    return host
      ? carried(poly, host, url, body, {}, context)
      : json(200, await poly.cuaControl(pick(body, ['action', 'kind', 'reason']) as unknown as CuaControlInput));
  }
  const appearance = /^\/api\/projects\/([^/]+)\/appearance$/.exec(where);
  if (appearance) return json(200, poly.projectAppearance(segment(appearance[1]), body as unknown as Parameters<Engine['projectAppearance']>[1]));
  const moveProject = /^\/api\/chats\/([^/]+)\/move-project$/.exec(where);
  if (moveProject) {
    const machine = machineFor(poly, url);
    if (machine) return carried(poly, machine, url, body, {}, context);
    return json(200, await poly.moveChatProject(segment(moveProject[1]), body.project as string | null, {
      ...(body.folders !== undefined ? { folders: body.folders as string[] } : {}),
      ...(body.mode !== undefined ? { mode: body.mode as 'keep-folder' | 'switch-folder' } : {}),
    }));
  }
  if (where === '/api/appearance/snippets/open') return requireLocalAdmin(context) ?? json(200, await openSnippetsFolder(poly));
  if (where === '/api/standalone-chat') return json(201, poly.createStandaloneChat());
  // Internal local-only mailbox delivery endpoint used over SSH for cross-machine `send_to_chat`.
  if (where === '/api/mailbox/deliver') {
    const blocked = requireLocalAdmin(context);
    if (blocked) return blocked;
    const sender = body.sender as Record<string, unknown> | undefined;
    const access = sender?.access as Record<string, unknown> | undefined;
    const target = typeof body.target === 'string' ? body.target : '';
    const text = typeof body.text === 'string' ? body.text : '';
    const hop = typeof body.hop === 'number' && Number.isInteger(body.hop) && body.hop >= 1 ? body.hop : -1;
    const validLevel = access && (access.level === null
      || (typeof access.level === 'number' && Number.isInteger(access.level) && access.level >= 0 && access.level <= 3));
    if (
      !sender || typeof sender !== 'object'
      || typeof sender.id !== 'string' || !sender.id.trim()
      || typeof sender.title !== 'string'
      || typeof sender.agent !== 'string' || !sender.agent.trim()
      || (sender.machine !== undefined && typeof sender.machine !== 'string')
      || !access || typeof access !== 'object'
      || !validLevel
      || typeof access.key !== 'string'
      || !target.trim() || !text.trim() || hop < 1
    ) {
      throw invalid('Malformed mailbox delivery request.');
    }
    return json(200, await poly.mailboxDeliverIncoming(
      {
        id: sender.id,
        title: sender.title,
        agent: sender.agent,
        ...(typeof sender.machine === 'string' && sender.machine ? { machine: sender.machine } : {}),
        access: { level: access.level as number | null, key: access.key },
      },
      target,
      text,
      hop,
    ));
  }
  if (where === '/api/compare') {
    const blocked = assertRemoteCompareImages(poly, body, context);
    if (blocked) return blocked;
    const projectId = typeof body.projectId === 'string' ? body.projectId.trim() : '';
    const sourceChatId = typeof body.sourceChatId === 'string' ? body.sourceChatId.trim() : '';
    const project = projectId ? poly.projects().find(p => p.id === projectId) ?? null : null;
    if (context?.remoteClient && body.folder !== undefined) {
      const folderBlocked = assertRemoteProjectFolder(poly, projectId, body.folder, context);
      if (folderBlocked) return folderBlocked;
    }
    const safeBody = context?.remoteClient ? (({ setup: _ignored, ...rest }) => rest)(body) : body;
    const remote = url.searchParams.get('connection')
      || project?.connection
      || (sourceChatId ? poly.remotes.machineOf({ chat: sourceChatId }) : null)
      || machineFor(poly, url);
    if (remote) {
      const setup = project?.setup;
      const resolved = await resolveCompareImages(poly, remote, safeBody, context);
      const { setup: _ignored, ...clean } = resolved;
      return carried(poly, remote, url, setup ? { ...clean, setup } : clean, {}, context);
    }
    return json(201, await poly.createCompare(safeBody as unknown as Parameters<Engine['createCompare']>[0]));
  }
  const compareSend = /^\/api\/compare\/([^/]+)\/send$/.exec(where);
  if (compareSend) {
    const blocked = assertRemoteCompareImages(poly, body, context);
    if (blocked) return blocked;
    const group = segment(compareSend[1]);
    const sourceChatId = typeof body.sourceChatId === 'string' ? body.sourceChatId.trim() : '';
    const remote = url.searchParams.get('connection')
      || (sourceChatId ? poly.remotes.machineOf({ chat: sourceChatId }) : null)
      || poly.remotes.machineOf({ group })
      || machineFor(poly, url);
    if (remote) {
      const resolved = await resolveCompareImages(poly, remote, body, context);
      return carried(poly, remote, url, resolved, {}, context);
    }
    return json(200, await poly.sendCompare(group, body as unknown as Parameters<Engine['sendCompare']>[1]));
  }
  const compareResolve = /^\/api\/compare\/([^/]+)\/resolve$/.exec(where);
  if (compareResolve) {
    const group = segment(compareResolve[1]);
    const winnerId = typeof body.winnerId === 'string' ? body.winnerId.trim() : '';
    const remote = url.searchParams.get('connection')
      || machineFor(poly, url)
      || (winnerId ? poly.remotes.machineOf({ chat: winnerId }) : null)
      || poly.remotes.machineOf({ group });
    if (remote) return carried(poly, remote, url, body, {}, context);
    return json(200, await poly.resolveCompare(group, body as unknown as Parameters<Engine['resolveCompare']>[1]));
  }
  const branch = /^\/api\/chats\/([^/]+)\/(fork|branch-points|continue-chat)$/.exec(where);
  if (branch) {
    const machine = machineFor(poly, url);
    if (machine) return carried(poly, machine, url, body, {}, context);
    const id = segment(branch[1]);
    if (branch[2] === 'branch-points') return json(200, await poly.branchPoints(id));
    if (branch[2] === 'continue-chat') return json(201, await poly.continueChat(id, { worktree: body.worktree === true }));
    if ([body.turn, body.message].some(value => value !== undefined && typeof value !== 'string')) throw invalid('Choose a message.');
    return json(201, await poly.forkChat(id, { turn: body.turn as string | undefined, message: body.message as string | undefined, worktree: body.worktree === true, ...(body.agent !== undefined ? { agent: body.agent as Agent } : {}) }));
  }
  const environments = /^\/api\/projects\/([^/]+)\/environments$/.exec(where);
  if (environments) {
    const blocked = requireLocalAdmin(context);
    if (blocked) return blocked;
    const id = segment(environments[1]);
    const machine = poly.projects().find(p => p.id === id)?.connection;
    if (machine) return carried(poly, machine, url, body, {}, context);
    if (body.key !== undefined && typeof body.key !== 'string') throw invalid('Choose an environment.');
    return json(200, await poly.writeIn(null, () => poly.projectEnvironments(id, body.key as string | undefined)));
  }
  const environment = /^\/api\/projects\/([^/]+)\/environment$/.exec(where);
  if (environment) {
    const blocked = requireLocalAdmin(context);
    if (blocked) return blocked;
    const id = segment(environment[1]);
    const machine = poly.projects().find(p => p.id === id)?.connection;
    if (machine) return carried(poly, machine, url, body, {}, context);
    return json(200, await poly.writeIn(null, () => poly.projectEnvironment(id, body.value)));
  }
  if (where === '/api/projects/clone') {
    const blocked = requireLocalAdmin(context);
    if (blocked) return blocked;
    if (body.connection !== undefined) return addThere(poly, url, body, context);
    const input = pick(body, ['source', 'repository', 'url', 'destination', 'branch']) as unknown as CloneRepoInput;
    if (typeof input.destination === 'string') input.destination = homeExpanded(input.destination) as string;
    return json(201, await poly.cloneProject(input));
  }
  if (where === '/api/projects') {
    const blocked = requireLocalAdmin(context);
    if (blocked) return blocked;
    if (body.restore !== undefined) {
      if (typeof body.restore !== 'string') throw invalid('Name the project to put back.');
      const out = takenOut.get(body.restore);
      if (out) {
        let reply = await carried(poly, out.machine, url, { restore: body.restore }, {}, context);
        if (reply.status === 404) reply = await carried(poly, out.machine, url, { path: out.path }, {}, context);
        if (reply.status >= 300) return reply;
        takenOut.delete(body.restore);
      }
      return json(201, poly.restoreProject(body.restore));
    }
    if (body.connection !== undefined) return addThere(poly, url, body, context);
    // A new project's folder (`createFolder`), with `git init` in it (`gitInit`): an init that failed leaves the folder
    // made and the project added, its words the answer's `warning`.
    const warning = body.createFolder === true
      ? await poly.writeIn(null, () => poly.createProjectFolder(homeExpanded(body.path) as string, { gitInit: body.gitInit === true }))
      : null;
    const options = {
      ...(body.folders !== undefined ? { folders: homeExpandedEach(body.folders) } : {}),
      ...(body.source !== undefined ? { source: body.source } : {}),
    };
    const project = poly.addProject(homeExpanded(body.path) as string, body.name as string | undefined, options as Parameters<Engine['addProject']>[2]);
    return json(201, warning ? { ...project, warning } : project);
  }
  // Settings updates propagate to connected remote machines (`setSettings`); expand leading `~/` on folder paths.
  if (where === '/api/settings') {
    const blocked = requireLocalAdmin(context);
    if (blocked) return blocked;
    if (url.searchParams.get('connection')) return carried(poly, url.searchParams.get('connection')!, url, body, {}, context);
    const patch = pick(body, [...SETTINGS_FIELDS, 'forcePush']);
    if (body.projectlessFolder !== undefined) patch.projectlessFolder = homeExpanded(body.projectlessFolder);
    if (patch.worktreeRoot !== undefined) patch.worktreeRoot = homeExpanded(patch.worktreeRoot);
    return json(200, await poly.setSettings(patch as SettingsPatch));
  }
  if (where === '/api/restart/dismiss') {
    const host = url.searchParams.get('connection');
    if (host) return carried(poly, host, url, body, {}, context);
    const chatIds = Array.isArray(body.chatIds) && body.chatIds.every(item => typeof item === 'string') ? body.chatIds as string[] : undefined;
    return json(200, { dismissed: poly.dismissRestartCut(chatIds) });
  }
  // Opens a local or remote file/folder (remote files via `zed://ssh/...` or VS Code Remote-SSH).
  if (where === '/api/open') return requireLocalAdmin(context) ?? open(poly, url, body);
  // `{ host, name?, id?, on? }`: creates or restores a remote connection (`ConnectionStatus`, 201).
  if (where === '/api/connections') {
    const blocked = requireLocalAdmin(context);
    if (blocked) return blocked;
    const input = pick(body, ['host', 'name', 'id', 'on', 'port', 'identityFile']) as Parameters<Engine['addConnection']>[0];
    await notListed(poly, body.host, input);
    return json(201, poly.addConnection(input));
  }
  // Connection actions: `update`, `remove`, `connect`, and Force restart's `reach` (whether its engine answers there) and
  // `restart` (where it does not; `{ update: true }`, Update now, where it is another version).
  const connection = /^\/api\/connections\/([^/]+)\/(update|remove|connect|reach|restart)$/.exec(where);
  if (connection) {
    const blocked = requireLocalAdmin(context);
    if (blocked) return blocked;
    const id = segment(connection[1]);
    // Edits connection name, toggle state, host, port, and identity file.
    if (connection[2] === 'update') return json(200, await poly.updateConnection(id, pick(body, ['name', 'on', 'stop', 'host', 'port', 'identityFile']) as Parameters<Engine['updateConnection']>[1]));
    if (connection[2] === 'remove') await poly.removeConnection(id, pick(body, ['stop']) as Parameters<Engine['removeConnection']>[1]);
    else if (connection[2] === 'reach') return json(200, await poly.remotes.reach(id));
    else if (connection[2] === 'restart') return json(200, await poly.remotes.restart(id, { update: body.update === true }));
    else poly.remotes.connect(id);
    return json(200, {});
  }
  // `{ agent, id, folder }`: continues an external CLI session as a Poly chat (`ChatSummary`, 201), mirroring any
  // newly created remote project locally.
  if (where === '/api/history/continue') {
    const blocked = requireLocalAdmin(context);
    if (blocked) return blocked;
    if (body.connection !== undefined) return continueThere(poly, url, body, context);
    const session = sessionOf(poly, { agent: body.agent, id: body.id, folder: body.folder });
    return json(201, await poly.continueSession(session));
  }
  if (where === '/api/history/open') {
    const blocked = requireLocalAdmin(context);
    if (blocked) return blocked;
    if (body.connection !== undefined) return carried(poly, connectionIn(body), url, body, {}, context);
    const session = sessionOf(poly, { agent: body.agent, id: body.id, folder: body.folder });
    return json(201, await poly.openSession(session));
  }
  const history = /^\/api\/history\/(delete|archive|reveal-log)$/.exec(where);
  if (history) {
    if (history[1] === 'reveal-log' || history[1] === 'delete') {
      const blocked = requireLocalAdmin(context);
      if (blocked) return blocked;
    }
    if (body.connection !== undefined) {
      if (history[1] === 'reveal-log') throw invalid("Finder can't show a file on another machine.");
      return carried(poly, connectionIn(body), url, body, {}, context);
    }
    const session = sessionOf(poly, { agent: body.agent, id: body.id, folder: body.folder }, { folderless: true });
    if (history[1] === 'delete') await poly.deleteSession(session);
    else if (history[1] === 'archive') await poly.archiveSession(session, body.archived as boolean);
    else await poly.revealSessionLog(session);
    return json(200, {});
  }
  if (where === '/api/chats/new-in') {
    if (typeof body.project !== 'string' || typeof body.folder !== 'string') throw invalid('Name the project and the folder.');
    if (context?.remoteClient) {
      const folderBlocked = assertRemoteProjectFolder(poly, body.project, body.folder, context);
      if (folderBlocked) return folderBlocked;
    }
    const machine = poly.projects().find(item => item.id === body.project)?.connection;
    if (machine) return carried(poly, machine, url, body, {}, context);
    return json(201, await poly.createChatIn(body.project, (context?.remoteClient ? body.folder : homeExpanded(body.folder)) as string));
  }
  if (where === '/api/files/download') {
    const blocked = requireLocalAdmin(context);
    if (blocked) return blocked;
    const machine = machineFor(poly, url) || url.searchParams.get('connection');
    if (!machine) throw invalid('This file is on this Mac already.');
    if (typeof body.path !== 'string' || !body.path) throw invalid('Name the file.');
    if (body.destination !== undefined && body.folder !== undefined) {
      throw invalid('Choose either a destination path or a download folder, not both.');
    }
    if (body.destination !== undefined && (typeof body.destination !== 'string' || !body.destination)) {
      throw invalid('Name the destination by its full path.');
    }
    if (body.folder !== undefined && (typeof body.folder !== 'string' || !body.folder)) {
      throw invalid('Name the download folder by its full path.');
    }
    let full: string;
    if (path.posix.isAbsolute(body.path)) {
      full = body.path;
    } else {
      const query = url.searchParams;
      const chatId = query.get('chatId');
      const root = query.get('folder') || (chatId ? (await ask<{ chat: ChatState }>(poly, machine, `/api/chats/${encodeURIComponent(chatId)}?limit=1`)).chat.cwd : projectById(poly, query.get('projectId')).path);
      full = path.posix.join(root, body.path);
    }
    const downloadOptions = body.destination !== undefined
      ? { destination: body.destination as string }
      : body.folder !== undefined
        ? { folder: body.folder as string }
        : undefined;
    return json(200, await poly.remotes.download(machine, full, downloadOptions));
  }
  if (where === '/api/files/upload') {
    const blocked = requireLocalAdmin(context);
    if (blocked) return blocked;
    const machine = machineFor(poly, url) || url.searchParams.get('connection');
    if (!machine) throw invalid('Use /api/files/import for local folders.');
    if (!Array.isArray(body.paths) || !body.paths.length || !body.paths.every(item => typeof item === 'string' && path.isAbsolute(item))) {
      throw invalid('Send the dropped files by their absolute paths.');
    }
    if (typeof body.to !== 'string') throw invalid('Choose the folder they go into.');
    if (body.to.includes('\0')) throw invalid('A file path cannot hold a NUL character.');
    let resolvedRemoteDir: string;
    if (path.posix.isAbsolute(body.to) || body.to === '~' || body.to.startsWith('~/')) {
      resolvedRemoteDir = body.to;
    } else {
      const query = url.searchParams;
      const chatId = query.get('chatId');
      const root = query.get('folder')
        || (chatId
          ? (await ask<{ chat: ChatState }>(poly, machine, `/api/chats/${encodeURIComponent(chatId)}?limit=1`)).chat.cwd
          : projectById(poly, query.get('projectId')).path);
      resolvedRemoteDir = body.to ? path.posix.join(root, body.to) : root;
    }
    const uploaded = await poly.remotes.upload(machine, body.paths as string[]);
    try {
      const importUrl = new URL(url.href);
      importUrl.pathname = '/api/files/import';
      return await carried(poly, machine, importUrl, { paths: uploaded.paths, to: resolvedRemoteDir }, {}, context);
    } finally {
      if (uploaded.dropDir) await poly.remotes.cleanupDrop(machine, uploaded.dropDir).catch(() => {});
    }
  }
  if (where === '/api/files/terminal-editor') {
    const blocked = requireLocalAdmin(context);
    if (blocked) return blocked;
    const machine = machineFor(poly, url);
    if (machine) return carried(poly, machine, url, body, {}, context);
    return json(200, await poly.writeIn(url.searchParams.get('chatId'), async () => { await poly.fileTerminalEditor(folderOf(poly, url).where, body.path as string, body.app as string); return {}; }));
  }
  const upload = /^\/api\/connections\/([^/]+)\/upload$/.exec(where);
  if (upload) {
    const blocked = assertRemoteStagedPaths(poly, body.paths, context);
    if (blocked) return blocked;
    if (!Array.isArray(body.paths) || !body.paths.every(item => typeof item === 'string' && path.isAbsolute(item))) throw invalid('Name the files by their absolute paths.');
    const uploaded = await poly.remotes.upload(segment(upload[1]), body.paths as string[]);
    return json(200, { paths: uploaded.paths });
  }
  if (where === '/api/files/refused') {
    const blocked = assertRemoteStagedPaths(poly, body.paths, context);
    if (blocked) return blocked;
    return json(200, { refused: await refusedPaths(body.paths as string[]) });
  }
  const initInstructions = /^\/api\/chats\/([^/]+)\/init-instructions$/.exec(where);
  if (initInstructions) {
    const host = machineFor(poly, url);
    if (host) return carried(poly, host, url, body, {}, context);
    return json(202, await poly.initInstructions(segment(initInstructions[1]), pick(body, SELECTION_FIELDS) as Partial<Selection>));
  }
  const handoff = /^\/api\/chats\/([^/]+)\/handoff$/.exec(where);
  if (handoff) return json(200, await poly.handoff(segment(handoff[1]), pick(body, ['to', 'branch']) as unknown as HandoffInput));
  // Guard chat/terminal admin routes BEFORE remote-machine forwarding so remote SSH hosts are equally protected.
  if (context?.remoteClient && /^\/api\/chats\/[^/]+\/(?:hooks\/approve|trust|memories|remote-control|folder|resume-command)$/.test(where)) {
    return requireLocalAdmin(context)!;
  }
  const terminalPostGuard = /^\/api\/terminals\/([^/]+)\/(write|resize|close|restart|rename)$/.exec(where);
  if (terminalPostGuard) {
    const blocked = requireChatTerminal(poly, segment(terminalPostGuard[1]), context);
    if (blocked) return blocked;
  }
  const there = machineFor(poly, url) || (!context?.remoteClient && FILE_WRITE_ROUTES.has(where) ? url.searchParams.get('connection') : null);
  if (/^\/api\/chats\/[^/]+\/attach-side$/.test(where) && typeof body.parentId === 'string' && body.parentId.trim() && (poly.remotes.machineOf({ chat: body.parentId.trim() }) ?? null) !== (there ?? null)) throw invalid('Both chats must be on the same machine.');
  const project = /^\/api\/projects\/([^/]+)\/(update|remove|chats|pr-chat)$/.exec(where);
  if (there && project?.[2] !== 'update' && project?.[2] !== 'remove') {
    const fileBlocked = assertRemoteForwardedFileRequest(poly, there, url, body, context);
    if (fileBlocked) return fileBlocked;
    const chat = /^\/api\/chats\/([^/]+)\/(images|terminals|resume-command)$/.exec(where);
    if (chat?.[2] === 'images' && body.path !== undefined) {
      const blocked = assertRemoteStagedPath(poly, body.path, context);
      if (blocked) return blocked;
      return carried(poly, there, url, await readImageFile(body.path as string), {}, context);
    }
    if (chat?.[2] === 'terminals' && context?.remoteClient) {
      if (hasNonEmptyTerminalOverride(body.command) || hasNonEmptyTerminalOverride(body.shell)) {
        return requireLocalAdmin(context)!;
      }
      return carried(poly, there, url, pick(body, ['cols', 'rows', 'cwd', 'folder']), {}, context);
    }
    if (chat?.[2] === 'resume-command') return resumeThere(poly, there, url, {}, context);
    // Forward chat creation options (`folder`: a tree of that machine, expanded there) with the setup script kept here.
    if (project?.[2] === 'chats') {
      const projId = segment(project[1]);
      if (context?.remoteClient && body.folder !== undefined) {
        const folderBlocked = assertRemoteProjectFolder(poly, projId, body.folder, context);
        if (folderBlocked) return folderBlocked;
      }
      const { setup } = projectById(poly, projId);
      return carried(poly, there, url, { ...pick(body, ['worktree', 'folder', 'branch', 'carry', 'noSetup']), ...(setup ? { setup } : {}) }, {}, context);
    }
    if (project?.[2] === 'pr-chat') {
      const { setup } = projectById(poly, segment(project[1]));
      return carried(poly, there, url, { ...pick(body, ['pr', 'noSetup']), ...(setup ? { setup } : {}) }, {}, context);
    }
    return carried(poly, there, url, body, {}, context);
  }
  const turnPatch = /^\/api\/chats\/([^/]+)\/turn-patch$/.exec(where);
  if (turnPatch) return json(200, await poly.applyConversationPatch(segment(turnPatch[1]), body.turn as string, body.undo as boolean));
  const remote = /^\/api\/chats\/([^/]+)\/remote-control$/.exec(where);
  if (remote) return requireLocalAdmin(context) ?? json(200, await poly.remoteControl(segment(remote[1]), body.on as boolean));
  const engineChat = /^\/api\/chats\/([^/]+)\/(brief|brief-pins|brief-unpin|notes|rewind|rewind-undo|continue-at-reset)$/.exec(where);
  if (engineChat) {
    const id = segment(engineChat[1]);
    switch (engineChat[2]) {
      case 'brief': return json(200, await poly.editBrief(id, body.agent as Agent, (body.text ?? null) as string | null));
      case 'brief-pins': return json(201, await poly.pinBrief(id, pick(body, ['recordSeq', 'quote', 'role', 'parent']) as unknown as Parameters<Engine['pinBrief']>[1]));
      case 'brief-unpin': await poly.unpinBrief(id, body.id as string); return json(200, {});
      case 'notes': return json(200, await poly.chatNotes(id, body.text as string));
      case 'rewind': return json(200, await poly.rewind(id, pick(body, ['turn', 'code', 'conversation', 'preview', 'also', 'expected']) as Parameters<Engine['rewind']>[1]));
      case 'rewind-undo': await poly.undoRewind(id, body.rewind as string); return json(200, {});
      default: return json(200, await poly.continueAtReset(id, body.on as boolean));
    }
  }
  const conflict = /^\/api\/chats\/([^/]+)\/fork-conflict$/.exec(where);
  if (conflict) return json(200, await poly.forkConflictedConversation(segment(conflict[1])));
  const side = /^\/api\/chats\/([^/]+)\/side-conversation$/.exec(where);
  if (side) return json(201, await poly.createSideConversation(segment(side[1]), body.agent === undefined ? undefined : body.agent as Agent));
  const promoteSide = /^\/api\/chats\/([^/]+)\/promote$/.exec(where);
  if (promoteSide) return json(200, await poly.promoteSideChat(segment(promoteSide[1])));
  const attachSide = /^\/api\/chats\/([^/]+)\/attach-side$/.exec(where);
  if (attachSide) { if (typeof body.parentId !== 'string' || !body.parentId.trim()) throw invalid('Choose a parent chat.'); return json(200, await poly.attachSideChat(segment(attachSide[1]), body.parentId.trim())); }
  if (where === '/api/review/worktrees/chat' || where === '/api/review/worktrees/delete') {
    const machine = url.searchParams.get('connection');
    if (machine) return carried(poly, machine, url, body, {}, context);
    if (typeof body.id !== 'string') throw invalid('Choose a managed worktree.');
    return where.endsWith('/chat')
      ? json(201, await poly.createReviewWorktreeChat(body.id))
      : json(200, await done(poly.deleteReviewWorktree(body.id, body.safeOnly === true ? { safeOnly: true } : undefined)));
  }
  if (where === '/api/git/init') return json(200, await poly.writeIn(url.searchParams.get('chatId'), () => {
    idleIn(poly, url, context);
    return done(poly.gitInit(folderOf(poly, url, context).where));
  }));
  if (where === '/api/git/push' || where === '/api/git/sync') return json(200, await poly.writeIn(url.searchParams.get('chatId'), () => {
    if (where === '/api/git/sync') idleIn(poly, url, context);
    return done(poly.gitReviewRemote(folderOf(poly, url, context).where, where === '/api/git/sync' ? 'sync' : 'push'));
  }));
  if (where === '/api/git/commit') return json(200, await poly.writeIn(url.searchParams.get('chatId'), () => {
    if (body.branch) idleIn(poly, url, context);
    return poly.gitReviewCommit(folderOf(poly, url, context).where, pick(body, ['message', 'includeUnstaged', 'branch', 'push', 'amend']) as unknown as Parameters<Engine['gitReviewCommit']>[1]);
  }));
  if (Object.hasOwn(WRITES, where)) {
    if (where === '/api/files/import' && context?.remoteClient) {
      const blocked = assertRemoteStagedPaths(poly, body.paths, context);
      if (blocked) return blocked;
      if (refusedPaths(body.paths as string[]).length) return json(403, { error: REMOTE_STAGED_ERR });
    }
    return json(200, await poly.writeIn(url.searchParams.get('chatId'), () => {
      const into = FILE_WRITE_ROUTES.has(where)
        ? fileWriteFolder(poly, url, body, context).where
        : folderOf(poly, url, context).where;
      if (IDLE_ONLY.has(where)) idleIn(poly, url, context);
      return WRITES[where](into, body, context);
    }));
  }
  if (where === '/api/checks/write') return json(200, await poly.writeIn(url.searchParams.get('chatId'), () => poly.writeReview(folderOf(poly, url, context).where,
    pick(body, ['url', 'action', 'body', 'head', 'path', 'line', 'side', 'comment', 'thread', 'decision']) as unknown as Parameters<Engine['writeReview']>[1])));
  if (where === '/api/checks/instructions') { poly.saveReviewInstructions(body.text as string); return json(200, {}); }
  if (where === '/api/checks/attach') return json(200, await poly.writeIn(url.searchParams.get('chatId'), () => poly.attachPr(folderOf(poly, url, context).where, url.searchParams.get('chatId') || '', body.url as string | null)));
  if (where === '/api/git/pr-action') return json(200, await poly.actPr(folderOf(poly, url, context).where,
    pick(body, ['action', 'number', 'method', 'head', 'deleteWorkspace', 'url']) as unknown as Parameters<Engine['actPr']>[1], url.searchParams.get('chatId')));
  if (where === '/api/checks/create') {
    return json(200, await poly.writeIn(url.searchParams.get('chatId'), () => {
      idleIn(poly, url, context);
      return poly.createPr(folderOf(poly, url, context).where, pick(body, ['title', 'body', 'draft', 'base', 'includeLocal', 'message']) as unknown as Parameters<Engine['createPr']>[1]);
    }));
  }
  // Applies a single hunk action (`HunkInput`) inside `writeIn`.
  if (where === '/api/git/hunk') {
    return json(200, await poly.writeIn(url.searchParams.get('chatId'), () => done(poly.gitHunk(folderOf(poly, url, context).where, pick(body, ['path', 'patch', 'action']) as unknown as HunkInput))));
  }
  if (project) {
    const id = segment(project[1]);
    switch (project[2]) {
      case 'update': {
        if (context?.remoteClient && ['setup', 'actions', 'folders', 'primary'].some(key => Object.hasOwn(body, key))) {
          return requireLocalAdmin(context)!;
        }
        const patch = pick(body, ['name', 'pinned', 'order', 'actions', 'folders', 'primary', 'setup']);
        // For remote projects, forward `folders` and `primary` updates to the remote engine so it expands `~` and validates
        // paths there; update remaining project metadata locally.
        const machine = poly.projects().find(item => item.id === id)?.connection;
        if (machine && (patch.folders !== undefined || patch.primary !== undefined)) {
          const reply = await carried(poly, machine, url, pick(body, ['folders', 'primary']), {}, context);
          if (reply.status >= 300) return reply;
          const there = answerOf<Project>(reply);
          delete patch.folders;
          delete patch.primary;
          const kept = poly.updateProject(id, patch as Parameters<Engine['updateProject']>[1]);
          return json(200, { ...kept, available: there.available, repo: there.repo, folders: there.folders });
        }
        if (patch.folders !== undefined) patch.folders = homeExpandedEach(patch.folders);
        if (patch.primary !== undefined) patch.primary = homeExpanded(patch.primary);
        return json(200, poly.updateProject(id, patch as Parameters<Engine['updateProject']>[1]));
      }
      // Creates a chat with optional worktree, folder, remote setup script, branch, carry, and noSetup options.
      case 'chats': {
        if (context?.remoteClient && body.folder !== undefined) {
          const folderBlocked = assertRemoteProjectFolder(poly, id, body.folder, context);
          if (folderBlocked) return folderBlocked;
        }
        const fields = context?.remoteClient ? ['worktree', 'folder', 'branch', 'carry', 'noSetup'] : ['worktree', 'folder', 'setup', 'branch', 'carry', 'noSetup'];
        const opts = pick(body, fields) as Parameters<Engine['createChat']>[1];
        if (!context?.remoteClient && opts && typeof opts.folder === 'string') opts.folder = homeExpanded(opts.folder) as string;
        return json(201, await poly.createChat(id, opts));
      }
      // Checks out a pull request into a dedicated worktree and opens a chat in it.
      case 'pr-chat': {
        if (typeof body.pr !== 'string' || !body.pr.trim()) throw invalid('Enter a pull request number or link.');
        const fields = context?.remoteClient ? ['noSetup'] : ['setup', 'noSetup'];
        return json(201, await poly.createPrChat(id, body.pr.trim(), pick(body, fields) as { setup?: string; noSetup?: boolean }));
      }
      default: {
        const blocked = requireLocalAdmin(context);
        if (blocked) return blocked;
        // Remove a remote project on its machine as well when connected, recording it in `takenOut` for Undo.
        const path = there ? projectById(poly, id).path : '';
        let reached = false;
        if (there) {
          try {
            const reply = await carried(poly, there, url, body, {}, context);
            if (reply.status >= 300 && reply.status !== 404) return reply;
            reached = reply.status < 300;
          } catch (error) {
            unlessGone(null)(error);
          }
        }
        poly.removeProject(id, pick(body, ['stop']) as Parameters<Engine['removeProject']>[1]);
        if (there && reached) takenOut.set(id, { machine: there, path }); else takenOut.delete(id);
      }
    }
    return json(200, {});
  }
  // `{ name }`: reconnects a named MCP server on the active Claude Code session.
  const reconnect = /^\/api\/chats\/([^/]+)\/mcp\/reconnect$/.exec(where);
  if (reconnect) {
    if (typeof body.name !== 'string' || !body.name) throw invalid('Name the server.');
    await poly.reconnectMcp(segment(reconnect[1]), body.name);
    return json(200, {});
  }
  if (where === '/api/schedules') return requireLocalAdmin(context) ?? json(201, poly.saveSchedule(body as unknown as import('../src/schedules.ts').ScheduleInput));
  const schedule = /^\/api\/schedules\/([^/]+)\/(update|pause|resume|delete|run)$/.exec(where);
  if (schedule) {
    const blocked = requireLocalAdmin(context);
    if (blocked) return blocked;
    const id = segment(schedule[1]);
    if (schedule[2] === 'update') return json(200, poly.saveSchedule(body as unknown as import('../src/schedules.ts').ScheduleInput, id));
    if (schedule[2] === 'run') return json(200, await poly.runSchedule(id));
    if (schedule[2] === 'delete') poly.deleteSchedule(id);
    else poly.pauseSchedule(id, schedule[2] === 'pause');
    return json(200, {});
  }
  const hooks = /^\/api\/chats\/([^/]+)\/hooks\/approve$/.exec(where);
  if (hooks) return requireLocalAdmin(context) ?? json(200, await poly.reviewHooks(segment(hooks[1]), body.selected as import('../src/contract.ts').HookTrust[]));
  const subMessage = /^\/api\/chats\/([^/]+)\/subagents\/([^/]+)\/message$/.exec(where);
  if (subMessage) {
    await poly.messageSubagent(segment(subMessage[1]), segment(subMessage[2]), body.text as string, Array.isArray(body.images) ? body.images as string[] : []);
    return json(200, {});
  }
  const subSession = /^\/api\/chats\/([^/]+)\/subagents\/([^/]+)\/session$/.exec(where);
  if (subSession) return json(201, await poly.subagentSession(segment(subSession[1]), segment(subSession[2])));
  const approve = /^\/api\/chats\/([^/]+)\/auto-review\/approve$/.exec(where);
  if (approve) { await poly.approveDenied(segment(approve[1]), String(body.id || '')); return json(200, {}); }
  const stopAll = /^\/api\/chats\/([^/]+)\/tasks\/stop-all$/.exec(where);
  if (stopAll) {
    await poly.stopAllTasks(segment(stopAll[1]), pick(body, ['sub', 'agents', 'agent']) as Parameters<Engine['stopAllTasks']>[1]);
    return json(200, {});
  }
  const task = /^\/api\/chats\/([^/]+)\/tasks\/([^/]+)\/stop$/.exec(where);
  if (task) {
    await poly.stopTask(segment(task[1]), segment(task[2]));
    return json(200, {});
  }
  if (where === '/api/terminals') {
    const blocked = requireLocalAdmin(context);
    if (blocked) return blocked;
    const host = url.searchParams.get('connection');
    return host ? carried(poly, host, url, body, {}, context) : json(201, poly.terminals.openHost(pick(body, ['cols', 'rows', 'command', 'shell', 'title']) as Parameters<Terminals['openHost']>[0]));
  }
  const terminal = /^\/api\/terminals\/([^/]+)\/(write|resize|close|restart|rename)$/.exec(where);
  if (terminal) {
    const id = segment(terminal[1]);
    switch (terminal[2]) {
      case 'restart': return json(200, poly.terminals.restart(id));
      case 'rename': return json(200, poly.terminals.rename(id, body.title as string));
      case 'write': poly.terminals.write(id, body.data as string); break;
      case 'resize': poly.terminals.resize(id, body.cols as number, body.rows as number); break;
      // `removeChat`: removes an otherwise-empty terminal-only chat when its last terminal closes.
      default: poly.terminals.close(id, body.removeChat === true);
    }
    return json(200, {});
  }
  // Queued follow-up message routes: add, resume, update, delete, send, and send-now.
  const followUp = /^\/api\/chats\/([^/]+)\/follow-ups(?:\/(resume)|\/([^/]+)\/(update|delete|send|send-now))?$/.exec(where);
  if (followUp) {
    const id = segment(followUp[1]);
    const input = pick(body, ['text', 'images', 'imageNames', 'before', 'restore', 'requestId']) as FollowUpInput;
    if (followUp[2]) {
      await poly.resumeFollowUps(id);
      return json(200, {});
    }
    if (!followUp[3]) return json(201, await poly.addFollowUp(id, input));
    const one = segment(followUp[3]);
    if (followUp[4] === 'update') return json(200, await poly.updateFollowUp(id, one, input));
    if (followUp[4] === 'send') return json(202, await poly.sendFollowUp(id, one));
    if (followUp[4] === 'send-now') return json(202, await poly.sendFollowUpNow(id, one));
    poly.deleteFollowUp(id, one);
    return json(200, {});
  }
  // Chat actions: edit last message, run review, grant folder trust, and configure Codex `/memories`.
  const chatWrite = /^\/api\/chats\/([^/]+)\/(edit|review|trust|memories)$/.exec(where);
  if (chatWrite) {
    const id = segment(chatWrite[1]);
    if (chatWrite[2] === 'edit') return json(202, await poly.editLast(id, pick(body, ['turn', ...SEND_FIELDS]) as unknown as EditInput));
    if (chatWrite[2] === 'review') return json(202, await poly.review(id, pick(body, ['target', 'delivery', ...SELECTION_FIELDS]) as unknown as ReviewInput));
    if (chatWrite[2] === 'memories') return requireLocalAdmin(context) ?? json(200, await poly.setCodexMemories(id, pick(body, ['action', 'use', 'generate']) as unknown as CodexMemoriesInput));
    return requireLocalAdmin(context) ?? json(200, await poly.trustFolder(id));
  }
  const chat = /^\/api\/chats\/([^/]+)\/(send|stop|restart|answer|select|update|delete|images|terminals|resume-command|restore|folder|take-back|send-now|setup)$/.exec(where);
  if (!chat) return json(404, { error: 'Not found.' });
  const id = segment(chat[1]);
  switch (chat[2]) {
    // Sending to a running turn returns `message`, the id its record carries once taken by the agent.
    case 'send': return json(202, await poly.send(id, pick(body, SEND_FIELDS) as SendInput));
    // `take-back`: returns waiting messages withdrawn from Claude Code; refused for other agents.
    case 'take-back': return json(200, await poly.takeBack(id));
    // `{ id }`, a waiting message of a Claude or Codex turn (`ChatSummary.queued`): `{ outcome }`, the CLI's own Send now.
    case 'send-now': return json(200, await poly.sendNow(id, body.id as string));
    // `{ continue: true }`: continues a chat without waiting for its setup script.
    case 'setup':
      if (body.continue !== true) throw invalid('Send continue: true to continue without the setup script.');
      poly.continueSetup(id);
      break;
    case 'select': return json(200, await poly.select(id, pick(body, SELECTION_FIELDS) as Partial<Selection>));
    // `tags` replaces the chat's tag id list.
    case 'update': return json(200, await poly.updateChat(id, pick(body, ['title', 'pinned', 'archived', 'tags', 'stop']) as Parameters<Engine['updateChat']>[1]));
    // Restores a recently deleted chat (Undo) or a missing worktree; `folder` moves a chat to a chosen folder.
    case 'restore':
      try { return json(200, await poly.restoreDeletedChat(id)); } catch (error) {
        if (!(error instanceof PolyError) || error.code !== 'not-found') throw error;
      }
      return json(200, await poly.restoreWorktree(id));
    case 'folder':
      return requireLocalAdmin(context) ?? json(200, await poly.moveChatFolder(id, homeExpanded(body.folder) as string, { stop: body.stop === true }));
    // Saves a pasted image by bytes, or reads an attached/dropped image from its path.
    case 'images': {
      if (body.path !== undefined) {
        const blocked = assertRemoteStagedPath(poly, body.path, context);
        if (blocked) return blocked;
      }
      const image = pick(body, body.path !== undefined ? ['path'] : ['name', 'type', 'data']) as Parameters<Engine['saveImage']>[1];
      return json(201, { file: await poly.saveImage(id, image) });
    }
    // Opens a shell in the chat's folder (worktree if present) or in any existing non-session-store directory via `cwd`/`folder`.
    case 'terminals': {
      if (context?.remoteClient) {
        if (hasNonEmptyTerminalOverride(body.command) || hasNonEmptyTerminalOverride(body.shell)) {
          return requireLocalAdmin(context)!;
        }
        const resolved = resolveConfinedTerminalCwd(poly, id, body, context);
        if ('blocked' in resolved) return resolved.blocked;
        const options = { ...pick(body, ['cols', 'rows']), cwd: resolved.cwd } as Parameters<Terminals['open']>[1];
        return json(201, poly.terminals.open(id, options));
      }
      const requested = body.cwd !== undefined ? body.cwd : body.folder;
      if (requested !== undefined && typeof requested !== 'string') throw invalid('Name the folder by its path.');
      let cwd: string;
      if (typeof requested === 'string' && requested.trim()) {
        const chat = poly.chatFolder(id);
        const expanded = homeExpanded(requested.trim()) as string;
        cwd = sessionFolder(path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(chat.cwd, expanded));
      } else {
        cwd = place(poly, id, null, null).where.path;
      }
      const options = { ...pick(body, ['cols', 'rows', 'command', 'shell']), cwd } as Parameters<Terminals['open']>[1];
      return json(201, poly.terminals.open(id, options));
    }
    // Returns `{ command }` to resume the chat's CLI session in an external terminal.
    case 'resume-command': return requireLocalAdmin(context) ?? json(200, await poly.resumeCommand(id));
    case 'answer':
      poly.answer(id, body.requestId as string, body.answer as Answer);
      await poly.flushChat?.(id);
      break;
    // `{ requestId }` cancels a send still in progress (`cancelSend`); `{}` stops the active turn.
    case 'stop':
      if (body.requestId !== undefined) {
        const res = await poly.cancelSend(id, body.requestId as string);
        await poly.flushChat?.(id);
        return json(200, res);
      }
      poly.stop(id);
      await poly.flushChat?.(id);
      break;
    case 'restart': await poly.restartSession(id); break;
    // Returns `{ failed }` for any external CLI sessions that failed to delete when delete-with-chat is enabled.
    default: return json(200, await poly.deleteChat(id, { stop: body.stop === true }));
  }
  return json(200, {});
}
