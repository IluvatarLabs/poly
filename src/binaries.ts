// Finding the agents' programs and Git (resolve-binary.mjs). Only installations outside the project are searched: an
// empty or relative PATH entry never lets a checked-out repository supply its own executable.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Agent } from './contract.ts';
import { isExecutableFile } from './platform/index.ts';

type Env = NodeJS.ProcessEnv;
export const NATIVE_NAMES: Record<string, string> = { claude: 'Claude', codex: 'Codex' };

const expandHome = (value: string): string =>
  value === '~' ? os.homedir() : value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value;

/**
 * Binaries that locate a sibling helper executable relative to argv[0] rather than resolving their own symlink:
 * follow symlink hops (up to 8, via `readlinkSync` without `realpathSync`) ONLY when the invoked path's directory
 * lacks the companion and a resolved hop's directory has an executable (`X_OK`) companion.
 */
const COMPANION_BINARIES: Record<string, string> = {
  codex: 'codex-code-mode-host',
  agy_acp_server: 'localharness_external',
};
const MAX_SYMLINK_HOPS = 8;

export function resolveCompanionSymlink(file: string): string {
  if (!path.isAbsolute(file)) return file;
  const name = path.basename(file);
  const companion = Object.hasOwn(COMPANION_BINARIES, name) ? COMPANION_BINARIES[name] : null;
  if (!companion) return file;
  if (isExecutableFile(path.join(path.dirname(file), companion))) return file;
  let cur = file;
  for (let hop = 0; hop < MAX_SYMLINK_HOPS; hop += 1) {
    let link: string;
    try {
      link = fs.readlinkSync(cur);
    } catch {
      break;
    }
    cur = path.resolve(path.dirname(cur), link);
    if (isExecutableFile(cur) && isExecutableFile(path.join(path.dirname(cur), companion))) return cur;
  }
  return file;
}

function runnable(file: string): string | null {
  if (!path.isAbsolute(file) || !isExecutableFile(file)) return null;
  return resolveCompanionSymlink(file);
}

/**
 * Version-manager shim directories whose wrappers exit non-zero (e.g. asdf exit 126 "No version is set") when
 * shadowing another working install later in `PATH` or standard install folders.
 */
const SHIM_DIR = /(?:^|\/)(?:\.asdf|\.local\/share\/mise|mise|\.nodenv|\.rbenv|\.pyenv|\.rtx)\/shims$/i;
const SHIM_BROKEN_STDERR = /no (?:preset )?version|not installed|command not found|exists in these .* versions|\b(?:asdf|mise|rtx|nodenv|rbenv|pyenv):|\bmise ERROR\b/i;
const SHIM_ENV_KEY = /^(?:ASDF|MISE|NODENV|RBENV|PYENV|RTX)_/;
const SHIM_PROBE_MS = 1_500;
const SHIM_CACHE_TTL_MS = 30_000;
const BINARY_CACHE_TTL_MS = 30_000;
const shimHealthCache = new Map<string, { ok: boolean; at: number }>();
const resolutionCache = new Map<string, { value: string; at: number }>();

/** Clears cached binary resolutions and shim probe outcomes (called on explicit CLI refreshes). */
export function clearBinaryCache(): void {
  resolutionCache.clear();
  shimHealthCache.clear();
}

function cachedLookup(key: string, compute: () => string | null): string | null {
  const now = performance.now();
  const hit = resolutionCache.get(key);
  if (hit && now - hit.at < BINARY_CACHE_TTL_MS) {
    if (isExecutableFile(hit.value)) return hit.value;
    resolutionCache.delete(key);
  }
  const value = compute();
  if (value === null) {
    resolutionCache.delete(key);
    return null;
  }
  if (resolutionCache.size >= 512) resolutionCache.clear();
  resolutionCache.set(key, { value, at: now });
  return value;
}

function isShimPath(file: string): boolean {
  return SHIM_DIR.test(path.dirname(file));
}

