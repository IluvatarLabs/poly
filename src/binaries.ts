// Finding the agents' programs and Git (resolve-binary.mjs). Only installations outside the project are searched: an
// empty or relative PATH entry never lets a checked-out repository supply its own executable.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Agent } from './contract.ts';

type Env = NodeJS.ProcessEnv;
export const NATIVE_NAMES: Record<string, string> = { claude: 'Claude', codex: 'Codex' };

function executableFile(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const expandHome = (value: string, home: string): string =>
  value === '~' ? home : value.startsWith('~/') ? path.join(home, value.slice(2)) : value;

// On Windows, npm installs a CLI as a .cmd script that names the program it starts. A native executable is used
// directly; Codex's Node launcher is followed to the native build it would start.
const CODEX_WINDOWS_TRIPLES: Record<string, string> = { x64: 'x86_64-pc-windows-msvc', arm64: 'aarch64-pc-windows-msvc' };
function windowsScriptTarget(script: string, arch: string): string | null {
  let text: string;
  try {
    if (fs.statSync(script).size > 64 * 1024) return null;
    text = fs.readFileSync(script, 'utf8');
  } catch {
    return null;
  }
  const named = [...text.matchAll(/"%(?:~dp0|dp0%)\\([^"%]+)"/g)].map(match => match[1]);
  const target = named.at(-1);
  if (!target) return null;
  const program = path.join(path.dirname(script), ...target.split('\\'));
  if (/\.exe$/i.test(program)) return executableFile(program) ? program : null;
  const triple = CODEX_WINDOWS_TRIPLES[arch];
  if (!triple || !/[\\/]@openai[\\/]codex[\\/]bin[\\/]codex\.js$/i.test(program)) return null;
  let codexDir = path.dirname(path.dirname(program));
  try { codexDir = fs.realpathSync(codexDir); } catch { /* Checked as written. */ }
  const packages = [
    path.join(codexDir, 'node_modules', '@openai', `codex-win32-${arch}`),
    path.join(path.dirname(codexDir), `codex-win32-${arch}`),
    codexDir,
  ];
  for (const root of packages) {
    for (const folder of ['bin', 'codex']) {
      const candidate = path.join(root, 'vendor', triple, folder, 'codex.exe');
      if (executableFile(candidate)) return candidate;
    }
  }
  return null;
}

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

export function resolveCompanionSymlink(file: string, platform: string = process.platform): string {
  if (platform === 'win32' || !path.isAbsolute(file)) return file;
  const name = path.basename(file);
  const companion = Object.hasOwn(COMPANION_BINARIES, name) ? COMPANION_BINARIES[name] : null;
  if (!companion) return file;
  if (executableFile(path.join(path.dirname(file), companion))) return file;
  let cur = file;
  for (let hop = 0; hop < MAX_SYMLINK_HOPS; hop += 1) {
    let link: string;
    try {
      link = fs.readlinkSync(cur);
    } catch {
      break;
    }
    cur = path.resolve(path.dirname(cur), link);
    if (executableFile(cur) && executableFile(path.join(path.dirname(cur), companion))) return cur;
  }
  return file;
}

function runnable(file: string, platform: string, arch: string): string | null {
  if (!path.isAbsolute(file) || !executableFile(file)) return null;
  if (platform === 'win32' && /\.cmd$/i.test(file)) return windowsScriptTarget(file, arch);
  return resolveCompanionSymlink(file, platform);
}

/**
 * Version-manager shim directories whose wrappers exit non-zero (e.g. asdf exit 126 "No version is set") when
 * shadowing another working install later in `PATH` or standard install folders.
 */
const SHIM_DIR = /(?:^|[/\\])(?:\.asdf|\.local[/\\]share[/\\]mise|mise|\.nodenv|\.rbenv|\.pyenv|\.rtx)[/\\]shims$/i;
const SHIM_BROKEN_STDERR = /no (?:preset )?version|not installed|command not found|exists in these .* versions|\b(?:asdf|mise|rtx|nodenv|rbenv|pyenv):|\bmise ERROR\b/i;
const SHIM_ENV_KEY = /^(?:ASDF|MISE|NODENV|RBENV|PYENV|RTX)_/;
const SHIM_PROBE_MS = 1_500;
const SHIM_CACHE_TTL_MS = 30_000;
const shimHealthCache = new Map<string, { ok: boolean; at: number }>();

function isShimPath(file: string): boolean {
  return SHIM_DIR.test(path.dirname(file));
}

function shimEnvKey(env: Env): string {
  const vmVars = Object.keys(env).filter(k => SHIM_ENV_KEY.test(k)).sort().map(k => `${k}=${env[k] ?? ''}`).join('\0');
  let cwd = '';
  try { cwd = process.cwd(); } catch { cwd = ''; }
  return `${cwd}\0${env.HOME ?? ''}\0${env.PATH || env.Path || ''}\0${vmVars}`;
}

function shimHealthy(file: string, env: Env): boolean {
  let stamp = '';
  try {
    const stat = fs.statSync(file);
    stamp = `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return false;
  }
  const key = `${file}\0${stamp}\0${shimEnvKey(env)}`;
  const now = performance.now();
  const cached = shimHealthCache.get(key);
  if (cached && now - cached.at < SHIM_CACHE_TTL_MS) return cached.ok;
  const res = spawnSync(file, ['--version'], {
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
    encoding: 'utf8',
    timeout: SHIM_PROBE_MS,
    windowsHide: true,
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

function firstRunnable(
  candidates: string[],
  platform: string = process.platform,
  arch: string = process.arch,
  env: Env = process.env,
): string | null {
  let first: string | null = null;
  let firstIndex = -1;
  for (let i = 0; i < candidates.length; i += 1) {
    const found = runnable(candidates[i], platform, arch);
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
    const found = runnable(candidates[i], platform, arch);
    if (found && !seen.has(found)) {
      seen.add(found);
      alternatives.push(found);
    }
  }
  if (!alternatives.length || shimHealthy(first, env)) return first;
  for (const alt of alternatives) {
    if (!isShimPath(alt) || shimHealthy(alt, env)) return alt;
  }
  return first;
}

const commandNames = (name: string, platform: string): string[] =>
  platform === 'win32' && !path.extname(name) ? [`${name}.exe`, `${name}.cmd`] : [name];

function searchPath(env: Env, platform: string): string[] {
  const value = env.PATH || env.Path || '';
  return value.split(platform === 'win32' ? ';' : path.delimiter)
    .map(entry => (platform === 'win32' ? entry.replace(/^"(.*)"$/, '$1') : entry))
    .filter(entry => path.isAbsolute(entry));
}

const versionOrder = (a: number[], b: number[]): number => {
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const step = (b[index] || 0) - (a[index] || 0);
    if (step) return step;
  }
  return 0;
};

function nvmBinDirs(home: string, env: Env): string[] {
  const root = path.join(env.NVM_DIR ? expandHome(env.NVM_DIR, home) : path.join(home, '.nvm'), 'versions/node');
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return []; }
  return entries
    .filter(entry => (entry.isDirectory() || entry.isSymbolicLink()) && /^v\d+(?:\.\d+)*$/.test(entry.name))
    .map(entry => ({ version: entry.name.slice(1).split('.').map(Number), dir: path.join(root, entry.name, 'bin') }))
    .sort((a, b) => versionOrder(a.version, b.version))
    .map(entry => entry.dir);
}

/** Keeps the chosen executable's folder on PATH, so a `#!/usr/bin/env node` CLI finds its Node. */
export function withBinaryPath(bin: string, env: Env = process.env, platform: string = process.platform): Env {
  if (typeof bin !== 'string' || !path.isAbsolute(bin)) return env;
  const key = platform === 'win32' && !('PATH' in env) && 'Path' in env ? 'Path' : 'PATH';
  const delimiter = platform === 'win32' ? ';' : path.delimiter;
  const folder = path.dirname(bin);
  const entries = (env[key] || '').split(delimiter).filter(Boolean);
  return entries.includes(folder) ? env : { ...env, [key]: [folder, ...entries].join(delimiter) };
}

// The Codex CLI the ChatGPT extension for VS Code ships, newest first.
function extensionExecutables(roots: string[], platform: string, arch: string): string[] {
  const target = ({
    'darwin-arm64': 'macos-aarch64', 'darwin-x64': 'macos-x86_64', 'linux-arm64': 'linux-aarch64',
    'linux-x64': 'linux-x86_64', 'win32-arm64': 'windows-aarch64', 'win32-x64': 'windows-x86_64',
  } as Record<string, string>)[`${platform}-${arch}`];
  if (!target) return [];
  const found: { version: number[]; name: string; file: string }[] = [];
  for (const root of roots) {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const match = /^openai\.chatgpt-(\d+(?:\.\d+)*)(.*)$/.exec(entry.name);
      if (!match) continue;
      const host = /-(darwin|linux|win32)-(arm64|x64)(?:$|-)/.exec(match[2]);
      if (host && (host[1] !== platform || host[2] !== arch)) continue;
      found.push({
        version: match[1].split('.').map(Number),
        name: entry.name,
        file: path.join(root, entry.name, 'bin', target, platform === 'win32' ? 'codex.exe' : 'codex'),
      });
    }
  }
  found.sort((a, b) => versionOrder(a.version, b.version) || b.name.localeCompare(a.name));
  return found.map(entry => entry.file);
}

export interface ResolveOptions {
  override?: string;
  env?: Env;
  home?: string;
  platform?: string;
  arch?: string;
  applicationRoots?: string[];
  extensionRoots?: string[];
  systemBinDirs?: string[];
}

// The folders a program is looked for in after `PATH`: where installers and version managers put them, then the system's.
// `dsh` is also the DeepSeek Harness desktop app's own command, which runs while the app is closed and is on `PATH` only
// once the app's Manage dsh Command… links it (`apps/desktop/README.md`, "Bundled command runtime", "Terminal command");
// looked for in both Applications folders, first, as Orca does (`dsh-acp-launch-spec.ts` `dshInstallDirectories`).
function installFolders(command: string, env: Env, home: string, platform: string, systemBinDirs: string[], applicationRoots: string[]): string[] {
  const folders = [
    ...(command === 'codex' && env.CODEX_INSTALL_DIR ? [expandHome(env.CODEX_INSTALL_DIR, home)] : []),
    ...(command === 'dsh' && platform === 'darwin'
      ? applicationRoots.map(root => path.join(root, 'DeepSeek Harness.app/Contents/Resources/runtime/cli/bin'))
      : []),
    path.join(home, '.local/bin'),
    path.join(home, 'bin'),
    path.join(home, '.npm-global/bin'),
    env.VOLTA_HOME ? path.join(expandHome(env.VOLTA_HOME, home), 'bin') : path.join(home, '.volta/bin'),
    env.PNPM_HOME ? expandHome(env.PNPM_HOME, home) : path.join(home, platform === 'darwin' ? 'Library/pnpm' : '.local/share/pnpm'),
    env.BUN_INSTALL ? path.join(expandHome(env.BUN_INSTALL, home), 'bin') : path.join(home, '.bun/bin'),
    path.join(home, '.local/share/mise/shims'),
    path.join(home, '.asdf/shims'),
    path.join(home, '.local/share/fnm/aliases/default/bin'),
    path.join(home, 'Library/Application Support/fnm/aliases/default/bin'),
    ...nvmBinDirs(home, env),
    ...systemBinDirs,
  ];
  if (platform === 'win32') {
    const windowsFolders: string[] = [];
    if (env.LOCALAPPDATA) {
      windowsFolders.push(
        path.join(env.LOCALAPPDATA, 'Programs/OpenAI/Codex/bin'),
        path.join(env.LOCALAPPDATA, 'Volta/bin'),
        path.join(env.LOCALAPPDATA, 'pnpm'),
      );
    }
    if (env.APPDATA) windowsFolders.push(path.join(env.APPDATA, 'npm'));
    folders.unshift(...windowsFolders);
  }
  return folders;
}

function commandCandidates(command: string, options: ResolveOptions = {}): string[] {
  const { env = process.env, home = os.homedir(), platform = process.platform } = options;
  const systemBinDirs = options.systemBinDirs ?? ['/opt/homebrew/bin', '/usr/local/bin'];
  const applicationRoots = options.applicationRoots ?? ['/Applications', path.join(home, 'Applications')];
  const expanded = expandHome(command.trim(), home);
  if (!expanded) return [];
  if (path.isAbsolute(expanded)) return [expanded];
  if (/[/\\]/.test(expanded)) return [];
  const names = commandNames(expanded, platform);
  const folders = [...searchPath(env, platform), ...installFolders(expanded, env, home, platform, systemBinDirs, applicationRoots)];
  return folders.flatMap(folder => names.map(name => path.join(folder, name)));
}

/**
 * A program by its command, as today's agents are found: on the login shell's `PATH`, else in the usual program folders;
 * null if none. A command given as an absolute path is taken as written, if it runs; a relative path is never searched
 * for. Every agent's command is resolved this way, including ACP agents.
 */
export function findCommand(command: string, options: ResolveOptions = {}): string | null {
  const { env = process.env, platform = process.platform, arch = process.arch } = options;
  return firstRunnable(commandCandidates(command, options), platform, arch, env);
}

/** The program a bare command names on the `PATH` alone, as a login shell finds it, never the install folders; else null. */
export function onPath(command: string, options: ResolveOptions = {}): string | null {
  const { env = process.env, platform = process.platform, arch = process.arch } = options;
  if (!command || /[/\\]/.test(command)) return null;
  const names = commandNames(command, platform);
  for (const folder of searchPath(env, platform)) {
    for (const name of names) {
      const found = runnable(path.join(folder, name), platform, arch);
      if (found) return found;
    }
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
}

/** The program configured by the user for an agent, with `~` expanded; null if none is set. */
export function namedProgram(agent: Agent, home: string = os.homedir()): string | null {
  return Object.hasOwn(programs, agent) ? expandHome(programs[agent].trim(), home) : null;
}

/** The agent's executable: `override`, else the user-configured program, else `POLY_<AGENT>_BIN`, else the first installation found; null if none. */
export function resolveBinary(provider: Agent, options: ResolveOptions = {}): string | null {
  const { override, env = process.env, home = os.homedir(), platform = process.platform, arch = process.arch } = options;
  const onPath = (name: string) => searchPath(env, platform).flatMap(folder => commandNames(name, platform).map(entry => path.join(folder, entry)));

  const chosen = override || namedProgram(provider, home) || env[`POLY_${provider.toUpperCase()}_BIN`];
  if (chosen) {
    const expanded = expandHome(chosen, home);
    if (path.isAbsolute(expanded) || /[/\\]/.test(expanded)) return resolveCompanionSymlink(expanded, platform);
    // A command chosen by name is never silently replaced by another tool.
    return firstRunnable(onPath(expanded), platform, arch, env) || expanded;
  }
  return searchBinary(provider, options);
}

/**
 * The agent's executable as discovered by search alone, ignoring user-configured overrides and `POLY_<AGENT>_BIN`: the login
 * shell's `PATH`, standard program directories, and for Codex the apps and editor extensions that ship it
 * (`AgentInfo.found`, "Use the one found"); null if none.
 */
export function searchBinary(provider: Agent, options: ResolveOptions = {}): string | null {
  const { env = process.env, home = os.homedir(), platform = process.platform, arch = process.arch } = options;
  const applicationRoots = options.applicationRoots ?? ['/Applications', path.join(home, 'Applications')];
  const extensionRoots = options.extensionRoots ?? [path.join(home, '.vscode/extensions'), path.join(home, '.vscode-insiders/extensions')];
  const candidates = commandCandidates(provider, options);
  if (provider === 'codex') {
    if (platform === 'darwin') {
      candidates.push(...applicationRoots.flatMap(root => ['ChatGPT.app', 'Codex.app'].flatMap(app => [
        path.join(root, app, 'Contents/Resources/codex-cli/bin/codex'),
        path.join(root, app, 'Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex'),
        path.join(root, app, 'Contents/Resources/codex'),
      ])));
    }
    candidates.push(...extensionExecutables(extensionRoots, platform, arch));
  }
  return firstRunnable(candidates, platform, arch, env);
}

// Git by its full path: Windows looks for a bare program name in the working folder first, so an attached folder could
// otherwise supply its own git.exe. A Git once found is remembered; a missing one is looked for again.
const gitFound = new Map<string, string>();
export function gitExecutable(env: Env = process.env, platform: string = process.platform): string {
  const key = `${platform}\0${env.PATH || env.Path || ''}`;
  const known = gitFound.get(key);
  if (known) return known;
  const windows = platform === 'win32';
  const installs = windows
    ? [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')]
      .filter((value): value is string => Boolean(value)).map(folder => path.join(folder, 'Git', 'cmd'))
    : ['/usr/bin', ...searchPath(env, platform), '/usr/local/bin', '/opt/homebrew/bin'];
  const folders = windows ? [...searchPath(env, platform), ...installs] : installs;
  const found = firstRunnable(folders.map(folder => path.join(folder, windows ? 'git.exe' : 'git')), platform, process.arch, env);
  if (found) {
    gitFound.set(key, found);
    return found;
  }
  return windows ? path.join(env.ProgramFiles || 'C:\\Program Files', 'Git', 'cmd', 'git.exe') : '/usr/bin/git';
}
