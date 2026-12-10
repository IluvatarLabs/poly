import fs from 'node:fs/promises';
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CodexClient, codexHomeOf } from '../codex.ts';
import { findCommand, namedProgram } from '../binaries.ts';
import { PolyError } from '../contract.ts';
import { revealInFileManager } from '../platform/index.ts';
import { antigravityMcp, claudeMcp, mcp } from './mcp.ts';
import { antigravityPlugins, claudePlugins, plugins } from './plugins.ts';
import { chatsAction } from './chats.ts';
import { cuaAction } from './cua.ts';
import { agentConfigFile, checkRelative, cliFolders, kiloHome, opencodeHome, piHome } from '../../server/explorer.ts';
import { execFile } from 'node:child_process';

export interface IntegrationPrograms {
  codex: string | null;
  claude: string | null;
  antigravity?: string | null;
}
export type CodexRunner = <T>(cwd: string, fn: (client: CodexClient) => Promise<T>) => Promise<T | null>;

export interface IntegrationInput {
  kind: 'skills' | 'mcp' | 'plugins' | 'customize' | 'prompts' | 'permissions' | 'provider' | 'subagent-defaults' | 'cua' | 'chats' | 'config';
  action: string;
  /** The agent by its id: Claude Code, Codex and Antigravity, OpenCode, Kilo and Pi (`pi-acp`), or `all`; any agent for `chats`. */
  agent?: string;
  path?: string; name?: string; enabled?: boolean; value?: unknown; version?: string;
  /** Customize: the item acted on, a hook's trust, a skill's text. Prompts: which prompt, on or off, its text.
   *  Permissions: the starting mode written. */
  item?: Partial<import('./customize.ts').CustomItem>; trusted?: boolean; text?: string | null; description?: string; id?: string; on?: boolean; mode?: string | null;
  /** A Claude Code plugin's install command accepted, by the sha256 its refusal named. */
  accept?: string;
  /** Where a Claude Code plugin or MCP server is installed (`user`, `project` or `local`), as its list says it. */
  scope?: string;
  /** The provider chosen for Claude Code (`permissions.ts`, `ClaudeProviderChoice`). */
  choice?: unknown;
  /** Sub-agent default model and effort written to each CLI's native configuration. */
  model?: string | null; effort?: string | null;
  /** CUA preset id (`chrome-devtools`, `peekaboo`) and Codex policy key (`browser_use`, `computer_use`). */
  preset?: string; key?: string;
}
export interface InstalledSkill { name: string; description: string; path: string | null; scope: string | null; enabled: boolean; pluginId?: string | null; removable?: boolean; place?: SkillPlace | null }
/** Where Files opens a skill's file: one of the CLIs' own folders it lists (`cliFolders`), and the path inside it. */
export interface SkillPlace { folder: string; path: string }
const invalid = (text: string): never => { throw new PolyError('invalid', text); };
// The Skills page's Open in Poly: a skill's file, by its real path (a skill linked from elsewhere is opened where it is),
// where that lies in one of the folders Files lists and passes explorer safety checks; else none, and Files is not offered.
function placed<T extends InstalledSkill>(skills: T[]): T[] {
  const folders = cliFolders();
  return skills.map(skill => {
    let place: SkillPlace | null = null;
    if (skill.path) {
      try {
        const real = realpathSync(skill.path);
        const folder = folders.find(item => real.startsWith(`${item.path}/`));
        if (folder) {
          const inside = real.slice(folder.path.length + 1);
          checkRelative(inside);
          place = { folder: folder.path, path: inside };
        }
      } catch { /* Missing or disallowed by explorer safety checks: no place. */ }
    }
    return { ...skill, place };
  });
}

