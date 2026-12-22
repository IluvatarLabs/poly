// The file explorer behind the Files tab, ⌘P, @, Find in files and the editor.
// Lists at most 200 entries per page, and opens what any editor opens: a path relative to a folder of the project, or any
// absolute (or `~/`) path on the machine; symbolic links are followed to what they lead to, as VS Code and Orca follow
// them; every name is shown, credential files among them (`.env`, keys), read only when the user opens one. It hides from
// its lists what VS Code's `files.exclude` hides by default, `.git` and `.DS_Store`, and leaves `node_modules` out of
// ⌘P and Find in files as VS Code's `search.exclude` does. A CLI's own session store (`sessionStores`) is left out of
// every list and nothing in it is written, moved or put in the Trash (Poly never deletes or rewrites a CLI's own session
// files); a session's log opens read-only, as Orca's History opens one.
import { execFile, type ExecFileException } from 'node:child_process';
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { PolyError, type FindOptions } from '../src/contract.ts';
import { gitExecutable } from '../src/binaries.ts';
import { webImageMime as imageMime } from '../src/final-files/images.ts';
import { keepGit } from '../src/git.ts';
import {
  isCaseInsensitivePathPlatform,
  moveToTrash as platformMoveToTrash,
  supportsRecursiveWatch,
} from '../src/platform/index.ts';

// A media file's type, by its first 16 bytes and its extension.
function mediaType(bytes: Buffer, relative: string): string {
  const head = bytes.subarray(0, 16).toString('latin1');
  const extension = path.extname(relative).toLowerCase();
  let type: string | undefined;
  if (extension === '.mp3' && (head.startsWith('ID3') || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0))) type = 'audio/mpeg';
  else if (extension === '.wav' && head.startsWith('RIFF') && head.slice(8, 12) === 'WAVE') type = 'audio/wav';
  else if (['.ogg', '.oga', '.ogv'].includes(extension) && head.startsWith('OggS')) type = extension === '.ogv' ? 'video/ogg' : 'audio/ogg';
  else if (['.mp4', '.m4v', '.m4a', '.mov'].includes(extension) && head.slice(4, 8) === 'ftyp') type = extension === '.m4a' ? 'audio/mp4' : extension === '.mov' ? 'video/quicktime' : 'video/mp4';
  else if (extension === '.webm' && bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) type = 'video/webm';
  if (!type) fail('This media format is not supported by the preview.', 415);
  return type;
}
/**
 * A media file opened to be streamed from disk, never held whole (`/api/files/media`, which answers a
 * player's ranges): its type and size, and `stream(start, end)`, its bytes from `start` to `end` inclusive, read from the
 * one handle opened and checked here, which the stream closes when it ends or is destroyed. A caller that streams
 * nothing calls `close`.
 */
export async function openMedia(folder: ExplorerFolder, relative: string, options: OpenOptions = {}): Promise<{ type: string; size: number; stream: (start: number, end: number) => Readable; close: () => Promise<void> }> {
  if (!relative) fail('Choose a file.');
  const handle = await fs.promises.open(resolveInside(folder, relative, { confine: options.confine }), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) fail('Only regular files can be opened.');
    if (info.size > confirmAbove(options)) throw Object.assign(new Error(veryLarge(info.size)), { status: 413, size: info.size });
    const head = Buffer.alloc(16);
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    const type = mediaType(head.subarray(0, bytesRead), relative);
    return { type, size: info.size, stream: (start, end) => handle.createReadStream({ start, end, highWaterMark: PIECE }), close: () => handle.close() };
  } catch (error) {
    await handle.close();
    throw error;
  }
}
// The bytes a stream reads at a time, and so each piece the Mac app's pipe carries (`server/stdio.ts`).
export const PIECE = 1024 * 1024;
function fileMasks(include: string[]): string[] {
  const input = include.join(',');
  if (input.length > 4096) fail('Invalid pattern in File types.');
  const masks: string[] = []; let depth = 0, start = 0;
  for (let i = 0; i <= input.length; i++) {
    if (input[i] === '{') depth++;
    if (input[i] === '}' && --depth < 0) fail('Invalid pattern in File types.');
    if (i === input.length || (input[i] === ',' && depth === 0)) { const mask = input.slice(start, i).trim(); if (mask) masks.push(mask); start = i + 1; }
  }
  if (depth) fail('Invalid pattern in File types.');
  for (let i = 0; i < masks.length;) {
    const part = /\{([^{}]*)\}/.exec(masks[i]);
    if (!part) { i++; continue; }
    const before = masks[i].slice(0, part.index), after = masks[i].slice(part.index + part[0].length);
    const choices = part[1].split(',');
    if (masks.length + choices.length > 128) fail('Too many File types alternatives.');
    masks.splice(i, 1, ...choices.map(choice => before + choice + after));
  }
  return masks;
}
export function fileLocation(folder: ExplorerFolder, relative: string, options: ConfineOptions = {}): string {
  return resolveInside(folder, relative, { confine: options.confine });
}
/** Codex's home as the Codex CLI finds it: `$CODEX_HOME` when set and not empty, else `~/.codex` (codex-rs
 *  `utils/home-dir/src/lib.rs`, `find_codex_home`). */
