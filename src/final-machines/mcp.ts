import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { withBinaryPath } from '../binaries.ts';
import { CodexClient } from '../codex.ts';
import { PolyError } from '../contract.ts';
import type { IntegrationInput } from './integrations.ts';

type ObjectValue = Record<string, unknown>;
const object = (value: unknown): ObjectValue => value && typeof value === 'object' && !Array.isArray(value) ? value as ObjectValue : {};
export interface McpServerRow {
  name: string;
  config: ObjectValue;
  editable: boolean;
  scope?: string | null;
  enabled?: boolean;
  toggleable?: boolean;
}
export type CodexRunner = <T>(cwd: string, fn: (client: CodexClient) => Promise<T>) => Promise<T | null>;

export async function runWithCodex<T>(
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

export type NativeConfig = { config: ObjectValue; layers?: { name: { type: string; file?: string; profile?: string | null }; version: string; config: ObjectValue }[] };
export const readConfig = (client: CodexClient, cwd: string) => client.request<NativeConfig>('config/read', { cwd, includeLayers: true });
export const userLayer = (config: NativeConfig) => config.layers?.find(layer => layer.name.type === 'user' && !layer.name.profile);
export async function writeConfig(client: CodexClient, config: NativeConfig, edits: { keyPath: string; value: unknown; mergeStrategy: 'replace' }[], expected?: string) {
  const layer = userLayer(config);
  if (expected !== undefined && expected !== layer?.version) throw new PolyError('conflict', 'The CLI configuration changed. Refresh before saving.');
  const result = await client.request<{ status: string; overriddenMetadata?: { message: string } | null }>('config/batchWrite', {
    edits, ...(layer ? { filePath: layer.name.file, expectedVersion: layer.version } : {}), reloadUserConfig: true,
  });
  if (result.status === 'okOverridden') throw new PolyError('unavailable', result.overriddenMetadata?.message || 'Saved, but a higher-priority CLI configuration overrides this setting.');
}

export async function mcp(client: CodexClient, cwd: string, input: IntegrationInput): Promise<unknown> {
  const config = await readConfig(client, cwd);
  const user = userLayer(config), own = object(user?.config.mcp_servers), effective = object(config.config.mcp_servers);
  if (input.action === 'list') return {
    servers: Object.entries(effective).map(([name, value]) => ({ name, config: object(value), editable: Object.hasOwn(own, name) })),
    version: user?.version, warnings: [],
  };
  const name = input.name;
  if (typeof name !== 'string' || !name.trim() || /[\r\n\0]/.test(name)) throw new PolyError('invalid', 'Name the MCP server.');
  const key = `mcp_servers.${JSON.stringify(name)}`;
  if (input.action === 'save') {
    const value = object(input.value);
    if (!!value.command === !!value.url) throw new PolyError('invalid', 'Choose a STDIO command or an HTTP URL.');
    if (value.command !== undefined && (typeof value.command !== 'string' || !value.command.trim())) throw new PolyError('invalid', 'Give the STDIO command.');
    if (value.url !== undefined) {
      let url: URL; try { url = new URL(String(value.url)); } catch { throw new PolyError('invalid', 'Give an HTTP URL.'); }
      if (!['http:', 'https:'].includes(url.protocol)) throw new PolyError('invalid', 'Give an HTTP URL.');
    }
    await writeConfig(client, config, [{ keyPath: key, value, mergeStrategy: 'replace' }], input.version);
  } else if (input.action === 'toggle') {
    if (!Object.hasOwn(effective, name) || typeof input.enabled !== 'boolean') throw new PolyError('invalid', 'Select a listed server and its enabled state.');
    await writeConfig(client, config, [{ keyPath: `${key}.enabled`, value: input.enabled, mergeStrategy: 'replace' }], input.version);
  } else if (input.action === 'remove') {
    if (!Object.hasOwn(own, name)) throw new PolyError('invalid', 'This server belongs to another config scope. Remove it there.');
    await writeConfig(client, config, [{ keyPath: key, value: null, mergeStrategy: 'replace' }], input.version);
  } else throw new PolyError('invalid', 'Choose Save, Enable, Disable, or Remove.');
  return mcp(client, cwd, { ...input, action: 'list' });
}

// ---- Shared helpers for Claude Code & Antigravity MCP CRUD ----------------------------------------------------------

const safeDir = (cwd: string): string => {
  try { return fs.statSync(cwd).isDirectory() ? cwd : os.homedir(); } catch { return os.homedir(); }
};
const projectDir = (cwd: string): string | null => (path.resolve(cwd) === path.resolve(os.homedir()) ? null : cwd);

function runCli(bin: string, cwd: string, args: string[], timeoutMs = 30_000): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise(resolve => {
    const child = spawn(bin, args, {
      cwd: safeDir(cwd),
      env: withBinaryPath(bin, { ...process.env }),
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
    child.on('error', error => { clearTimeout(timer); resolve({ status: -1, stdout, stderr: error.message }); });
    child.on('close', code => { clearTimeout(timer); resolve({ status: code ?? -1, stdout, stderr }); });
  });
}

function validServerName(value: unknown): string {
  if (typeof value !== 'string') throw new PolyError('invalid', 'Name the MCP server.');
  const name = value.trim();
  if (!name || name.length > 200 || name.startsWith('-') || /[\r\n\0]/.test(name)) {
    throw new PolyError('invalid', 'Give a valid MCP server name.');
  }
  return name;
}

function stringArgs(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new PolyError('invalid', 'Arguments must be a list of strings.');
  return value.map(item => {
    if (typeof item !== 'string' || item.includes('\0')) throw new PolyError('invalid', 'Arguments must be plain strings.');
    return item;
  });
}

function stringMap(value: unknown, kind: 'env' | 'header'): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new PolyError('invalid', kind === 'env' ? 'Environment variables must be key/value pairs.' : 'Headers must be key/value pairs.');
  }
  const out: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(value as ObjectValue)) {
    const key = rawKey.trim();
    if (!key || /[\r\n\0]/.test(key) || (kind === 'env' ? key.includes('=') : key.includes(':'))) {
      throw new PolyError('invalid', kind === 'env' ? `Invalid environment variable name “${rawKey}”.` : `Invalid header name “${rawKey}”.`);
    }
    if (typeof rawVal !== 'string' || rawVal.includes('\0') || (kind === 'header' && /[\r\n]/.test(rawVal))) {
      throw new PolyError('invalid', kind === 'env' ? `Invalid value for ${key}.` : `Invalid value for header ${key}.`);
    }
    out[key] = rawVal;
  }
  return out;
}