async function skills(client: CodexClient, cwd: string) {
  const response = await client.request<{ data: { skills: InstalledSkill[]; errors: { message: string }[] }[] }>('skills/list', { cwds: [cwd], forceReload: true });
  // A standalone skill's folder in `$CODEX_HOME/skills`, as the Codex app's `remove` allows it (its skills root, whatever
  // CODEX_HOME is), or in a `.codex` or `.agents` folder's `skills`.
  const home = codexHomeOf(client);
  const own = (file: string) => Boolean(home) && path.dirname(path.dirname(file)) === path.join(home!, 'skills');
  return { skills: placed(response.data.flatMap(entry => entry.skills).map(skill => ({ ...skill,
    removable: !skill.pluginId && ['user', 'repo'].includes(skill.scope || '') && path.basename(skill.path || '') === 'SKILL.md'
      && (own(skill.path!) || /\/(?:\.agents|\.codex)\/skills\/[^/]+\/SKILL\.md$/.test(skill.path || '')),
  }))), warnings: response.data.flatMap(entry => entry.errors.map(error => error.message)) };
}

export async function integration(client: CodexClient, cwd: string, input: IntegrationInput): Promise<unknown> {
  if (input.kind === 'plugins') return plugins(client, cwd, input);
  if (input.kind === 'mcp') return mcp(client, cwd, input);
  if (input.kind === 'skills') {
    const listed = await skills(client, cwd);
    if (input.action === 'list') return listed;
    const skill = listed.skills.find(skill => skill.path === input.path);
    if (!skill?.path || path.basename(skill.path) !== 'SKILL.md') return invalid('Select a SKILL.md returned by the CLI.');
    if (input.action === 'toggle') {
      if (typeof input.enabled !== 'boolean') return invalid('Choose Enable or Disable.');
      const answer = await client.request<{ effectiveEnabled: boolean }>('skills/config/write', {
        ...(skill.name.includes(':') ? { name: skill.name } : { path: skill.path }), enabled: input.enabled,
      });
      if (answer.effectiveEnabled !== input.enabled) throw new PolyError('unavailable', 'The CLI’s policy overrides this skill setting.');
      return skills(client, cwd);
    }
    if (input.action === 'remove') {
      if (!skill.removable) return invalid('Only a standalone user or repository skill can be uninstalled here.');
      await client.request('fs/remove', { path: path.dirname(skill.path), recursive: true, force: false });
      return skills(client, cwd);
    }
    if (input.action === 'read') return { text: await fs.readFile(skill.path, 'utf8') };
    if (input.action === 'reveal') {
      await revealInFileManager(skill.path);
      return {};
    }
  }
  return invalid('This integration action is not supported.');
}

const resolveAntigravity = (given?: string | null): string | null => {
  if (given !== undefined) return given;
  const named = namedProgram('antigravity');
  return (named ? findCommand(named) ?? named : null) || findCommand('agy');
};

async function runWithCodex<T>(
  bin: string | null,
  cwd: string,
  withCodex: CodexRunner | undefined,
  fn: (client: CodexClient) => Promise<T>,
): Promise<T> {
  if (!bin) throw new PolyError('not-installed', 'Codex is not installed.');
  if (withCodex) {
    const wrapped = await withCodex(cwd, async client => ({ value: await fn(client) }));
    if (wrapped === null) throw new PolyError('not-installed', 'Codex is not installed.');
    return wrapped.value;
  }
  const client = new CodexClient({ bin, cwd, isolated: true });
  try { await client.initialize(); return await fn(client); }
  finally { client.close(); }
}

/**
 * Native integrations sharing the Skills request channel: `customize`, all three CLIs' skills, commands, sub-agents, hooks and
 * instructions (`customize.ts`); `prompts`, Poly's own prompts as they stand, kept as the CLIs' skills (`prompts.ts`);
 * `permissions`, the mode a CLI's new sessions start with, read for the folder or written at the user's level
 * (`permissions.ts`); `provider`, the provider Claude Code runs on by its own settings;
 * `subagent-defaults`, native sub-agent model & effort defaults in Claude Code & Codex (`permissions.ts`).
 */