export const codexHome = (): string => path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'));
/** Claude Code's home as Claude Code finds it: `$CLAUDE_CONFIG_DIR`, else `~/.claude` (code.claude.com `docs/en/settings`). */
export const claudeHome = (): string => path.resolve(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'));
/** The XDG base folders as the Node CLIs that use `xdg-basedir` find them, on macOS too: `$XDG_CONFIG_HOME` and
 *  `$XDG_DATA_HOME`, else `~/.config` and `~/.local/share`. */
const xdgConfig = (): string => path.resolve(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'));
const xdgData = (): string => path.resolve(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'));
/** OpenCode's global configuration folder, `<XDG config>/opencode` (OpenCode 1.19.6 `global/index.ts`, `xdgConfig`/opencode;
 *  its `config/config.ts` reads `opencode.jsonc`, `opencode.json` and `config.json` there). */
export const opencodeHome = (): string => path.join(xdgConfig(), 'opencode');
/** Kilo's, `<XDG config>/kilo` (Kilo `packages/core/src/global.ts`, `app = "kilo"`). */
export const kiloHome = (): string => path.join(xdgConfig(), 'kilo');
/** Pi's agent folder: `$PI_CODING_AGENT_DIR`, else `~/.pi/agent` (pi-coding-agent `src/config.ts`, `getAgentDir`). */
export const piHome = (): string => path.resolve(process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent'));
/** Antigravity CLI's user configuration (`~/.gemini/config`: skills, sub-agents, hooks, rules) and its own folder
 *  (`~/.gemini/antigravity-cli`: `settings.json`, its sessions in `brain`). */
export const antigravityConfigHome = (): string => path.join(os.homedir(), '.gemini', 'config');
export const antigravityCliHome = (): string => path.join(os.homedir(), '.gemini', 'antigravity-cli');
/** Hermes Agent's home: `$HERMES_HOME`, else `~/.hermes` (hermes-agent 0.19.0 `hermes_constants.py`, `get_hermes_home`). */
export const hermesHome = (): string => path.resolve(process.env.HERMES_HOME || path.join(os.homedir(), '.hermes'));
/**
 * An ACP agent's own global configuration files, in the order it reads them (the first that exists is the one its own
 * writes change): OpenCode's `opencode.jsonc`, `opencode.json`, `config.json` (`config/config.ts` `globalConfigFile`);
 * Kilo's `kilo.jsonc`, `kilo.json`, then OpenCode's names (Kilo `config/config.ts`); Pi's `settings.json`; Hermes Agent's
 * `config.yaml`. Only those that exist; none for an agent whose file is not known.
 */
export function agentConfigFiles(agent: string): string[] {
  const named: Record<string, string[]> = {
    opencode: ['opencode.jsonc', 'opencode.json', 'config.json'].map(file => path.join(opencodeHome(), file)),
    kilo: ['kilo.jsonc', 'kilo.json', 'opencode.jsonc', 'opencode.json', 'config.json'].map(file => path.join(kiloHome(), file)),
    'pi-acp': [path.join(piHome(), 'settings.json')],
    hermes: [path.join(hermesHome(), 'config.yaml')],
  };
  return (named[agent] || []).filter(file => { try { return fs.statSync(file).isFile(); } catch { return false; } });
}
/** The file "Edit config" opens for an agent: the first of its own that exists, else the one its own docs name. */
export function agentConfigFile(agent: string): string | null {
  const fallback: Record<string, string> = {
    opencode: path.join(opencodeHome(), 'opencode.json'), kilo: path.join(kiloHome(), 'kilo.jsonc'),
    'pi-acp': path.join(piHome(), 'settings.json'), hermes: path.join(hermesHome(), 'config.yaml'),
  };
  return agentConfigFiles(agent)[0] ?? fallback[agent] ?? null;
}
/** `name` the place's kind, `where` its path as the person reads it (the home folder written `~`); `kind` a folder Files
 *  lists as a root, or one file it opens (an instruction or settings file). */
export interface CliFolder { id: string; name: string; path: string; where: string; kind?: 'file' }
/**
 * The CLIs' own folders and files listed after the project's in Files, so that what each CLI reads opens in Poly's editor.
 * Each is a place the CLI itself reads: Claude Code's personal skills, commands, sub-agents and rules (`<home>/skills`,
 * `commands`, `agents`, `rules`), its instructions (`CLAUDE.md`) and its settings, where its hooks and starting permissions
 * are (`settings.json`), using `$CLAUDE_CONFIG_DIR` when set (code.claude.com `docs/en/claude-directory`); Codex's user
 * skills, `$HOME/.agents/skills` (learn.chatgpt.com `docs/build-skills`) and `$CODEX_HOME/skills` (codex-rs
 * `ext/skills/src/host_roots.rs`), its sub-agents (`$CODEX_HOME/agents`, `agent-roles/src/loader.rs`), its instructions
 * (`AGENTS.md`), its hooks (`hooks.json`, `hooks/src/engine/discovery.rs`) and the images it generates
 * (`$CODEX_HOME/generated_images`, `ext/image-generation/src/artifact.rs`). A project's own `.claude/` and `.codex/` are in
 * its own tree, shown once there. Each is named by its real path, a link followed to where it leads, and only while it is
 * there; one that two of these reach is listed once.
 */
export function cliFolders(): CliFolder[] {
  const home = os.homedir(), codex = codexHome(), claude = claudeHome();
  const named: [string, string, ('file' | undefined)?][] = [
    ['Claude Code skills', path.join(claude, 'skills')],
    ['Claude Code commands', path.join(claude, 'commands')],
    ['Claude Code sub-agents', path.join(claude, 'agents')],
    ['Claude Code rules', path.join(claude, 'rules')],
    ['Claude Code instructions', path.join(claude, 'CLAUDE.md'), 'file'],
    ['Claude Code settings', path.join(claude, 'settings.json'), 'file'],
    ['Codex skills', path.join(home, '.agents', 'skills')],
    ['Codex skills', path.join(codex, 'skills')],
    ['Codex sub-agents', path.join(codex, 'agents')],
    ['Codex instructions', path.join(codex, 'AGENTS.md'), 'file'],
    ['Codex hooks', path.join(codex, 'hooks.json'), 'file'],
    ['Codex generated images', path.join(codex, 'generated_images')],
    // Antigravity CLI's, as its Customize reads them (`customize.ts` `antigravityItems`).
    ['Antigravity skills', path.join(antigravityConfigHome(), 'skills')],
    ['Antigravity sub-agents', path.join(antigravityConfigHome(), 'agents')],
    ['Antigravity rules', path.join(antigravityConfigHome(), 'rules')],
    ['Antigravity instructions', path.join(antigravityConfigHome(), 'GEMINI.md'), 'file'],
    ['Antigravity settings', path.join(antigravityCliHome(), 'settings.json'), 'file'],
    // OpenCode's and Kilo's global skills, commands, agents and plugins (`{skill,skills}/**/SKILL.md`,
    // `{command,commands}/**/*.md`, `{agent,agents}/**/*.md`, `{plugin,plugins}/*.{ts,js}`, OpenCode 1.19.6
    // `skill/index.ts` and `config/{command,agent,plugin}.ts`; Kilo's are its fork's), their instructions (`AGENTS.md`)
    // and their configuration file. Their keys are in their data folders (`auth.json`), never listed here.
    ...(['opencode', 'kilo'] as const).flatMap(id => {
      const home = id === 'opencode' ? opencodeHome() : kiloHome();
      const name = id === 'opencode' ? 'OpenCode' : 'Kilo';
      return [
        ...['skill', 'skills'].map(folder => [`${name} skills`, path.join(home, folder)] as [string, string]),
        ...['command', 'commands'].map(folder => [`${name} commands`, path.join(home, folder)] as [string, string]),
        ...['agent', 'agents'].map(folder => [`${name} agents`, path.join(home, folder)] as [string, string]),
        ...['plugin', 'plugins'].map(folder => [`${name} plugins`, path.join(home, folder)] as [string, string]),
        [`${name} instructions`, path.join(home, 'AGENTS.md'), 'file'] as [string, string, 'file'],
        ...agentConfigFiles(id).map(file => [`${name} settings`, file, 'file'] as [string, string, 'file']),
      ];
    }),
    // Pi's skills, prompt templates (its commands), extensions, instructions, settings, models and MCP servers (pi-coding-agent
    // `src/config.ts`, `core/package-manager.ts`, `extensions/mcp/config.ts`); its keys (`auth.json`) and sessions never.
    ['Pi skills', path.join(piHome(), 'skills')],
    ['Pi prompts', path.join(piHome(), 'prompts')],
    ['Pi extensions', path.join(piHome(), 'extensions')],
    ['Pi instructions', path.join(piHome(), 'AGENTS.md'), 'file'],
    ['Pi settings', path.join(piHome(), 'settings.json'), 'file'],
    ['Pi MCP servers', path.join(piHome(), 'mcp.json'), 'file'],
    // Hermes Agent's skills and configuration (`hermes_constants.py`: `skills`, `config.yaml`); its keys (`.env`) never.
    ['Hermes Agent skills', path.join(hermesHome(), 'skills')],
    ['Hermes Agent settings', path.join(hermesHome(), 'config.yaml'), 'file'],
  ];
  const seen = new Set<string>();
  return named.flatMap(([name, place, kind]) => {
    let real = place;
    try {
      real = fs.realpathSync(place);
      const stat = fs.statSync(real);
      if (kind === 'file' ? !stat.isFile() : !stat.isDirectory()) return [];
    } catch (error) {
      // Not there, or not of its kind: not listed. Any other failure is listed, and said in the system's words where the
      // folder is opened (`listFolder`).
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return [];
    }
    if (seen.has(real)) return [];
    seen.add(real);
    return [{ id: real, name, path: real, where: real.startsWith(`${home}/`) ? `~${real.slice(home.length)}` : real, ...(kind ? { kind } : {}) }];
  });
}

/**
 * The CLIs' own session stores, the one place Files never opens, lists or searches: Claude Code's transcripts,
 * `<home>/projects` (code.claude.com `docs/en/claude-directory`), and Codex's rollouts, `$CODEX_HOME/sessions` and
 * `archived_sessions` (codex-rs `rollout/src/lib.rs`): left out of every list, and never written, created in, moved or put
 * in the Trash. Poly never deletes or rewrites a CLI's own session files; a session is deleted only through its CLI's own
 * means. A log opens read-only (as in Orca's Open Log). Matched by their paths and real paths, read once for the engine's
 * run, and compared case-insensitively on macOS.
 */
let stores: string[] | null = null;
const folded = (value: string): string => (isCaseInsensitivePathPlatform() ? value.toLowerCase() : value);
function sessionStores(): string[] {
  if (!stores) {
    const named = [path.join(claudeHome(), 'projects'), path.join(codexHome(), 'sessions'), path.join(codexHome(), 'archived_sessions'),
      // Antigravity CLI's conversations (`src/acp.ts`, `brain/<id>`), OpenCode's and Kilo's (`<XDG data>/<app>/storage`,
      // OpenCode 1.19.6 `storage/storage.ts`), and Pi's (`<agent folder>/sessions`, pi-coding-agent `getSessionsDir`).
      path.join(antigravityCliHome(), 'brain'), path.join(xdgData(), 'opencode', 'storage'), path.join(xdgData(), 'kilo', 'storage'),
      path.join(piHome(), 'sessions')];
    stores = [...new Set(named.flatMap(folder => {
      try { return [folder, fs.realpathSync(folder)]; } catch { return [folder]; }
    }).map(folded))];
  }
  return stores;
}
/** Whether the absolute path is one of the CLIs' session stores or lies in one (`sessionStores`). */
export function inSessionStore(target: string): boolean {
  const at = folded(path.resolve(target));
  return sessionStores().some(store => at === store || at.startsWith(`${store}${path.sep}`));
}
const storeWords = (shown: string) => `${shown} is in a CLI's own session store, which Poly does not change: its CLI does.`;
export interface ExplorerFolder {
  id: string;
  path: string;
}
export interface Listing {
  folderId: string;
  path: string;
  /** Resolved absolute folder path when listing an absolute or `~/` directory outside the project root. */
  folder?: string;
  /** `link`: a symbolic link, listed as what it leads to. */
  entries: { name: string; path: string; kind: 'directory' | 'file'; link?: true; size?: number; mtime?: number }[];
  nextOffset: number | null;
  total: number;
  sortCapped?: boolean;
}
export interface Match { path: string; line: number; column: number; text: string }

const PAGE = 200;
const STAT_SORT_CAP = 5000;
const STAT_BATCH_SIZE = 64;
// What the lists leave out, as VS Code's `files.exclude` default does (`**/.git`, `**/.DS_Store`): Git's own folder (or a
// worktree's `.git` file) and Finder's records. Each still opens by its path.
const HIDDEN = new Set(['.git', '.DS_Store']);
// What ⌘P, @ and Find in files leave out besides, as VS Code's `search.exclude` default does (`**/node_modules`).
const UNSEARCHED = new Set([...HIDDEN, 'node_modules']);
export const EXCLUDED = [...UNSEARCHED].flatMap(name => [`:(exclude,glob)**/${name}`, `:(exclude,glob)**/${name}/**`]);
// No arbitrary limit on opening a file, matching VS Code (commit 7b3cc418): a file of this machine
// opens whatever its size up to 1,024 MB ("Local almost has no limit in file size", `src/vs/platform/files/common/files.ts`
// `getLargeFileConfirmationLimit`), a larger one when the person says so, VS Code's "Open Anyway"
// (`src/vs/workbench/common/editor.ts` `createTooLargeFileError`, its words in `textFileEditor.ts`: "The file is not
// displayed in the text editor because it is very large ({0})."), and one read for a Mac from another machine asks above
// `largeFileMb` (default 100 MB, configurable 1..1,024 MB). A text file is edited and saved whatever its size; the editor
// turns its costly features off past the same threshold (`public/editor.js`). Text, images, PDFs and media alike.
const CONFIRM_LOCAL = 1024 * 1024 * 1024;
const CONFIRM_REMOTE = 100 * 1024 * 1024;
/** `anyway`: the person said "Open Anyway"; `remote`: the read is for a Mac from another machine; `confirmBytes`: optional remote byte threshold override clamped to `[1, CONFIRM_LOCAL]`; `confine`: restrict strictly within `folder.path`. */
export interface ConfineOptions { confine?: boolean }
export type ListSort = 'name' | 'mtime' | 'size' | 'kind';
export type ListOrder = 'asc' | 'desc';
export interface ListOptions extends ConfineOptions {
  sort?: ListSort;
  order?: ListOrder;
  foldersFirst?: boolean;
  hidden?: boolean;
  q?: string;
}
export interface OpenOptions extends ConfineOptions { anyway?: boolean; remote?: boolean; confirmBytes?: number }
export interface AssetOptions extends OpenOptions { root?: string }
export const confirmAbove = (options: OpenOptions = {}): number => (
  options.anyway
    ? Infinity
    : options.remote
      ? (typeof options.confirmBytes === 'number' && Number.isFinite(options.confirmBytes)
          ? Math.min(CONFIRM_LOCAL, Math.max(1, Math.floor(options.confirmBytes)))
          : CONFIRM_REMOTE)
      : CONFIRM_LOCAL
);
// VS Code's `ByteSize.formatSize`.
const sizeWords = (size: number): string => {
  const unit = ['KB', 'MB', 'GB', 'TB'].reduce<[number, string]>((found, name, at) => (size >= 1024 ** (at + 1) ? [1024 ** (at + 1), name] : found), [1, 'B']);
  return unit[1] === 'B' ? `${size}B` : `${(size / unit[0]).toFixed(2)}${unit[1]}`;
};
export const veryLarge = (size: number) => `The file is not displayed because it is very large (${sizeWords(size)}).`;
// Find in files stops at this many matches, and shows each line up to this many characters. Ours.
const MATCH_LIMIT = 1000;
const LINE_LIMIT = 500;

function fail(message: string, status = 400): never {
  throw Object.assign(new Error(message), { status });
}

/** A path inside a folder, as Git and a turn's patch name one: not absolute, no `.`, `..` or empty part, no NUL. Any other
 *  name the file system accepts is accepted (no custom character allowlist; the system's own refusal says the rest). */
export function checkRelative(value: string): void {
  if (typeof value !== 'string' || value.length === 0 || value.startsWith('/') || value.includes('\0')) fail('File paths must be nonempty relative paths.');
  if (value.split('/').some(part => part === '' || part === '.' || part === '..')) fail(`Path traversal is not supported: ${value}`);
}
// A relative path the lists show: none of its parts hidden (`HIDDEN`), and for ⌘P and search none left unsearched.
const shownIn = (relative: string, skip: Set<string> = HIDDEN): boolean => !relative.split('/').some(part => skip.has(part));

/** Of the paths of a drop or a folder named by its path (a project, a worktree root), those refused: anything that is not
 *  an absolute path, and a CLI's own session store or what is in it (`inSessionStore`). */
export function refusedPaths(paths: string[]): string[] {
  if (!Array.isArray(paths)) fail('Send the dropped paths.');
  return paths.filter(item => typeof item !== 'string' || !path.isAbsolute(item) || inSessionStore(item));
}

/**
 * The absolute path a request names: `relative` resolved from the folder once, as the system
 * resolves it, a step up (`..`) included; or, where it is absolute or begins `~/`, that path itself, wherever it is on the
 * machine, as VS Code opens a file outside its workspace. Nothing is decoded and no name is refused for its characters,
 * as Codex's file requests take a path as the file system does (`app-server/src/request_processors/fs_processor.rs`).
 */
function located(folder: ExplorerFolder, relative: string): string {
  if (typeof relative !== 'string') fail('Choose a folder or file.');
  if (relative.includes('\0')) fail('A file path cannot hold a NUL character.');
  if (relative === '~' || relative.startsWith('~/')) return path.join(os.homedir(), relative.slice(1));
  return path.resolve(folder.path, relative);
}

const CONFINED_ERR = 'Remote clients may only access files inside the project folder.';
const MAX_SYMLINK_HOPS = 40;

/**
 * Walks `relative` segment by segment inside `realFolder`, iteratively resolving every symlink hop (including chained
 * existing or dangling symlinks such as `a -> b -> /outside/pwn`) without lexically collapsing `..` across symlinks.
 * Rejects escapes, loops, or chains exceeding `MAX_SYMLINK_HOPS` with 403.
 */
function verifyConfinedRelative(realFolder: string, resolvedFolder: string, relative: string): string {
  if (typeof relative !== 'string') fail('Choose a folder or file.');
  if (relative.includes('\0')) fail('A file path cannot hold a NUL character.');
  if (relative.startsWith('/') || relative === '~' || relative.startsWith('~/') || relative.split(/[/\\]/).includes('..')) {
    fail(CONFINED_ERR, 403);
  }
  const queue = relative.split('/').filter(part => part && part !== '.');
  let cur = realFolder;
  let hops = 0;

  while (queue.length > 0) {
    const part = queue.shift()!;
    if (!part || part === '.') continue;
    if (part === '..') {
      if (folded(cur) === folded(realFolder)) fail(CONFINED_ERR, 403);
      cur = path.dirname(cur);
      if (!withinPath(cur, realFolder)) fail(CONFINED_ERR, 403);
      continue;
    }
    const next = path.join(cur, part);
    if (!withinPath(next, realFolder)) fail(CONFINED_ERR, 403);
    let st: fs.Stats;
    try {
      st = fs.lstatSync(next);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        cur = next;
        for (const rest of queue) {
          if (!rest || rest === '.') continue;
          if (rest === '..') fail(CONFINED_ERR, 403);
          cur = path.join(cur, rest);
          if (!withinPath(cur, realFolder)) fail(CONFINED_ERR, 403);
        }
        return cur;
      }
      throw error;
    }
    if (st.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) fail(CONFINED_ERR, 403);
      let rawLink: string;
      try { rawLink = fs.readlinkSync(next); } catch { fail(CONFINED_ERR, 403); }
      if (rawLink.includes('\0')) fail(CONFINED_ERR, 403);
      if (path.isAbsolute(rawLink)) {
        if (rawLink.split(/[/\\]/).includes('..')) fail(CONFINED_ERR, 403);
        const normLink = path.normalize(rawLink);
        let rel: string;
        if (withinPath(normLink, realFolder)) {
          rel = path.relative(realFolder, normLink);
        } else if (folded(resolvedFolder) !== folded(realFolder) && withinPath(normLink, resolvedFolder)) {
          rel = path.relative(resolvedFolder, normLink);
        } else {
          fail(CONFINED_ERR, 403);
        }
        const linkParts = rel ? rel.split(path.sep).filter(p => p && p !== '.') : [];
        cur = realFolder;
        queue.unshift(...linkParts);
      } else {
        const linkParts = rawLink.split('/').filter(p => p && p !== '.');
        queue.unshift(...linkParts);
      }
      continue;
    }
    cur = next;
  }
  return cur;
}

function assertConfinedPath(folder: ExplorerFolder, relative: string): { realFolder: string; target: string } {
  if (typeof relative !== 'string') fail('Choose a folder or file.');
  if (relative.includes('\0')) fail('A file path cannot hold a NUL character.');
  if (relative.startsWith('/') || relative === '~' || relative.startsWith('~/') || relative.split(/[/\\]/).includes('..')) {
    fail(CONFINED_ERR, 403);
  }
  let realFolder: string;
  try {
    realFolder = fs.realpathSync(folder.path);
  } catch {
    fail('The project folder is unavailable.', 403);
  }
  const resolvedFolder = path.resolve(folder.path);
  verifyConfinedRelative(realFolder, resolvedFolder, relative);
  const target = path.resolve(realFolder, relative);
  if (!withinPath(target, realFolder)) fail(CONFINED_ERR, 403);
  return { realFolder, target };
}

// The absolute path for the one a request names (`located`), a link followed as any editor follows it. With `missing`, the
// last step may not exist yet (a save, a new name); with `change`, it is refused where it or what it leads to is in a CLI's
// session store, which Poly never changes; with `confine`, every existing ancestor and symlink component must remain
// strictly inside `fs.realpathSync(folder.path)`.
function resolveInside(folder: ExplorerFolder, relative: string, { missing = false, change = false, confine = false } = {}): string {
  const confined = confine ? assertConfinedPath(folder, relative) : null;
  const target = confined ? confined.target : located(folder, relative);
  const shown = relative || target;
  let real: string;
  try {
    real = fs.realpathSync(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    // A link that leads nowhere is still there itself, to be renamed, moved or put in the Trash.
    let dangling = false;
    try { dangling = fs.lstatSync(target).isSymbolicLink(); } catch { /* Not there at all. */ }
    if (dangling) {
      if (change && inSessionStore(target)) fail(storeWords(shown));
      return target;
    }
    if (!missing) fail(`There is no ${shown}.`, 404);
    let parent: string;
    try { parent = fs.realpathSync(path.dirname(target)); } catch { return fail(`There is no ${shown}.`, 404); }
    real = path.join(parent, path.basename(target));
    if (confined && (!withinPath(parent, confined.realFolder) || !withinPath(real, confined.realFolder))) {
      fail(CONFINED_ERR, 403);
    }
  }
  if (confined && !withinPath(real, confined.realFolder)) fail(CONFINED_ERR, 403);
  if (change && (inSessionStore(target) || inSessionStore(real))) fail(storeWords(shown));
  return target;
}

/**
 * Verifies a path passed to local `/api/open` (Reveal in Finder or open in external app) in O(1) without scanning its
 * parent directory: normalizes trailing slashes, checks existence, refuses CLI session stores (including via symlinks),
 * and refuses hidden explorer entries (`.git`, `.DS_Store`). Returns the resolved path on disk.
 */
export function verifyOpenable(folder: ExplorerFolder, relative = ''): string {
  const clean = !relative || relative === '/' || relative === '~' || relative === '~/'
    ? relative
    : relative.replace(/\/+$/, '');
  const target = resolveInside(folder, clean);
  let real: string | null = null;
  try { real = fs.realpathSync(target); } catch { /* Dangling link or missing handled below. */ }
  if (inSessionStore(target) || (real && inSessionStore(real))) fail(storeWords(relative || target));
  if (clean && target !== '/' && (HIDDEN.has(path.basename(target)) || (real !== null && HIDDEN.has(path.basename(real))))) {
    throw new PolyError('not-found', `Poly does not open ${relative}.`);
  }
  let stat: fs.Stats | null = null;
  try { stat = fs.statSync(target); } catch {
    // Match `listFolder`: a dangling symbolic link is still listed itself (for Finder reveal).
    let dangling = false;
    try { dangling = fs.lstatSync(target).isSymbolicLink(); } catch { /* Not there. */ }
    if (!dangling) fail(`There is no ${relative || target}.`, 404);
  }
  if (stat && !stat.isDirectory() && !stat.isFile()) {
    throw new PolyError('not-found', `Poly does not open ${relative || target}.`);
  }
  return target;
}

const compareNatural = (a: string, b: string): number => a.localeCompare(b, undefined, { numeric: true });
const kindOf = (entry: { name: string; directory: boolean }): string => (entry.directory ? '' : path.extname(entry.name).slice(1).toLowerCase());

export async function listFolder(folder: ExplorerFolder, relative = '', offset = 0, options: ListOptions = {}): Promise<Listing> {
  if (!Number.isSafeInteger(offset) || offset < 0) fail('Invalid directory offset.');
  const confine = options.confine === true;
  const sort: ListSort = options.sort ?? 'name';
  const order: ListOrder = options.order === 'desc' ? 'desc' : 'asc';
  const foldersFirst = options.foldersFirst !== false;
  const hidden = options.hidden !== false;
  const query = typeof options.q === 'string' ? options.q.trim().toLowerCase() : '';
  const target = resolveInside(folder, relative, { confine });
  let realFolder: string | null = null;
  let resolvedFolder = '';
  if (confine) {
    try { realFolder = fs.realpathSync(folder.path); } catch { fail('The project folder is unavailable.', 403); }
    resolvedFolder = path.resolve(folder.path);
  }
  let realTarget = target;
  try { realTarget = fs.realpathSync(target); } catch { /* Handled by statSync below. */ }
  if (inSessionStore(target) || inSessionStore(realTarget)) fail(storeWords(relative || target));
  if (!fs.statSync(target).isDirectory()) fail('Choose a directory.');
  const targetRel = realFolder ? path.relative(realFolder, realTarget).split(path.sep).join('/') : '';
  const external = !confine && (relative === '~' || relative.startsWith('~/') || relative.startsWith('/'));
  const base = external ? target : relative.replace(/\/+$/, '');
  const join = (name: string) => (!base ? name : base === '/' ? `/${name}` : `${base}/${name}`);
  // Every name but those VS Code hides, a link listed as what it leads to (a link that leads nowhere as a file, which
  // then says so where it is opened), as Orca's tree lists one; nothing of a CLI's session store.
  const shown = fs.readdirSync(target, { withFileTypes: true }).flatMap(entry => {
    if (HIDDEN.has(entry.name)) return [];
    if (!hidden && entry.name.startsWith('.')) return [];
    if (query && !entry.name.toLowerCase().includes(query)) return [];
    const full = path.join(target, entry.name);
    if (inSessionStore(full)) return [];
    if (entry.isSymbolicLink()) {
      if (realFolder) {
        const entryRel = targetRel ? `${targetRel}/${entry.name}` : entry.name;
        try { verifyConfinedRelative(realFolder, resolvedFolder, entryRel); } catch { return []; }
      }
      let stat: fs.Stats | null = null;
      try {
        const real = fs.realpathSync(full);
        if (inSessionStore(real)) return [];
        if (realFolder && !withinPath(real, realFolder)) return [];
        stat = fs.statSync(real);
      } catch {
        // Dangling link inside `realFolder` (verified above) stays listed as a link.
      }
      return [{ name: entry.name, full, directory: stat?.isDirectory() === true, link: true, stat }];
    }
    return entry.isDirectory() || entry.isFile()
      ? [{ name: entry.name, full, directory: entry.isDirectory(), link: false, stat: null as fs.Stats | null }]
      : [];
  });

  const dir = order === 'desc' ? -1 : 1;
  const folderOrder = (a: { directory: boolean }, b: { directory: boolean }) => (foldersFirst ? Number(b.directory) - Number(a.directory) : 0);
  let ordered = shown;
  let sortCapped = false;

  if (sort === 'name') {
    ordered.sort((a, b) => folderOrder(a, b) || dir * compareNatural(a.name, b.name));
  } else if (sort === 'kind') {
    ordered.sort((a, b) => folderOrder(a, b) || dir * compareNatural(kindOf(a), kindOf(b)) || compareNatural(a.name, b.name));
  } else {
    // Event-loop safe async batched stat for mtime/size sorting, capped at STAT_SORT_CAP entries.
    let toSort = shown;
    let tail: typeof shown = [];
    if (shown.length > STAT_SORT_CAP) {
      shown.sort((a, b) => folderOrder(a, b) || compareNatural(a.name, b.name));
      toSort = shown.slice(0, STAT_SORT_CAP);
      tail = shown.slice(STAT_SORT_CAP);
      sortCapped = true;
    }
    const needStat = toSort.filter(entry => !entry.stat && !entry.link);
    for (let i = 0; i < needStat.length; i += STAT_BATCH_SIZE) {
      const batch = needStat.slice(i, i + STAT_BATCH_SIZE);
      await Promise.all(batch.map(async entry => {
        try { entry.stat = await fs.promises.stat(entry.full); } catch { /* Entry disappeared between readdir and stat. */ }
      }));
    }
    if (sort === 'mtime') {
      toSort.sort((a, b) => {
        const fc = folderOrder(a, b);
        if (fc !== 0) return fc;
        const ma = a.stat ? a.stat.mtimeMs : -1;
        const mb = b.stat ? b.stat.mtimeMs : -1;
        if (ma !== mb) return dir * (ma - mb);
        return compareNatural(a.name, b.name);
      });
    } else {
      toSort.sort((a, b) => {
        const fc = folderOrder(a, b);
        if (fc !== 0) return fc;
        const sa = a.directory ? -1 : (a.stat ? a.stat.size : -1);
        const sb = b.directory ? -1 : (b.stat ? b.stat.size : -1);
        if (sa !== sb) return dir * (sa - sb);
        return compareNatural(a.name, b.name);
      });
    }
    ordered = tail.length ? [...toSort, ...tail] : toSort;
  }

  const page = ordered.slice(offset, offset + PAGE).map(entry => {
    let stat = entry.stat;
    if (!stat && !entry.link) {
      try { stat = fs.statSync(entry.full); } catch { /* Entry disappeared between readdir and stat. */ }
    }
    return {
      name: entry.name,
      path: join(entry.name),
      kind: entry.directory ? 'directory' as const : 'file' as const,
      ...(entry.link ? { link: true as const } : {}),
      ...(!entry.directory && stat ? { size: stat.size } : {}),
      ...(stat ? { mtime: stat.mtimeMs } : {}),
    };
  });
  return {
    folderId: folder.id,
    path: base,
    ...(external ? { folder: target } : {}),
    entries: page,
    nextOffset: ordered.length > offset + PAGE ? offset + PAGE : null,
    total: ordered.length,
    ...(sortCapped ? { sortCapped: true } : {}),
  };
}

// A regular file's bytes from an already-resolved path, up to `limit`. O_NONBLOCK keeps a FIFO from hanging the open.
async function readRegularTarget(target: string, limit: number, tooLarge: string | ((size: number) => string)): Promise<{ target: string; bytes: Buffer; info: fs.Stats }> {
  const handle = await fs.promises.open(target, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) fail('Only regular files can be opened.');
    // A file past the confirmation limit says so with 413 and its size, for the page's "Open Anyway".
    if (info.size > limit) throw Object.assign(new Error(typeof tooLarge === 'string' ? tooLarge : tooLarge(info.size)), { status: 413, size: info.size });
    // One byte more than the reported size shows whether the file grew while it was read.
    const buffer = Buffer.alloc(info.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== info.size) fail('The file changed while reading. Try again.', 409);
    return { target, bytes: buffer.subarray(0, bytesRead), info };
  } finally {
    await handle.close();
  }
}

// A regular file's bytes, a link followed to the file it leads to, up to `limit`.
async function readRegular(folder: ExplorerFolder, relative: string, limit: number, tooLarge: string | ((size: number) => string), options: ConfineOptions = {}): Promise<{ target: string; bytes: Buffer; info: fs.Stats }> {
  if (!relative) fail('Choose a file.');
  const target = resolveInside(folder, relative, { confine: options.confine });
  return readRegularTarget(target, limit, tooLarge);
}

// Each folder's files and folders, walked once and kept while they are used, as T3 Code keeps its workspace search
// index (`apps/server/src/workspace/WorkspaceSearchIndex.ts`), and searched here, so that the page is sent the best few
// and never the folder whole: what the walk finds within 15 seconds (`WORKSPACE_INDEX_SCAN_TIMEOUT_MS`; past it,
// `truncated`); kept current by a watch of the folder, as T3's index watches its (on a Mac, the system's own recursive
// `fs.watch`; elsewhere, walked again when older than 2 seconds, T3's `UNWATCHED_SYMLINK_SCAN_TTL_MS`), each change of a
// file that is listed marking it for a new walk, which runs while the last one still answers (T3: "the finder answers from
// its previous index until it finishes"); dropped after 15 minutes unused (`WORKSPACE_INDEX_IDLE_TTL`). Searched, it sends
// the best `limit` in T3's tiers (`search`; its composer asks for 80, `COMPOSER_PATH_SEARCH_LIMIT` in
// `apps/web/src/state/queries.ts`), never more than T3's listing's 25,000 (`WORKSPACE_INDEX_MAX_ENTRIES`).
const INDEX_LIST_LIMIT = 25_000;
const INDEX_SEARCH_LIMIT = 80;
const INDEX_SCAN_TIME = 15_000;
const INDEX_UNWATCHED_TIME = 2_000;
const INDEX_IDLE_TIME = 15 * 60_000;
/** A folder's index: its entries in the walk's order (nearest first), a folder's ending in `/`; what Git ignores there. */
interface FileIndex {
  entries: string[]; ignored: Set<string>; truncated: boolean; builtAt: number; dirty: boolean;
  building: Promise<void> | null; watcher: fs.FSWatcher | null; idle: NodeJS.Timeout | null;
}
const indexes = new Map<string, FileIndex>();

/**
 * Walks the whole folder, keeping every entry, as Codex's file search walks one (`codex-rs/file-search/src/lib.rs`,
 * `walker_worker`: hidden entries in, links followed), until T3's 15 seconds. What Git ignores is left out where the folder
 * is in a repository, as that walker's `require_git(true)` does, read in one call as T3 reads it (`listGitIgnoredPaths`:
 * `git ls-files --others --ignored --exclude-standard --directory`); besides, what VS Code's search leaves out
 * (`UNSEARCHED`) and the CLIs' session stores. A linked folder is walked once, and not where it leads back inside the
 * folder, which is walked already.
 */
async function walkFolder(base: string, confine = false): Promise<{ entries: string[]; ignored: Set<string>; truncated: boolean }> {
  let root = base;
  try { root = fs.realpathSync(base); } catch { /* Read as named. */ }
  const started = Date.now();
  // Paths relative to the folder, a folder's with its `/`; none where it is in no repository or Git cannot say.
  const listed = await readGit(base, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'], { timeout: INDEX_SCAN_TIME, maxBuffer: 64 * 1024 * 1024 });
  const ignored = new Set(listed.code === 0 ? listed.stdout.split('\0').filter(Boolean) : []);
  const walked = new Set<string>();
  const entries: string[] = [];
  const queue = [''];
  for (let next = 0; next < queue.length; next++) {
    if (Date.now() - started > INDEX_SCAN_TIME) return { entries, ignored, truncated: true };
    const relative = queue[next];
    let found: fs.Dirent[];
    try { found = await fs.promises.readdir(relative ? path.join(base, relative) : base, { withFileTypes: true }); } catch { continue; }
    for (const entry of found) {
      if (UNSEARCHED.has(entry.name)) continue;
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (ignored.has(child) || ignored.has(`${child}/`)) continue;
      const full = path.join(base, child);
      if (inSessionStore(full)) continue;
      let directory = entry.isDirectory();
      let file = entry.isFile();
      if (entry.isSymbolicLink()) {
        let real: string;
        try { real = await fs.promises.realpath(full); } catch { continue; }
        const stat = await fs.promises.stat(real).catch(() => null);
        if (!stat || inSessionStore(real)) continue;
        if (confine && !withinPath(real, root)) continue;
        directory = stat.isDirectory();
        file = stat.isFile();
        if (directory && (real === root || real.startsWith(`${root}${path.sep}`) || walked.has(real))) continue;
        if (directory) walked.add(real);
      }
      if (directory) {
        queue.push(child);
        entries.push(`${child}/`);
      } else if (file) entries.push(child);
    }
  }
  return { entries, ignored, truncated: false };
}

// A new walk of the index's folder, one at a time; a change while it runs marks the index for the one after. A walk that
// fails leaves the last one answering, marked for another; the first one's failure is the request's.
function rewalk(index: FileIndex, base: string, confine = false): Promise<void> {
  if (index.building) return index.building;
  index.dirty = false;
  index.building = walkFolder(base, confine).then(found => {
    Object.assign(index, found, { builtAt: Date.now() });
  }, error => {
    index.dirty = true;
    if (index.builtAt === 0) throw error;
  }).finally(() => { index.building = null; });
  return index.building;
}

/** The folder's index, walked at its first use and kept while used. */
async function indexOf(folder: ExplorerFolder, confine = false): Promise<FileIndex> {
  const base = resolveInside(folder, '', { confine });
  let realKey = base;
  try { realKey = fs.realpathSync(base); } catch { /* Kept by its name. */ }
  const key = confine ? `${realKey}\0confined` : realKey;
  let index = indexes.get(key);
  if (!index) {
    const made: FileIndex = { entries: [], ignored: new Set(), truncated: false, builtAt: 0, dirty: true, building: null, watcher: null, idle: null };
    index = made;
    indexes.set(key, made);
    if (supportsRecursiveWatch()) {
      try {
        // A change to anything the walk lists marks the index; one to what it leaves out does not.
        made.watcher = fs.watch(base, { recursive: true, persistent: false }, (_event, name) => {
          const changed = typeof name === 'string' ? name.split(path.sep).join('/') : null;
          if (changed === null) { made.dirty = true; return; }
          const parts = changed.split('/');
          if (parts.some(part => UNSEARCHED.has(part))) return;
          for (let at = 1; at <= parts.length; at++) {
            const above = parts.slice(0, at).join('/');
            if (made.ignored.has(above) || made.ignored.has(`${above}/`)) return;
          }
          made.dirty = true;
        });
        made.watcher.on('error', () => { made.watcher?.close(); made.watcher = null; });
      } catch { made.watcher = null; }
    }
  }
  const held = index;
  if (held.idle) clearTimeout(held.idle);
  held.idle = setTimeout(() => { held.watcher?.close(); if (indexes.get(key) === held) indexes.delete(key); }, INDEX_IDLE_TIME);
  held.idle.unref();
  if (held.builtAt === 0) {
    try { await rewalk(held, base, confine); } catch (error) {
      held.watcher?.close();
      clearTimeout(held.idle);
      if (indexes.get(key) === held) indexes.delete(key);
      throw error;
    }
  } else if (held.dirty || (!held.watcher && Date.now() - held.builtAt > INDEX_UNWATCHED_TIME)) void rewalk(held, base, confine).catch(() => {});
  return held;
}

// T3 Code's last tier, the typed letters in order (`packages/shared/src/searchRanking.ts`, `scoreSubsequenceMatch`), lower
// the better, from where the first falls, the gaps between them, the span they cover and the length beyond the query; null
// where they are not all there in order.
function letters(value: string, query: string): number | null {
  if (!query) return 0;
  let at = 0;
  let first = -1;
  let previous = -1;
  let gaps = 0;
  for (let index = 0; index < value.length; index++) {
    if (value[index] !== query[at]) continue;
    if (first === -1) first = index;
    if (previous !== -1) gaps += index - previous - 1;
    previous = index;
    if (++at === query.length) return first * 2 + gaps * 3 + (index - first + 1 - query.length) + Math.min(64, value.length - query.length);
  }
  return null;
}

// A value ranked in T3 Code's tiers (`searchRanking.ts`, `scoreQueryMatch`): exact match, then prefix, then
// a word's start (after a space, `-`, `_`, `.` or `/`), then anywhere, each nearer the front and shorter the better within
// its tier; then the letters in order where `fuzzy`. Each tier a thousand apart, so that no position crosses into the next.
const TIER = 1000;
function tiered(value: string, query: string, fuzzy: boolean): number | null {
  if (value === query) return 0;
  const penalty = Math.min(64, value.length - query.length);
  if (value.startsWith(query)) return TIER + penalty;
  let start = -1;
  for (const marker of [' ', '-', '_', '.', '/']) {
    const at = value.indexOf(marker + query);
    if (at !== -1 && (start === -1 || at + 1 < start)) start = at + 1;
  }
  if (start !== -1) return 2 * TIER + Math.min(start, 400) * 2 + penalty;
  const at = value.indexOf(query);
  if (at !== -1) return 3 * TIER + Math.min(at, 400) * 2 + penalty;
  const scattered = fuzzy ? letters(value, query) : null;
  return scattered === null ? null : 4 * TIER + Math.min(scattered, 3 * TIER);
}
// A path against what is typed, word by word (each word must be found): its own name's tiers first, then its whole path's,
// as a file finder ranks the name before the folders it is in (fff, which T3's `search` asks; VS Code's quick open
// scores the label before the description); the letters in order last of all, name before path.
function score(path: string, words: string[], fuzzy: boolean): number | null {
  const lower = path.toLowerCase();
  const name = lower.slice(lower.lastIndexOf('/') + 1);
  let total = 0;
  for (const word of words) {
    const own = tiered(name, word, false);
    const whole = own === null ? tiered(lower, word, false) : null;
    let found = own ?? (whole === null ? null : 4 * TIER + whole);
    if (found === null && fuzzy) {
      const near = tiered(name, word, true);
      const far = near === null ? tiered(lower, word, true) : null;
      found = near !== null ? 8 * TIER + near : far === null ? null : 16 * TIER + far;
    }
    if (found === null) return null;
    total += found;
  }
  return total;
}

/**
 * Searches the folder's index for what is typed, as T3 Code's `search` finds it: the best `limit` (80 unless asked) of
 * the files, the folders, or both, each with its kind, ranked in T3's tiers (`score`), case-insensitively, nearest first
 * among equals; `truncated` where more matched, or where the walk ended before the folder did. `fuzzy: false` (Files'
 * filter) keeps only the entries that hold every word.
 */
export async function searchFiles(folder: ExplorerFolder, query: string, options: { limit?: number; kind?: 'file' | 'directory'; fuzzy?: boolean; confine?: boolean } = {}): Promise<{ entries: { path: string; kind: 'file' | 'directory' }[]; truncated: boolean }> {
  const index = await indexOf(folder, options.confine === true);
  // No more than the listing gives, so that a query never sends the folder whole.
  const limit = Number.isSafeInteger(options.limit) && options.limit! > 0 ? Math.min(options.limit!, INDEX_LIST_LIMIT) : INDEX_SEARCH_LIMIT;
  const words = (typeof query === 'string' ? query : '').trim().toLowerCase().slice(0, 256).split(/\s+/).filter(Boolean);
  const fuzzy = options.fuzzy !== false;
  const best: { score: number; at: number }[] = [];
  let matched = 0;
  index.entries.forEach((entry, at) => {
    const directory = entry.endsWith('/');
    if ((options.kind === 'file' && directory) || (options.kind === 'directory' && !directory)) return;
    const found = words.length ? score(directory ? entry.slice(0, -1) : entry, words, fuzzy) : 0;
    if (found === null) return;
    matched++;
    if (best.length === limit && found >= best[limit - 1].score) return;
    let low = 0;
    let high = best.length;
    while (low < high) { const middle = (low + high) >> 1; if (best[middle].score <= found) low = middle + 1; else high = middle; }
    best.splice(low, 0, { score: found, at });
    if (best.length > limit) best.pop();
  });
  return {
    entries: best.map(({ at }) => {
      const entry = index.entries[at];
      return entry.endsWith('/') ? { path: entry.slice(0, -1), kind: 'directory' as const } : { path: entry, kind: 'file' as const };
    }),
    truncated: matched > limit || index.truncated,
  };
}

/**
 * Detects whether a file is text, and in which encoding, by its first 512 bytes, as VS Code decides before it
 * decodes a file (`src/vs/workbench/services/textfile/common/encoding.ts`, `detectEncodingFromBuffer` with its
 * `ZERO_BYTE_DETECTION_BUFFER_MAX_LEN` of 512 and no guessing, the default; read in VS Code 1.128.0's `encoding.js` as
 * Cursor bundles it, `Cursor.app/Contents/Resources/app/out/vs/workbench/workbench.desktop.main.js`): a byte order mark
 * names UTF-16 or UTF-8; else a zero byte in the sample makes it binary, unless every zero falls where UTF-16's high
 * bytes do (all at odd places: little-endian; all at even: big-endian). The file is never decoded here, so no size is too
 * large to be told text. As a WHATWG label, for the page's `TextDecoder`; UTF-8 where nothing else is named.
 */
function sniff(bytes: Buffer): { binary: boolean; encoding: 'utf-8' | 'utf-16le' | 'utf-16be' } {
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return { binary: false, encoding: 'utf-16be' };
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return { binary: false, encoding: 'utf-16le' };
  let little = true, big = true, zero = false;
  for (let at = 0; at < bytes.length && at < 512; at++) {
    const odd = at % 2 === 1, isZero = bytes[at] === 0;
    if (isZero) zero = true;
    if (little && (odd ? !isZero : isZero)) little = false;
    if (big && (odd ? isZero : !isZero)) big = false;
    if (isZero && !little && !big) break;
  }
  if (!zero) return { binary: false, encoding: 'utf-8' };
  return little ? { binary: false, encoding: 'utf-16le' } : big ? { binary: false, encoding: 'utf-16be' } : { binary: true, encoding: 'utf-8' };
}
/**
 * Determines the encoding a browser reads a page in, shared by the Files tab's source and its preview
 * (`src/final-files/html.ts`, `decodePage`): a byte order mark; else the charset its `<meta charset>` or `<meta
 * http-equiv="Content-Type">` names in its first 1,024 bytes, where a decoder knows it (UTF-16 declared there is not believed, as browsers do not); else UTF-8 where the bytes are UTF-8;
 * else windows-1252. A WHATWG label, as `TextDecoder` names it.
 */
export function pageEncoding(bytes: Buffer): string {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be';
  const declared = /<meta\b[^>]*?charset\s*=\s*["']?\s*([\w.:-]+)/i.exec(bytes.subarray(0, 1024).toString('latin1'))?.[1];
  if (declared && !/^utf-?16/i.test(declared)) { try { return new TextDecoder(declared).encoding; } catch { /* A label no decoder knows. */ } }
  return isUtf8(bytes) ? 'utf-8' : 'windows-1252';
}

const hashOf = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');

/**
 * A text file, for its tab's editor: its bytes as they are on disk, which the page decodes in `encoding`
 * (sent as raw bytes, never inside JSON, so no size of file is too large for the engine to carry). An HTML
 * page is text in the encoding a browser reads it in (`pageEncoding`); any other file is text unless its head
 * says binary (`sniff`). `mtime` and `hash` (its bytes' SHA-256) go back with its save, which refuses when the file changed
 * since.
 */
export async function readText(folder: ExplorerFolder, relative: string, options: OpenOptions = {}): Promise<{ path: string; bytes: Buffer; encoding: string; mtime: number; size: number; hash: string }> {
  const { bytes, info } = await readRegular(folder, relative, confirmAbove(options), veryLarge, options);
  let encoding: string;
  if (/\.html?$/i.test(relative)) encoding = pageEncoding(bytes);
  else {
    const found = sniff(bytes);
    if (found.binary) fail('This is not a text file.', 415);
    // No encoding guess past this, matching VS Code's default (`files.autoGuessEncoding: false`): a file that is
    // not valid UTF-8 is still `utf-8`, shown with replacement characters as VS Code shows it, and its tab keeps it
    // read-only (`public/final-files/pane.js`, `readOnlyOf`), so nothing is saved over bytes that were not read.
    encoding = found.encoding;
  }
  return { path: relative, bytes, encoding, mtime: info.mtimeMs, size: bytes.length, hash: hashOf(bytes) };
}

/** An image's or a PDF's bytes, which the page shows as themselves. */
export async function readRaw(folder: ExplorerFolder, relative: string, options: OpenOptions = {}): Promise<{ type: string; data: Buffer }> {
  const { bytes } = await readRegular(folder, relative, confirmAbove(options), veryLarge, options);
  const type = imageMime(bytes) ?? (bytes.subarray(0, 5).toString('latin1') === '%PDF-' ? 'application/pdf' : null);
  if (!type) fail('Only PNG, JPEG, GIF and WebP images and PDFs show here.', 415);
  return { type, data: bytes };
}

const ASSET_IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
};

const ASSET_TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.csv': 'text/plain; charset=utf-8',
  '.tsv': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
  '.pdf': 'application/pdf',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.ogv': 'video/ogg',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
};

const withinPath = (child: string, parent: string): boolean => {
  const c = folded(child), p = folded(parent);
  if (c === p) return true;
  const prefix = p.endsWith(path.sep) ? p : `${p}${path.sep}`;
  return c.startsWith(prefix);
};

const hasGitSegment = (value: string): boolean => value.split(/[/\\]/).some(part => part.toLowerCase() === '.git');
const isEnvFilename = (name: string): boolean => {
  const lower = name.toLowerCase();
  return lower === '.env' || lower.startsWith('.env.');
};

/**
 * A file's raw bytes with an accurate web MIME type for rendering remote HTML pages and their relative assets
 * (`GET /api/files/asset`). Enforces regular-file, size, session-store, symlink confinement to `options.root` (or
 * `folder.path`), home-directory non-expansion (matching `BrowserHost.local`), and `.git`/`.env` refusal guards.
 */
export async function readAsset(folder: ExplorerFolder, relative: string, options: AssetOptions = {}): Promise<{ type: string; data: Buffer }> {
  if (!relative) fail('Choose a file.');
  const target = resolveInside(folder, relative, { confine: options.confine });
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') fail(`There is no ${relative}.`, 404);
    throw error;
  }
  if (refusedPaths([target, realTarget]).length) fail(storeWords(relative), 403);
  const rawRoot = options.confine ? folder.path : (options.root ? options.root : folder.path);
  if (rawRoot.includes('\0')) fail('A file path cannot hold a NUL character.');
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(path.resolve(rawRoot));
  } catch {
    fail('This page may open files only inside the folder it was opened from.', 403);
  }
  if (!withinPath(realTarget, realRoot)) {
    fail('This page may open files only inside the folder it was opened from.', 403);
  }
  let realHome = path.resolve(os.homedir());
  try { realHome = fs.realpathSync(realHome); } catch { /* Fall back to resolved homedir. */ }
  if (withinPath(realHome, realRoot) && folded(realTarget) !== folded(realRoot)) {
    fail('This page may not read files across the home directory.', 403);
  }
  const relFromRoot = path.relative(realRoot, realTarget);
  if (hasGitSegment(relFromRoot) || hasGitSegment(relative) || hasGitSegment(realTarget)
    || isEnvFilename(path.basename(realTarget)) || isEnvFilename(path.basename(target))) {
    fail('This file cannot be served to a web page.', 403);
  }
  const { bytes } = await readRegularTarget(realTarget, confirmAbove(options), veryLarge);
  const ext = path.extname(relative).toLowerCase() || path.extname(realTarget).toLowerCase();
  let type: string;
  if (ext === '.html' || ext === '.htm') type = `text/html; charset=${pageEncoding(bytes)}`;
  else if (Object.hasOwn(ASSET_IMAGE_TYPES, ext)) type = imageMime(bytes) ?? ASSET_IMAGE_TYPES[ext];
  else if (Object.hasOwn(ASSET_TYPES, ext)) type = ASSET_TYPES[ext];
  else type = imageMime(bytes) ?? 'application/octet-stream';
  return { type, data: bytes };
}