type ParsedServer =
  | { transport: 'stdio'; command: string; args: string[]; env: Record<string, string> }
  | { transport: 'http'; type: 'http' | 'sse'; url: string; headers: Record<string, string> };

function parseServerSpec(raw: unknown): ParsedServer {
  const value = object(raw);
  const hasCommand = typeof value.command === 'string' && value.command.trim().length > 0;
  const hasUrl = typeof value.url === 'string' && value.url.trim().length > 0;
  if (hasCommand === hasUrl) throw new PolyError('invalid', 'Choose a STDIO command or an HTTP URL.');
  if (hasCommand) {
    const command = (value.command as string).trim();
    if (/[\r\n\0]/.test(command)) throw new PolyError('invalid', 'Give a valid STDIO command.');
    return { transport: 'stdio', command, args: stringArgs(value.args), env: stringMap(value.env, 'env') };
  }
  let parsed: URL;
  try { parsed = new URL((value.url as string).trim()); } catch { throw new PolyError('invalid', 'Give an HTTP URL.'); }
  if (!['http:', 'https:'].includes(parsed.protocol)) throw new PolyError('invalid', 'Give an HTTP URL.');
  const rawHeaders = value.headers && typeof value.headers === 'object' && !Array.isArray(value.headers) && Object.keys(value.headers).length > 0
    ? value.headers
    : value.http_headers;
  return {
    transport: 'http',
    type: value.type === 'sse' ? 'sse' : 'http',
    url: parsed.toString(),
    headers: stringMap(rawHeaders, 'header'),
  };
}

function readJsonFile(file: string): { exists: boolean; data: ObjectValue | null; error: string | null } {
  let raw: string;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { exists: false, data: null, error: null };
    return { exists: true, data: null, error: `Could not read ${file}: ${(error as Error).message}` };
  }
  if (!raw.trim()) return { exists: true, data: null, error: null };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, data: null, error: `${file} does not hold a JSON object.` };
    }
    return { exists: true, data: parsed as ObjectValue, error: null };
  } catch (error) {
    return { exists: true, data: null, error: `Could not parse ${file}: ${(error as Error).message}` };
  }
}

// ---- Claude Code MCP ------------------------------------------------------------------------------------------------