async function nativeKinds(cwd: string, input: IntegrationInput, programs: IntegrationPrograms, withCodex?: CodexRunner): Promise<unknown> {
  const { customize } = await import('./customize.ts');
  const { polyPrompts } = await import('./prompts.ts');
  const permissions = await import('./permissions.ts');
  const writes = !['list', 'read', undefined].includes(input.action);
  // Read only: a prompt is turned on and off through Customize's `write` and `remove` of its `poly-` skill.
  if (input.kind === 'prompts') return polyPrompts();
  if (input.kind === 'provider') {
    if (input.agent !== 'claude') return invalid('Codex’s provider is its `model_provider`, written by its own configuration API.');
    // Set in one step in Claude Code's own user settings, as its own setup sets it (its `check` is
    // answered by the engine itself, `settings-service.ts` `integrations`).
    const choice = input.choice as import('./permissions.ts').ClaudeProviderChoice;
    return writes ? permissions.writeClaudeProvider(choice) : permissions.claudeProvider();
  }
  if (input.kind === 'permissions' && input.agent === 'claude') {
    return writes ? permissions.writeClaudeStarting(input.mode ?? null) : permissions.claudeStarting(cwd);
  }
  if (input.kind === 'permissions' && input.agent === 'antigravity') {
    return writes ? permissions.writeAntigravityStarting(input.mode ?? null) : permissions.antigravityStarting();
  }
  const dirExists = (dir: string) => { try { return statSync(dir).isDirectory(); } catch { return false; } };
  const safeCwd = dirExists(cwd) ? cwd : os.homedir();
  const maybeCodex = async <T>(call: (client: CodexClient | null) => Promise<T>): Promise<T> => {
    if (!programs.codex) return call(null);
    if (withCodex) {
      const wrapped = await withCodex(safeCwd, async client => ({ value: await call(client) }));
      return wrapped === null ? call(null) : wrapped.value;
    }
    const client = new CodexClient({ bin: programs.codex, cwd: safeCwd, isolated: true });
    try { await client.initialize(); return await call(client); }
    finally { client.close(); }
  };
  if (input.kind === 'subagent-defaults') {
    const payload = input.value && typeof input.value === 'object' && !Array.isArray(input.value)
      ? input.value as { model?: unknown; effort?: unknown } : {};
    const rawModel = input.model !== undefined ? input.model : payload.model;
    const rawEffort = input.effort !== undefined ? input.effort : payload.effort;
    const clean = (value: unknown, label: string): string | null => {
      if (value === undefined || value === null || value === '') return null;
      if (typeof value !== 'string' || value.length > 200 || /[\r\n\0]/.test(value)) return invalid(`Give a valid ${label}.`);
      return value.trim() || null;
    };
    const model = clean(rawModel, 'sub-agent model');
    const effort = clean(rawEffort, 'sub-agent effort');
    if (input.agent === 'claude') {
      return writes ? permissions.writeClaudeSubagentDefaults({ model, effort }) : permissions.claudeSubagentDefaults();
    }
    if (input.agent === 'codex') {
      return runWithCodex(programs.codex, safeCwd, withCodex, client =>
        writes ? permissions.writeCodexSubagentDefaults(client, { model, effort }) : permissions.codexSubagentDefaults(client, safeCwd));
    }
    return invalid('Choose Claude Code or Codex.');
  }
  if (input.kind === 'permissions') {
    if (input.agent !== 'codex') return invalid('Choose Claude Code, Codex or Antigravity.');
    return runWithCodex(programs.codex, safeCwd, withCodex, client =>
      writes ? permissions.writeCodexStarting(client, input.mode ?? null) : permissions.codexStarting(client, dirExists(cwd) ? cwd : null));
  }
  return maybeCodex(client => customize(cwd, client, { action: input.action, item: input.item, enabled: input.enabled, trusted: input.trusted, text: input.text ?? undefined, description: input.description }));
}