/**
 * Saves a file's text in place, as an editor saves, through a link to the file it leads to. With `mtime`, the file
 * must still be as it was read: one whose time moved is still accepted where `hash` is given and its bytes are the same
 * (so a file touched without content changes is not a conflict); one that changed or disappeared throws
 * `conflict`, carrying its current `mtime` (null when it went), and the tab offers Compare, Reload or Save anyway.
 * Without it the text is written whatever is there, and a missing file is recreated.
 */
export async function writeText(folder: ExplorerFolder, relative: string, text: string, mtime?: number | null, hash?: string | null, options: ConfineOptions = {}): Promise<{ mtime: number; hash: string }> {
  if (typeof text !== 'string') fail('Send the file’s text.');
  if (!relative) fail('Choose a file.');
  const confine = options.confine === true;
  const target = resolveInside(folder, relative, { missing: true, change: true, confine });
  if (confine && fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()) {
    fail(CONFINED_ERR, 403);
  }
  let now: fs.Stats | null = null;
  try { now = await fs.promises.stat(target); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (now && !now.isFile()) fail('Only regular files can be saved.');
  if (mtime !== undefined && mtime !== null && now?.mtimeMs !== mtime) {
    const same = typeof hash === 'string' && now !== null && hashOf(await fs.promises.readFile(target)) === hash;
    if (!same) throw Object.assign(new PolyError('conflict', 'This file changed on disk since it was opened.'), { mtime: now?.mtimeMs ?? null });
  }
  const openFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (confine ? fs.constants.O_NOFOLLOW : 0);
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(target, openFlags, 0o644);
  } catch (error) {
    if (confine && (error as NodeJS.ErrnoException).code === 'ELOOP') fail(CONFINED_ERR, 403);
    throw error;
  }
  try {
    if (!(await handle.stat()).isFile()) fail('Only regular files can be saved.');
    await handle.writeFile(text, 'utf8');
    return { mtime: (await handle.stat()).mtimeMs, hash: hashOf(text) };
  } finally {
    await handle.close();
  }
}