/** Claude Code's global config, `.claude.json` in `$CLAUDE_CONFIG_DIR`, else in the home folder. */
export const claudeJsonFile = (): string =>
  process.env.CLAUDE_CONFIG_DIR ? path.join(path.resolve(process.env.CLAUDE_CONFIG_DIR), '.claude.json') : path.join(os.homedir(), '.claude.json');

/** Fast read-only inspection of Claude Code's user, local (`projects[cwd]`), and project (`.mcp.json`) MCP servers. */
export function readClaudeMcpServers(cwd: string): { servers: McpServerRow[]; warnings: string[] } {
  const servers: McpServerRow[] = [];
  const warnings: string[] = [];
  const main = readJsonFile(claudeJsonFile());
  if (main.error) warnings.push(main.error);
  const topServers = object(main.data?.mcpServers);
  for (const [name, raw] of Object.entries(topServers)) {
    servers.push({ name, config: object(raw), editable: true, scope: 'user', enabled: true, toggleable: false });
  }
  const project = projectDir(cwd);
  if (project) {
    const projects = object(main.data?.projects);
    const candidates = [project, path.resolve(project)];
    try { const real = fs.realpathSync(project); if (!candidates.includes(real)) candidates.push(real); } catch { /* Missing folder. */ }
    const projKey = candidates.find(candidate => Object.hasOwn(projects, candidate));
    const projEntry = projKey ? object(projects[projKey]) : {};
    const disabledProject = new Set(
      Array.isArray(projEntry.disabledMcpjsonServers)
        ? projEntry.disabledMcpjsonServers.filter((item): item is string => typeof item === 'string')
        : [],
    );
    for (const [name, raw] of Object.entries(object(projEntry.mcpServers))) {
      servers.push({ name, config: object(raw), editable: true, scope: 'local', enabled: true, toggleable: false });
    }
    const mcpJson = readJsonFile(path.join(project, '.mcp.json'));
    if (mcpJson.error) warnings.push(mcpJson.error);
    for (const [name, raw] of Object.entries(object(mcpJson.data?.mcpServers))) {
      const enabled = !disabledProject.has(name);
      const cfg = object(raw);
      servers.push({ name, config: enabled ? cfg : { ...cfg, enabled: false }, editable: true, scope: 'project', enabled, toggleable: false });
    }
  }
  return { servers, warnings };
}

export async function claudeMcp(bin: string | null, cwd: string, input: IntegrationInput): Promise<unknown> {
  if (!bin) throw new PolyError('not-installed', 'Claude Code is not installed.');
  if (input.action === 'list') {
    const read = readClaudeMcpServers(cwd);
    return {
      servers: read.servers,
      warnings: read.warnings,
    };
  }
  if (input.action === 'toggle') {
    throw new PolyError('invalid', 'Claude Code MCP servers are added or removed rather than toggled.');
  }
  const name = validServerName(input.name);
  if (input.action === 'save') {
    const spec = parseServerSpec(input.value);
    const scope = !input.scope ? 'user' : input.scope;
    if (!['user', 'project', 'local'].includes(scope)) throw new PolyError('invalid', 'Choose user, project, or local scope.');
    if ((scope === 'project' || scope === 'local') && !projectDir(cwd)) {
      throw new PolyError('invalid', 'Select a project to save a project-scoped MCP server.');
    }
    const payload = spec.transport === 'stdio'
      ? { type: 'stdio', command: spec.command, ...(spec.args.length ? { args: spec.args } : {}), ...(Object.keys(spec.env).length ? { env: spec.env } : {}) }
      : { type: spec.type, url: spec.url, ...(Object.keys(spec.headers).length ? { headers: spec.headers } : {}) };
    const addArgs = ['mcp', 'add-json', '--scope', scope, name, JSON.stringify(payload)];
    let ran = await runCli(bin, cwd, addArgs);
    if (ran.status !== 0 && /already exists/i.test(`${ran.stderr}\n${ran.stdout}`)) {
      const previous = readClaudeMcpServers(cwd).servers.find(server => server.name === name && server.scope === scope)?.config;
      const removed = await runCli(bin, cwd, ['mcp', 'remove', '--scope', scope, name]);
      if (removed.status === 0) {
        ran = await runCli(bin, cwd, addArgs);
        if (ran.status !== 0 && previous) {
          await runCli(bin, cwd, ['mcp', 'add-json', '--scope', scope, name, JSON.stringify(previous)]);
        }
      }
    }
    if (ran.status !== 0) {
      throw new PolyError('unavailable', (ran.stderr || ran.stdout).trim().slice(-2000) || 'Claude Code could not save the MCP server.');
    }
    return claudeMcp(bin, cwd, { ...input, action: 'list' });
  }
  if (input.action === 'remove') {
    const scopeArgs = input.scope && ['user', 'project', 'local'].includes(input.scope) ? ['--scope', input.scope] : [];
    const ran = await runCli(bin, cwd, ['mcp', 'remove', ...scopeArgs, name]);
    if (ran.status !== 0) {
      throw new PolyError('unavailable', (ran.stderr || ran.stdout).trim().slice(-2000) || 'Claude Code could not remove the MCP server.');
    }
    return claudeMcp(bin, cwd, { ...input, action: 'list' });
  }
  throw new PolyError('invalid', 'Choose Save or Remove.');
}