// ---- OpenCode, Kilo and Pi: their MCP servers and plugins as each reads them, and their configuration file ------------
// Read from each one's own files, never by starting it (their own `mcp list` connects to every server it lists): OpenCode's
// `mcp` and `plugin` in its global configuration files, merged in its order (`config.json`, `opencode.json`,
// `opencode.jsonc`, OpenCode 1.19.6 `config/config.ts`), then the project's `opencode.json(c)` and `.opencode/`, and its
// `{plugin,plugins}/*.{ts,js}` (`config/plugin.ts`); Kilo, its fork, the same under its own names (`kilo.json(c)` first,
// `.kilo/`); Pi's `mcpServers` in its agent folder's and the project's `.pi/mcp.json` (pi-coding-agent
// `extensions/mcp/config.ts`), its `packages` in `settings.json` and its `extensions` folder. A server's environment and
// headers are named, never their values. Pi's servers are added and removed by its own `pi mcp add` and `pi mcp remove`;
// OpenCode's and Kilo's by their own interactive `mcp add` (in a terminal, `add`), or in their configuration file (`file`).
const OWN_MCP = new Set(['opencode', 'kilo', 'pi-acp']);
const ownName = (agent: string): string => (agent === 'opencode' ? 'OpenCode' : agent === 'kilo' ? 'Kilo' : 'Pi');
/** JSON with comments and trailing commas, as OpenCode's and Kilo's `jsonc-parser` reads their files. */
function jsonc(text: string): unknown {
  let out = '';
  for (let at = 0; at < text.length; at++) {
    const char = text[at];
    if (char === '"') {
      const start = at;
      for (at++; at < text.length && text[at] !== '"'; at++) if (text[at] === '\\') at++;
      out += text.slice(start, at + 1);
    } else if (char === '/' && text[at + 1] === '/') {
      while (at < text.length && text[at] !== '\n') at++;
      out += '\n';
    } else if (char === '/' && text[at + 1] === '*') {
      at = text.indexOf('*/', at + 2);
      if (at < 0) break;
      at++;
    } else out += char;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}
function readOwn(file: string): { data: Record<string, unknown> | null; error: string | null } {
  let text: string;
  try { text = readFileSync(file, 'utf8'); } catch (error) {
    return { data: null, error: (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : `Could not read ${file}: ${(error as Error).message}` };
  }
  try {
    const value = text.trim() ? jsonc(text) : {};
    return value && typeof value === 'object' && !Array.isArray(value) ? { data: value as Record<string, unknown>, error: null } : { data: null, error: `${file} does not hold an object.` };
  } catch (error) { return { data: null, error: `Could not parse ${file}: ${(error as Error).message}` }; }
}
const isFile = (file: string): boolean => { try { return statSync(file).isFile(); } catch { return false; } };
const record = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {});
/** The configuration files an OpenCode or Kilo reads, in its merge order, each with its level. */
function ownLayers(agent: string, cwd: string | null): { scope: 'user' | 'project'; file: string }[] {
  const home = agent === 'kilo' ? kiloHome() : opencodeHome();
  const names = agent === 'kilo' ? ['config.json', 'opencode.json', 'opencode.jsonc', 'kilo.json', 'kilo.jsonc'] : ['config.json', 'opencode.json', 'opencode.jsonc'];
  const local = agent === 'kilo' ? ['opencode.json', 'opencode.jsonc', 'kilo.json', 'kilo.jsonc'] : ['opencode.json', 'opencode.jsonc'];
  const dot = agent === 'kilo' ? '.kilo' : '.opencode';
  return [
    ...names.map(name => ({ scope: 'user' as const, file: path.join(home, name) })),
    ...(cwd ? [...local.map(name => ({ scope: 'project' as const, file: path.join(cwd, name) })), ...local.map(name => ({ scope: 'project' as const, file: path.join(cwd, dot, name) }))] : []),
  ].filter(layer => isFile(layer.file));
}
interface OwnServer { name: string; config: Record<string, unknown>; editable: boolean; removable?: boolean; toggleable: boolean; enabled: boolean; scope: string; file: string }
function ownServers(agent: string, cwd: string | null): { servers: OwnServer[]; warnings: string[] } {
  const found = new Map<string, OwnServer>();
  const warnings: string[] = [];
  const names = (value: unknown) => Object.keys(record(value));
  if (agent === 'pi-acp') {
    const files = [{ scope: 'user', file: path.join(piHome(), 'mcp.json') }, ...(cwd ? [{ scope: 'project', file: path.join(cwd, '.pi', 'mcp.json') }] : [])];
    for (const { scope, file } of files) {
      const read = readOwn(file);
      if (read.error) warnings.push(read.error);
      for (const [name, raw] of Object.entries(record(read.data?.mcpServers))) {
        const entry = record(raw);
        const before = found.get(name);
        // A project entry without `command`, `url` or `type` overrides only the global one's `enabled` (its `config.ts`).
        if (before && !entry.command && !entry.url && !entry.type) { if (typeof entry.enabled === 'boolean') before.enabled = entry.enabled; continue; }
        // Changed in its file (its environment's and headers' values, which Poly never reads back, are kept there),
        // removed through its own `pi mcp remove`.
        found.set(name, { name, scope, file, editable: false, removable: true, toggleable: false, enabled: entry.enabled !== false,
          config: typeof entry.url === 'string' ? { url: entry.url, headerNames: names(entry.headers) }
            : { command: typeof entry.command === 'string' ? entry.command : '', args: Array.isArray(entry.args) ? entry.args.map(String) : [], envNames: names(entry.env) } });
      }
    }
    return { servers: [...found.values()], warnings };
  }
  for (const { scope, file } of ownLayers(agent, cwd)) {
    const read = readOwn(file);
    if (read.error) warnings.push(read.error);
    for (const [name, raw] of Object.entries(record(read.data?.mcp))) {
      const entry = record(raw);
      const command = Array.isArray(entry.command) ? entry.command.map(String) : [];
      found.set(name, { name, scope, file, editable: false, toggleable: false, enabled: entry.enabled !== false,
        config: entry.type === 'remote' || typeof entry.url === 'string' ? { url: String(entry.url ?? ''), headerNames: names(entry.headers) }
          : { command: command[0] ?? '', args: command.slice(1), envNames: names(entry.environment) } });
    }
  }
  return { servers: [...found.values()], warnings };
}
interface OwnPlugin { id: string; name: string; installed: true; enabled: true; toggleable: false; removable: false; scope: string; file: string; source: { type: 'file' | 'config' }; interface: { shortDescription: string } }
function ownPlugins(agent: string, cwd: string | null): { marketplaces: { name: string; plugins: OwnPlugin[] }[]; warnings: string[] } {
  const plugins: OwnPlugin[] = [];
  const warnings: string[] = [];
  const named = (id: string, scope: string, file: string, type: 'file' | 'config', said: string) => plugins.push({ id, name: id, installed: true, enabled: true, toggleable: false, removable: false, scope, file, source: { type }, interface: { shortDescription: said } });
  const filesIn = (dir: string, test: (name: string) => boolean) => { try { return readdirSync(dir).filter(test).map(name => path.join(dir, name)); } catch { return []; } };
  if (agent === 'pi-acp') {
    const places = [{ scope: 'user', settings: path.join(piHome(), 'settings.json'), extensions: path.join(piHome(), 'extensions') },
      ...(cwd ? [{ scope: 'project', settings: path.join(cwd, '.pi', 'settings.json'), extensions: path.join(cwd, '.pi', 'extensions') }] : [])];
    for (const place of places) {
      const read = readOwn(place.settings);
      if (read.error) warnings.push(read.error);
      for (const item of Array.isArray(read.data?.packages) ? read.data!.packages as unknown[] : []) {
        const source = typeof item === 'string' ? item : typeof record(item).source === 'string' ? String(record(item).source) : '';
        if (source) named(source, place.scope, place.settings, 'config', 'A package in its settings');
      }
      for (const file of filesIn(place.extensions, name => !name.startsWith('.'))) named(path.basename(file), place.scope, file, 'file', 'An extension in its folder');
    }
    return { marketplaces: [{ name: 'Pi packages and extensions', plugins }], warnings };
  }
  for (const { scope, file } of ownLayers(agent, cwd)) {
    const read = readOwn(file);
    if (read.error) warnings.push(read.error);
    for (const item of Array.isArray(read.data?.plugin) ? read.data!.plugin as unknown[] : []) {
      const id = typeof item === 'string' ? item : Array.isArray(item) && typeof item[0] === 'string' ? item[0] : '';
      if (id) named(id, scope, file, 'config', 'A plugin in its configuration');
    }
  }
  const home = agent === 'kilo' ? kiloHome() : opencodeHome();
  const dot = agent === 'kilo' ? '.kilo' : '.opencode';
  for (const [scope, root] of [['user', home], ...(cwd ? [['project', path.join(cwd, dot)]] : [])] as [string, string][]) {
    for (const folder of ['plugin', 'plugins']) for (const file of filesIn(path.join(root, folder), name => /\.(ts|js)$/.test(name))) named(path.basename(file), scope, file, 'file', 'A plugin file in its folder');
  }
  return { marketplaces: [{ name: `${ownName(agent)} plugins`, plugins }], warnings };
}
/** An agent's own program: Settings' choice for it, else its command found as the engine finds commands. */
function ownProgram(agent: string): string | null {
  const command = agent === 'pi-acp' ? 'pi' : agent;
  const named = agent === 'pi-acp' ? null : namedProgram(agent);
  return (named ? findCommand(named) ?? named : null) || findCommand(command);
}
// A program's path as one word of a shell line (the terminal window runs `add` in the user's shell).
const shellWord = (word: string) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`);
function runOwn(bin: string, cwd: string, args: string[]): Promise<{ code: number; out: string }> {
  return new Promise(resolve => {
    execFile(bin, args, { cwd, timeout: 30_000, maxBuffer: 1 << 20, env: { ...process.env, NO_COLOR: '1' } }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as NodeJS.ErrnoException).code === 'number' ? Number((error as NodeJS.ErrnoException).code) : 1) : 0;
      resolve({ code, out: `${stdout}${stderr}`.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').trim() });
    });
  });
}
async function ownMcp(agent: string, cwd: string, input: IntegrationInput): Promise<unknown> {
  const project = path.resolve(cwd) === os.homedir() ? null : cwd;
  const bin = ownProgram(agent);
  const list = () => {
    const read = ownServers(agent, project);
    return { ...read, file: agent === 'pi-acp' ? path.join(piHome(), 'mcp.json') : agentConfigFile(agent),
      // OpenCode's and Kilo's own `mcp add` asks its questions in a terminal; Pi's takes flags, so Poly's form saves through it.
      add: agent === 'pi-acp' || !bin ? null : `${shellWord(bin)} mcp add` };
  };
  if (input.action === 'list') return list();
  if (agent !== 'pi-acp') return invalid(`${ownName(agent)} adds a server in its own terminal flow; change one in its configuration file.`);
  if (!bin) throw new PolyError('not-installed', 'Pi is not installed.');
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!/^[A-Za-z0-9][\w.-]{0,63}$/.test(name)) return invalid('Name the server with letters, digits, dots, dashes or underscores.');
  const local = input.scope === 'project' ? ['-l'] : [];
  let args: string[];
  if (input.action === 'remove') args = ['mcp', 'remove', name, ...local];
  else if (input.action === 'save') {
    const value = record(input.value);
    const pairs = (map: unknown, flag: string) => Object.entries(record(map)).flatMap(([key, said]) => {
      if (!/^[A-Za-z_][\w-]*$/.test(key) || typeof said !== 'string' || /[\r\n\0]/.test(said)) throw new PolyError('invalid', `Give a valid ${flag === '--env' ? 'environment variable' : 'header'} ${key}.`);
      return [flag, `${key}=${said}`];
    });
    if (typeof value.url === 'string' && value.url.trim()) {
      let url: URL;
      try { url = new URL(value.url.trim()); } catch { return invalid('Give an HTTP URL.'); }
      if (!['http:', 'https:'].includes(url.protocol)) return invalid('Give an HTTP URL.');
      args = ['mcp', 'add', name, ...local, '--url', url.toString(), ...pairs(value.headers, '--header')];
    } else if (typeof value.command === 'string' && value.command.trim() && !/[\r\n\0]/.test(value.command)) {
      const rest = Array.isArray(value.args) ? value.args.map(String) : [];
      args = ['mcp', 'add', name, ...local, ...pairs(value.env, '--env'), '--', value.command.trim(), ...rest];
    } else return invalid('Choose a STDIO command or an HTTP URL.');
  } else return invalid('Pi adds and removes its MCP servers.');
  const ran = await runOwn(bin, cwd, args);
  if (ran.code !== 0) throw new PolyError('unavailable', ran.out.slice(-2000) || 'Pi could not change its MCP servers.');
  return list();
}

export async function readIntegration(cwd: string, input: IntegrationInput, programs: IntegrationPrograms, withCodex?: CodexRunner): Promise<unknown> {
  if (!input || typeof input !== 'object') return invalid('Choose an integration action.');
  const resolved: IntegrationPrograms = {
    codex: programs.codex,
    claude: programs.claude,
    antigravity: resolveAntigravity(programs.antigravity),
  };
  if (['customize', 'prompts', 'permissions', 'provider', 'subagent-defaults'].includes(input.kind)) {
    return nativeKinds(cwd, input, resolved, withCodex);
  }
  if (input.kind === 'cua') return cuaAction(cwd, input, resolved, withCodex);
  // An agent's own configuration file, for Settings' Edit config: the first of its own that exists, else the one its docs name.
  if (input.kind === 'config') {
    const file = input.agent ? agentConfigFile(input.agent) : null;
    return { file, exists: Boolean(file && isFile(file)) };
  }
  if (input.agent && OWN_MCP.has(input.agent) && (input.kind === 'mcp' || input.kind === 'plugins')) {
    if (input.kind === 'plugins') {
      if (input.action !== 'list') return invalid(`${ownName(input.agent)}'s plugins are changed in its configuration.`);
      return ownPlugins(input.agent, path.resolve(cwd) === os.homedir() ? null : cwd);
    }
    return ownMcp(input.agent, cwd, input);
  }
  // Chat-to-chat messages, per CLI (`chats.ts`).
  if (input.kind === 'chats') return chatsAction(cwd, input, resolved, withCodex);
  if (!['skills', 'mcp', 'plugins'].includes(input.kind)) {
    return invalid('Choose Skills, MCP servers, Plugins, Customize, Prompts, Permissions, Provider, Sub-agent defaults, or Computer & Browser Use.');
  }
  if (input.agent === 'claude') {
    if (input.kind === 'mcp') return claudeMcp(resolved.claude, cwd, input);
    // Claude Code's plugins and marketplaces, via its own `claude plugin` commands.
    if (input.kind === 'plugins') return claudePlugins(resolved.claude, cwd, input);
    return invalid('Claude Code supports MCP servers, plugins, and Customize.');
  }
  if (input.agent === 'antigravity') {
    if (input.kind === 'mcp') return antigravityMcp(resolved.antigravity ?? null, cwd, input);
    if (input.kind === 'plugins') return antigravityPlugins(resolved.antigravity ?? null, cwd, input);
    return invalid('Antigravity supports MCP servers, plugins, and Customize.');
  }
  if (input.agent && input.agent !== 'codex') return invalid('Choose Claude Code, Codex, Antigravity, OpenCode, Kilo or Pi.');
  return runWithCodex(resolved.codex, cwd, withCodex, client => integration(client, cwd, input));
}