// Files' New file, New folder and Rename, as Orca's Explorer makes and renames (`file-explorer-row-context-menu.tsx`);
// a rename whose `to` names other folders is a move (for example, a row dragged onto a folder). Each path is resolved as
// every other here (`resolveInside`), and nothing that stands is replaced: a new name already taken is refused, so a rename
// never writes over a file as `rename(2)` would; a link is renamed or moved itself, not what it leads to.
const taken = (relative: string): never => fail(`${relative} already exists.`, 409);

/** Creates an empty file at `relative`, in a folder that exists. */
export async function createFile(folder: ExplorerFolder, relative: string, options: ConfineOptions = {}): Promise<void> {
  if (!relative) fail('Name the new file.');
  const target = resolveInside(folder, relative, { missing: true, change: true, confine: options.confine });
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(target, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o644);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') taken(relative);
    throw error;
  }
  await handle.close();
}

/** Creates a folder at `relative`, in a folder that exists. */
export async function makeFolder(folder: ExplorerFolder, relative: string, options: ConfineOptions = {}): Promise<void> {
  if (!relative) fail('Name the new folder.');
  const target = resolveInside(folder, relative, { missing: true, change: true, confine: options.confine });
  try {
    await fs.promises.mkdir(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') taken(relative);
    throw error;
  }
}

/**
 * Gives a file or folder a new name, `to`, inside the same workspace folder. The same entry under another case of
 * its name (on a case-insensitive filesystem) is a rename, not a name conflict.
 */
export async function renameEntry(folder: ExplorerFolder, relative: string, to: string, options: ConfineOptions = {}): Promise<void> {
  if (!relative || !to) fail('Name what to rename and its new name.');
  const confine = options.confine === true;
  const from = resolveInside(folder, relative, { change: true, confine });
  if (confine && folded(path.resolve(from)) === folded(fs.realpathSync(folder.path))) fail(CONFINED_ERR, 403);
  const target = resolveInside(folder, to, { missing: true, change: true, confine });
  if (from === target) return;
  let there: fs.Stats | null = null;
  try { there = await fs.promises.lstat(target); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (there) {
    const here = await fs.promises.lstat(from);
    if (here.ino !== there.ino || here.dev !== there.dev) taken(to);
  }
  await fs.promises.rename(from, target);
}

const execFileAsync = promisify(execFile);

// ---- Move to Trash, copy, duplicate, and files dropped in from Finder, as Orca's and VS Code's explorers do --------------

/** The first free name for `name` in `dir`: itself where it is free (unless `copy`), else "name copy.ext", then "name copy
 *  2.ext", as Finder and VS Code (`explorer.incrementalNaming` "simple") name a copy; a folder keeps no extension. */
function freeName(dir: string, name: string, copy: boolean, folder: boolean): string {
  const free = (candidate: string) => { try { fs.lstatSync(path.join(dir, candidate)); return false; } catch { return true; } };
  if (!copy && free(name)) return name;
  const extension = folder ? '' : path.extname(name);
  const stem = extension ? name.slice(0, -extension.length) : name;
  for (let count = 1; ; count++) {
    const candidate = `${stem} copy${count > 1 ? ` ${count}` : ''}${extension}`;
    if (free(candidate)) return candidate;
  }
}
// A folder copied into itself would never end.
const inside = (child: string, parent: string): boolean => child === parent || child.startsWith(`${parent}${path.sep}`);
/** The path a copy answers with: as the request named its folder (relative), or absolute where it named an absolute one. */
const named = (relativeDir: string, name: string): string => (relativeDir ? `${relativeDir}/${name}` : name);

/** One file or folder copied whole, its links kept as links (`verbatimSymlinks`), nothing that stands written over. */
async function copyWhole(from: string, to: string): Promise<void> {
  let real = from;
  try { real = fs.realpathSync(from); } catch { /* A dangling link: copied as the link it is. */ }
  if (inside(path.resolve(to), real)) fail('A folder cannot be copied into itself.');
  await fs.promises.cp(from, to, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true, preserveTimestamps: true });
}

/**
 * Duplicate and Paste: a copy of the file or folder `relative`, at `to` where it is given (refused where taken), else
 * beside it under the first free "name copy.ext" (`freeName`). Answers the copy's path, as the request names paths.
 */
export async function copyEntry(folder: ExplorerFolder, relative: string, to?: string | null, options: ConfineOptions = {}): Promise<{ path: string }> {
  if (!relative) fail('Name what to copy.');
  const confine = options.confine === true;
  const from = resolveInside(folder, relative, { confine });
  if (confine && folded(path.resolve(from)) === folded(fs.realpathSync(folder.path))) fail(CONFINED_ERR, 403);
  const directory = fs.statSync(from, { throwIfNoEntry: false })?.isDirectory() === true;
  if (typeof to === 'string' && to) {
    const target = resolveInside(folder, to, { missing: true, change: true, confine });
    try { fs.lstatSync(target); taken(to); } catch (error) { if ((error as { status?: number }).status) throw error; }
    await copyWhole(from, target);
    return { path: to };
  }
  if (inSessionStore(path.dirname(from))) fail(storeWords(relative));
  const name = freeName(path.dirname(from), path.basename(from), true, directory);
  await copyWhole(from, path.join(path.dirname(from), name));
  const parent = relative.includes('/') ? relative.slice(0, relative.lastIndexOf('/')) : '';
  return { path: named(parent, name) };
}

/**
 * Files and folders dropped from Finder (or another folder) copied into `to`, a folder of this one ('' its top),
 * each under its own name, or the first free "name copy.ext" where that is taken, as Orca's explorer takes a drop
 * (`dropped-path-resolution.ts`) and VS Code pastes one. `paths` are absolute. Answers each copy's path.
 */
export async function importEntries(folder: ExplorerFolder, paths: string[], to = '', options: ConfineOptions = {}): Promise<{ paths: string[] }> {
  if (!Array.isArray(paths) || !paths.length || paths.some(item => typeof item !== 'string' || !path.isAbsolute(item))) fail('Send the dropped files by their absolute paths.');
  if (typeof to !== 'string') fail('Choose the folder they go into.');
  const dir = resolveInside(folder, to, { change: true, confine: options.confine });
  if (!fs.statSync(dir).isDirectory()) fail('Choose a folder to drop into.');
  const made: string[] = [];
  for (const source of paths) {
    let stat: fs.Stats;
    try { stat = fs.lstatSync(source); } catch { return fail(`There is no ${source}.`, 404); }
    const name = freeName(dir, path.basename(source), false, stat.isDirectory());
    await copyWhole(source, path.join(dir, name));
    made.push(named(to, name));
  }
  return { paths: made };
}

/**
 * Move to Trash, as every IDE's Delete does (Orca `FileExplorer.tsx`, VS Code "Move to Trash"): delegates to
 * `src/platform/index.ts` (`trash` on macOS, XDG Trash / `gio` on Linux, Recycle Bin on Windows). `{ trashed: false, reason }`
 * where no Trash takes it (another disk, no Trash there), and the page asks, as Orca asks, "Couldn't move '{name}' to the
 * Trash. Delete it permanently?"; with `permanent`, it is deleted for good (Orca's `deletePath({ permanent: true })`).
 * A link goes itself, not what it leads to. The folder itself is refused.
 */
export async function trashEntry(folder: ExplorerFolder, relative: string, permanent = false, options: ConfineOptions = {}): Promise<{ trashed: boolean; reason?: string }> {
  if (!relative) fail('Choose what to move to the Trash.');
  const confine = options.confine === true;
  const target = resolveInside(folder, relative, { change: true, confine });
  if (path.resolve(target) === path.resolve(folder.path) || (confine && folded(path.resolve(target)) === folded(fs.realpathSync(folder.path)))) {
    fail('A folder of the project is removed from the project, not put in the Trash here.');
  }
  if (permanent) {
    await fs.promises.rm(target, { recursive: true, force: true });
    return { trashed: true };
  }
  return moveToTrash(target);
}

/**
 * Moves any path to the Trash as Files' Move to Trash does (`trashEntry`), including a removed chat worktree
 * (`src/worktree.ts`, `removeCheckout`), so that its folder, including gitignored files and any nested repositories,
 * stays recoverable from the Trash as deleted files are on macOS.
 */
export function moveToTrash(target: string): Promise<{ trashed: boolean; reason?: string }> {
  return platformMoveToTrash(target, { trackChild: keepGit });
}

// A read of Git, kept to the folder as `src/git.ts` keeps Review's: no hooks, fsmonitor, system or global config.
async function readGit(cwd: string, args: string[], { timeout = 5000, maxBuffer = 1024 * 1024 } = {}) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_PAGER: 'cat' };
  const command = ['--no-pager', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args];
  try {
    const call = execFileAsync(gitExecutable(), command, { cwd, env, timeout, maxBuffer, encoding: 'utf8' });
    // Ended with the engine, as every Git process it starts is (`endGit`).
    keepGit(call.child);
    const { stdout } = await call;
    return { code: 0 as ExecFileException['code'], stdout, stderr: '', overflow: false };
  } catch (error) {
    const failed = error as ExecFileException & { stdout?: string; stderr?: string };
    return { code: failed.code, stdout: failed.stdout ?? '', stderr: failed.stderr || failed.message, overflow: failed.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' };
  }
}

