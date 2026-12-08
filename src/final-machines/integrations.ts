import fs from 'node:fs/promises';
import { realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CodexClient, codexHomeOf } from '../codex.ts';
import { findCommand, namedProgram } from '../binaries.ts';
import { PolyError } from '../contract.ts';
import { antigravityMcp, claudeMcp, mcp } from './mcp.ts';
import { antigravityPlugins, claudePlugins, plugins } from './plugins.ts';
import { chatsAction } from './chats.ts';
import { cuaAction } from './cua.ts';
import { checkRelative, cliFolders } from '../../server/explorer.ts';

export interface IntegrationPrograms {
  codex: string | null;
  claude: string | null;
  antigravity?: string | null;
}
export type CodexRunner = <T>(cwd: string, fn: (client: CodexClient) => Promise<T>) => Promise<T | null>;

export interface IntegrationInput {
  kind: 'skills' | 'mcp' | 'plugins' | 'customize' | 'prompts' | 'permissions' | 'provider' | 'subagent-defaults' | 'cua' | 'chats';
  action: string;
  agent?: 'claude' | 'codex' | 'antigravity' | 'all';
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
      if (process.platform !== 'darwin') throw new PolyError('unavailable', 'Finder is available only on a Mac.');
      await promisify(execFile)('/usr/bin/open', ['-R', skill.path]); return {};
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
  if (input.agent && input.agent !== 'codex') return invalid('Choose Claude Code, Codex, or Antigravity.');
  return runWithCodex(resolved.codex, cwd, withCodex, client => integration(client, cwd, input));
}