function shimEnvKey(): string {
  const vmVars = Object.keys(process.env).filter(k => SHIM_ENV_KEY.test(k)).sort().map(k => `${k}=${process.env[k] ?? ''}`).join('\0');
  let cwd = '';
  try { cwd = process.cwd(); } catch { cwd = ''; }
  return `${cwd}\0${process.env.HOME ?? ''}\0${process.env.PATH || ''}\0${vmVars}`;
}

function shimHealthy(file: string): boolean {
  let stamp = '';
  try {
    const stat = fs.statSync(file);
    stamp = `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return false;
  }
  const key = `${file}\0${stamp}\0${shimEnvKey()}`;
  const now = performance.now();
  const cached = shimHealthCache.get(key);
  if (cached && now - cached.at < SHIM_CACHE_TTL_MS) return cached.ok;
  const res = spawnSync(file, ['--version'], {
    stdio: ['ignore', 'ignore', 'pipe'],
    encoding: 'utf8',
    timeout: SHIM_PROBE_MS,
  });
  const errCode = (res.error as NodeJS.ErrnoException | undefined)?.code;
  // A slow cold start is uncertain, not proven broken: keep the shim and avoid caching a false negative.
  if (errCode === 'ETIMEDOUT') return true;
  const broken = errCode === 'ENOENT' || errCode === 'EACCES'
    || res.status === 126 || res.status === 127
    || (res.status !== 0 && SHIM_BROKEN_STDERR.test(res.stderr || ''));
  const ok = !broken;
  if (shimHealthCache.size >= 256) shimHealthCache.clear();
  shimHealthCache.set(key, { ok, at: now });
  return ok;
}

function firstRunnable(candidates: string[]): string | null {
  let first: string | null = null;
  let firstIndex = -1;
  for (let i = 0; i < candidates.length; i += 1) {
    const found = runnable(candidates[i]);
    if (found) {
      first = found;
      firstIndex = i;
      break;
    }
  }
  if (!first) return null;
  // Fast path: non-shim executables never spawn a probe.
  if (!isShimPath(first)) return first;
  // Only probe a shim when another distinct executable candidate exists later in the search order.
  const seen = new Set<string>([first]);
  const alternatives: string[] = [];
  for (let i = firstIndex + 1; i < candidates.length; i += 1) {
    const found = runnable(candidates[i]);
    if (found && !seen.has(found)) {
      seen.add(found);
      alternatives.push(found);
    }
  }
  if (!alternatives.length || shimHealthy(first)) return first;
  for (const alt of alternatives) {
    if (!isShimPath(alt) || shimHealthy(alt)) return alt;
  }
  return first;
}

function searchPath(): string[] {
  return (process.env.PATH || '').split(path.delimiter).filter(entry => path.isAbsolute(entry));
}

const versionOrder = (a: number[], b: number[]): number => {
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const step = (b[index] || 0) - (a[index] || 0);
    if (step) return step;
  }
  return 0;
};

function nvmBinDirs(): string[] {
  const root = path.join(process.env.NVM_DIR ? expandHome(process.env.NVM_DIR) : path.join(os.homedir(), '.nvm'), 'versions/node');
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return []; }
  return entries
    .filter(entry => (entry.isDirectory() || entry.isSymbolicLink()) && /^v\d+(?:\.\d+)*$/.test(entry.name))
    .map(entry => ({ version: entry.name.slice(1).split('.').map(Number), dir: path.join(root, entry.name, 'bin') }))
    .sort((a, b) => versionOrder(a.version, b.version))
    .map(entry => entry.dir);
}

/** Keeps the chosen executable's folder on PATH, so a `#!/usr/bin/env node` CLI finds its Node. */
export function withBinaryPath(bin: string, env: Env = process.env): Env {
  if (typeof bin !== 'string' || !path.isAbsolute(bin)) return env;
  const folder = path.dirname(bin);
  const entries = (env.PATH || '').split(path.delimiter).filter(Boolean);
  return entries.includes(folder) ? env : { ...env, PATH: [folder, ...entries].join(path.delimiter) };
}

// The Codex CLI the ChatGPT extension for VS Code ships, newest first.
function extensionExecutables(): string[] {
  const target = ({
    'darwin-arm64': 'macos-aarch64', 'darwin-x64': 'macos-x86_64',
    'linux-arm64': 'linux-aarch64', 'linux-x64': 'linux-x86_64',
  } as Record<string, string>)[`${process.platform}-${process.arch}`];
  if (!target) return [];
  const found: { version: number[]; name: string; file: string }[] = [];
  for (const root of ['.vscode', '.vscode-insiders'].map(app => path.join(os.homedir(), app, 'extensions'))) {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const match = /^openai\.chatgpt-(\d+(?:\.\d+)*)(.*)$/.exec(entry.name);
      if (!match) continue;
      const host = /-(darwin|linux)-(arm64|x64)(?:$|-)/.exec(match[2]);
      if (host && (host[1] !== process.platform || host[2] !== process.arch)) continue;
      found.push({
        version: match[1].split('.').map(Number),
        name: entry.name,
        file: path.join(root, entry.name, 'bin', target, 'codex'),
      });
    }
  }
  found.sort((a, b) => versionOrder(a.version, b.version) || b.name.localeCompare(a.name));
  return found.map(entry => entry.file);
}

const applicationRoots = (): string[] => ['/Applications', path.join(os.homedir(), 'Applications')];

// The folders a program is looked for in after `PATH`: where installers and version managers put them, then the system's.
// `dsh` is also the DeepSeek Harness desktop app's own command, which runs while the app is closed and is on `PATH` only
// once the app's Manage dsh Command… links it (`apps/desktop/README.md`, "Bundled command runtime", "Terminal command");
// looked for in both Applications folders, first, as Orca does (`dsh-acp-launch-spec.ts` `dshInstallDirectories`).
function installFolders(command: string): string[] {
  const home = os.homedir();
  const env = process.env;
  return [
    ...(command === 'codex' && env.CODEX_INSTALL_DIR ? [expandHome(env.CODEX_INSTALL_DIR)] : []),
    ...(command === 'dsh' && process.platform === 'darwin'
      ? applicationRoots().map(root => path.join(root, 'DeepSeek Harness.app/Contents/Resources/runtime/cli/bin'))
      : []),
    path.join(home, '.local/bin'),
    path.join(home, 'bin'),
    path.join(home, '.npm-global/bin'),
    env.VOLTA_HOME ? path.join(expandHome(env.VOLTA_HOME), 'bin') : path.join(home, '.volta/bin'),
    env.PNPM_HOME ? expandHome(env.PNPM_HOME) : path.join(home, process.platform === 'darwin' ? 'Library/pnpm' : '.local/share/pnpm'),
    env.BUN_INSTALL ? path.join(expandHome(env.BUN_INSTALL), 'bin') : path.join(home, '.bun/bin'),
    path.join(home, '.local/share/mise/shims'),
    path.join(home, '.asdf/shims'),
    path.join(home, '.local/share/fnm/aliases/default/bin'),
    path.join(home, 'Library/Application Support/fnm/aliases/default/bin'),
    ...nvmBinDirs(),
    '/opt/homebrew/bin', '/usr/local/bin',
  ];
}

function commandCandidates(command: string): string[] {
  const expanded = expandHome(command.trim());
  if (!expanded) return [];
  if (path.isAbsolute(expanded)) return [expanded];
  if (/[/\\]/.test(expanded)) return [];
  return [...searchPath(), ...installFolders(expanded)].map(folder => path.join(folder, expanded));
}

/**
 * A program by its command, as today's agents are found: on the login shell's `PATH`, else in the usual program folders;
 * null if none. A command given as an absolute path is taken as written, if it runs; a relative path is never searched
 * for. Every agent's command is resolved this way, including ACP agents.
 */
export function findCommand(command: string): string | null {
  const key = `cmd\0${command}\0${shimEnvKey()}\0${command.trim() === 'codex' ? (process.env.CODEX_INSTALL_DIR ?? '') : ''}`;
  return cachedLookup(key, () => firstRunnable(commandCandidates(command)));
}

/** The program a bare command names on the `PATH` alone, as a login shell finds it, never the install folders; else null. */
export function onPath(command: string): string | null {
  if (!command || /[/\\]/.test(command)) return null;
  for (const folder of searchPath()) {
    const found = runnable(path.join(folder, command));
    if (found) return found;
  }
  return null;
}

/** The programs configured by the user, by agent id; empty until set by the engine. */
let programs: Record<Agent, string> = {};

/**
 * Programs configured by the user in Settings › Agents (`Settings.programs`, by agent id), passed by the engine on startup
 * opens and at each change. From then on `resolveBinary` takes an agent's as its `override`, before `POLY_<AGENT>_BIN`,
 * and `agentInfos` an offered ACP agent's in place of its search, wherever Poly starts one: chats, model lists, plan
 * usage, imports. `AgentInfo.found` stays what the search alone finds.
 */
export function setPrograms(next: Record<Agent, string>): void {
  programs = Object.fromEntries(Object.entries(next ?? {}).filter(([, program]) => typeof program === 'string' && program.trim()));
  resolutionCache.clear();
}

/** The program configured by the user for an agent, with `~` expanded; null if none is set. */
export function namedProgram(agent: Agent): string | null {
  return Object.hasOwn(programs, agent) ? expandHome(programs[agent].trim()) : null;
}

/** The agent's executable: `override`, else the user-configured program, else `POLY_<AGENT>_BIN`, else the first installation found; null if none. */
export function resolveBinary(provider: Agent, override?: string): string | null {
  const custom = override ?? namedProgram(provider) ?? '';
  const envBin = process.env[`POLY_${provider.toUpperCase()}_BIN`] ?? '';
  const key = `bin\0${provider}\0${shimEnvKey()}\0${custom}\0${envBin}`;
  return cachedLookup(key, () => {
    const chosen = override || namedProgram(provider) || envBin;
    if (!chosen) return searchBinary(provider);
    const expanded = expandHome(chosen);
    if (path.isAbsolute(expanded) || /[/\\]/.test(expanded)) return resolveCompanionSymlink(expanded);
    // A command chosen by name is never silently replaced by another tool.
    return firstRunnable(searchPath().map(folder => path.join(folder, expanded))) || expanded;
  });
}

/**
 * The agent's executable as discovered by search alone, ignoring user-configured overrides and `POLY_<AGENT>_BIN`: the login
 * shell's `PATH`, standard program directories, and for Codex the apps and editor extensions that ship it
 * (`AgentInfo.found`, "Use the one found"); null if none.
 */
export function searchBinary(provider: Agent): string | null {
  const key = `search\0${provider}\0${shimEnvKey()}\0${provider === 'codex' ? (process.env.CODEX_INSTALL_DIR ?? '') : ''}`;
  return cachedLookup(key, () => {
    const candidates = commandCandidates(provider);
    if (provider === 'codex') {
      if (process.platform === 'darwin') {
        candidates.push(...applicationRoots().flatMap(root => ['ChatGPT.app', 'Codex.app'].flatMap(app => [
          path.join(root, app, 'Contents/Resources/codex-cli/bin/codex'),
          path.join(root, app, 'Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'),
          path.join(root, app, 'Contents/Resources/codex'),
        ])));
      }
      candidates.push(...extensionExecutables());
    }
    return firstRunnable(candidates);
  });
}

// Git by its full path. A Git once found is remembered; a missing one is looked for again.
let git: string | null = null;
export function gitExecutable(): string {
  git ??= firstRunnable(['/usr/bin', ...searchPath(), '/usr/local/bin', '/opt/homebrew/bin'].map(folder => path.join(folder, 'git')));
  return git ?? '/usr/bin/git';
}