// What Find in files searches, as `git grep` pathspecs: the File types masks as the Codex app gives each to
// ripgrep's `--glob` (ChatGPT.app's workspace search: the field "File types: *.ts", its masks apart by commas, a `!` one
// leaving its files out), so a mask with no `/` matches a file's name at any depth and one with a `/` is read from the
// folder searched; and `dir`, the folder chosen below it (the app's "In {folder}"), which every mask is read inside.
// A mask that would reach outside the folder is refused.
const globText = (text: string): string => text.replace(/[*?[\]\\]/g, '\\$&');
function searched(include: string[], dir: string): string[] {
  const under = dir ? `${globText(dir)}/` : '';
  const masks = fileMasks(include);
  const glob = (mask: string): string => {
    const body = mask.replace(/^(?:\.\/)+/, '');
    if (!body || body.length > 256 || /[\x00-\x1f\x7f]/.test(body) || /^[/~]/.test(body) || body.split('/').includes('..')) fail('Invalid pattern in File types.');
    return `${under}${body.includes('/') ? body : `**/${body}`}`;
  };
  const kept = masks.filter(mask => !mask.startsWith('!')).map(mask => `:(glob)${glob(mask)}`);
  const left = masks.filter(mask => mask.startsWith('!')).map(mask => `:(exclude,glob)${glob(mask.slice(1))}`);
  return [...(kept.length ? kept : [dir ? `:(glob)${under}**` : '.']), ...left];
}