// ---- Antigravity MCP ------------------------------------------------------------------------------------------------

const antigravityMcpFile = (): string => path.join(os.homedir(), '.gemini', 'config', 'mcp_config.json');

/** Fast read-only inspection of Antigravity's `~/.gemini/config/mcp_config.json`. Handles 0-byte/missing files cleanly. */
export function readAntigravityMcpServers(): { servers: McpServerRow[]; warnings: string[] } {
  const read = readJsonFile(antigravityMcpFile());
  const warnings = read.error ? [read.error] : [];
  const rawServers = object(read.data?.mcpServers);
  const servers: McpServerRow[] = Object.entries(rawServers).map(([name, raw]) => {
    const cfg = object(raw);
    const enabled = cfg.disabled !== true;
    const legacyUrl = !cfg.url ? (typeof cfg.serverUrl === 'string' ? cfg.serverUrl : typeof cfg.httpUrl === 'string' ? cfg.httpUrl : undefined) : undefined;
    const config: ObjectValue = { ...cfg, ...(legacyUrl ? { url: legacyUrl } : {}), enabled };
    return { name, config, editable: true, scope: 'user', enabled };
  });
  return { servers, warnings };
}

export async function antigravityMcp(bin: string | null, cwd: string, input: IntegrationInput): Promise<unknown> {
  if (!bin) throw new PolyError('not-installed', 'Antigravity is not installed.');
  if (input.action === 'list') {
    const read = readAntigravityMcpServers();
    return {
      servers: read.servers,
      warnings: read.warnings,
    };
  }
  const name = validServerName(input.name);
  if (input.action === 'save') {
    const spec = parseServerSpec(input.value);
    // Per `agy mcp add --help`: flags MUST come before `<name>`, and `--` before a stdio command passes args starting with `-` verbatim.
    const args = spec.transport === 'stdio'
      ? ['mcp', 'add', '--type', 'stdio', ...Object.entries(spec.env).flatMap(([k, v]) => ['--env', `${k}=${v}`]), name, '--', spec.command, ...spec.args]
      : ['mcp', 'add', '--type', 'http', ...Object.entries(spec.headers).flatMap(([k, v]) => ['--header', `${k}: ${v}`]), name, spec.url];
    const ran = await runCli(bin, cwd, args);
    if (ran.status !== 0) {
      throw new PolyError('unavailable', (ran.stderr || ran.stdout).trim().slice(-2000) || 'Antigravity could not save the MCP server.');
    }
    return antigravityMcp(bin, cwd, { ...input, action: 'list' });
  }
  if (input.action === 'toggle') {
    if (typeof input.enabled !== 'boolean') throw new PolyError('invalid', 'Choose Enable or Disable.');
    const ran = await runCli(bin, cwd, ['mcp', input.enabled ? 'enable' : 'disable', name]);
    if (ran.status !== 0) {
      throw new PolyError('unavailable', (ran.stderr || ran.stdout).trim().slice(-2000) || 'Antigravity could not update the MCP server.');
    }
    return antigravityMcp(bin, cwd, { ...input, action: 'list' });
  }
  if (input.action === 'remove') {
    const ran = await runCli(bin, cwd, ['mcp', 'remove', name]);
    if (ran.status !== 0) {
      throw new PolyError('unavailable', (ran.stderr || ran.stdout).trim().slice(-2000) || 'Antigravity could not remove the MCP server.');
    }
    return antigravityMcp(bin, cwd, { ...input, action: 'list' });
  }
  throw new PolyError('invalid', 'Choose Save, Enable, Disable, or Remove.');
}