// A regular expression is read as an editor's find reads it (VS Code's, by ripgrep: `\d`, `\w`, `\s`, `\b`,
// look-arounds), so `git grep -P`, Perl-compatible, where this Git has PCRE: whether it has is learnt at the first such
// search, from Git's own refusal ("not compiled with USE_LIBPCRE", `grep.c`), and kept for the engine's run.
let perl: boolean | null = null;
// Where it has none, `git grep -E` (POSIX ERE) with the Perl classes in ERE's words, `\d`, `\w`, `\s` and their
// negations as bracket expressions and `\t` as a tab; what ERE would misread is refused in words, never searched as
// something else (ERE takes `\d` for "d", and answers "No results").
const PERL_CLASS: Record<string, string> = { d: '0-9', w: '[:alnum:]_', s: '[:space:]' };
function posixPattern(source: string): string {
  const unsaid = (what: string): never => fail(`This Git has no Perl-compatible regular expressions, so ${what} is not understood here.`);
  let out = '';
  let inside = false; // within a bracket expression
  for (let at = 0; at < source.length; at++) {
    const char = source[at];
    // A POSIX class within one, `[:alpha:]`, as both readings take it.
    if (inside && char === '[' && /^[:.=]/.test(source[at + 1] ?? '')) {
      const end = source.indexOf(`${source[at + 1]}]`, at + 2);
      if (end !== -1) { out += source.slice(at, end + 2); at = end + 1; continue; }
    }
    if (char !== '\\') {
      if (char === '[' && !inside) inside = true;
      else if (char === ']' && inside) inside = false;
      else if (char === '(' && !inside && source[at + 1] === '?') unsaid('a “(?” group');
      out += char;
      continue;
    }
    const next = source[++at] ?? '';
    const lower = next.toLowerCase();
    if (PERL_CLASS[lower] !== undefined && (!inside || next === lower)) out += inside ? PERL_CLASS[lower] : `[${next === lower ? '' : '^'}${PERL_CLASS[lower]}]`;
    else if (next === 't') out += '\t';
    // Within brackets a backslash is itself in ERE; `]`, `-` and `^` there would change what the brackets hold.
    else if (inside && next === '\\') out += '\\';
    else if (!next || /[A-Za-z0-9]/.test(next) || (inside && /[\]\-^[]/.test(next))) unsaid(`“\\${next}”${inside ? ' within [ ]' : ''}`);
    else out += !inside && /[.[\\()*+?{|^$]/.test(next) ? `\\${next}` : next;
  }
  return out;
}

/**
 * Searches text across the folder's files, returning each match with its line and column: `git grep`, in a repository over
 * tracked and untracked files that Git does not ignore, elsewhere with `--no-index`, leaving out what VS Code's search
 * leaves out (`EXCLUDED`) and any CLI session store under the folder. A query is plain text unless `regex` (`perl`), and
 * matches case-insensitively unless `caseSensitive`. When `include` or `dir` are given, restricts the search to matching
 * files under that directory; each returned path remains relative to the folder.
 */
export async function findInFiles(folder: ExplorerFolder, q: string, { regex = false, caseSensitive = false, include = [], dir = '', confine = false }: FindOptions & ConfineOptions = {}): Promise<{ matches: Match[]; truncated: boolean }> {
  if (typeof q !== 'string' || !q) fail('Type what to find.');
  const cwd = resolveInside(folder, '', { confine });
  if (dir && !fs.statSync(resolveInside(folder, dir, { confine })).isDirectory()) fail('Choose a directory.');
  // A CLI's session store under the folder (a project at the home folder, say) is left out, as it is from every list.
  let root = cwd;
  try { root = fs.realpathSync(cwd); } catch { /* As named. */ }
  const stores = sessionStores().flatMap(store => {
    const inside = path.relative(folded(root), store);
    return inside && !inside.startsWith('..') && !path.isAbsolute(inside) ? [`:(exclude,icase,literal)${inside}`] : [];
  });
  const paths = searched(include, dir);
  const inside = await readGit(cwd, ['rev-parse', '--is-inside-work-tree']);
  const repository = inside.code === 0 && inside.stdout.trim() === 'true';
  const grep = (kind: string, pattern: string) => readGit(cwd, [
    '-c', 'grep.fullName=false', 'grep', '-n', '--column', '-I', '-z', '--no-color',
    ...(repository ? ['--untracked', '--exclude-standard'] : ['--no-index']), ...(caseSensitive ? [] : ['-i']),
    kind, '-e', pattern, '--', ...paths, ...EXCLUDED, ...stores,
  ], { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
  let found = !regex ? await grep('-F', q) : perl === false ? await grep('-E', posixPattern(q)) : await grep('-P', q);
  if (regex && perl === null) {
    if (found.code === 128 && /USE_LIBPCRE/.test(found.stderr)) {
      perl = false;
      found = await grep('-E', posixPattern(q));
    } else if (found.code === 0 || found.code === 1 || found.overflow) perl = true;
  }
  // `git grep` exits 1 when nothing matched; anything else but an overflow is a refusal, in Git's words.
  if (found.code !== 0 && found.code !== 1 && !found.overflow) fail(found.stderr.trim() || 'Git could not search this folder.');
  const lines = found.stdout.split('\n');
  // An overflow cuts the last line short.
  if (found.overflow) lines.pop();
  const matches: Match[] = [];
  const confinedCache = confine ? new Map<string, boolean>() : null;
  const allowedMatch = (file: string): boolean => {
    if (!confinedCache) return true;
    const cached = confinedCache.get(file);
    if (cached !== undefined) return cached;
    let ok = false;
    try { resolveInside(folder, file, { confine: true }); ok = true; } catch { ok = false; }
    confinedCache.set(file, ok);
    return ok;
  };
  for (const line of lines) {
    // With -z each line is the path, the line number, the column and the text, apart by NUL.
    const [named, number, column, ...rest] = line.split('\0');
    const file = named.replace(/^\.\//, '');
    if (!rest.length || !shownIn(file, UNSEARCHED) || !allowedMatch(file)) continue;
    if (matches.length === MATCH_LIMIT) return { matches, truncated: true };
    matches.push({ path: file, line: Number(number), column: Number(column), text: rest.join('\0').replace(/\r$/, '').slice(0, LINE_LIMIT) });
  }
  return { matches, truncated: found.overflow };
}
