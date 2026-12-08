import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withBinaryPath } from '../binaries.ts';
import { CodexClient } from '../codex.ts';
import { PolyError } from '../contract.ts';
import type { IntegrationInput } from './integrations.ts';
import { readConfig, userLayer, writeConfig } from './mcp.ts';

interface Plugin {
  id: string; name: string; installed: boolean; enabled: boolean; availability: string; installPolicy: string;
  source: { type: string; path?: string }; shareContext?: { shareUrl?: string | null } | null;
  interface?: { displayName?: string; shortDescription?: string } | null;
}
interface Catalog { marketplaces: { name: string; path: string | null; plugins: Plugin[] }[]; marketplaceLoadErrors: { message: string }[] }

const CATALOG_CACHE_MS = 5 * 60_000;
interface ClientCatalogState {
  epoch: number;
  byCwd: Map<string, { at: number; catalog: Catalog }>;
}
const catalogCache = new WeakMap<CodexClient, ClientCatalogState>();

function clientCatalogState(client: CodexClient): ClientCatalogState {
  let state = catalogCache.get(client);
  if (!state) {
    state = { epoch: 0, byCwd: new Map() };
    catalogCache.set(client, state);
    client.once('closed', () => { state!.byCwd.clear(); state!.epoch += 1; });
  }
  return state;
}

function clearClientCatalog(client: CodexClient): void {
  const state = catalogCache.get(client);
  if (!state) return;
  state.byCwd.clear();
  state.epoch += 1;
}

function findPluginInCatalog(catalog: Catalog | null | undefined, id: unknown): { market: Catalog['marketplaces'][number]; plugin: Plugin } | null {
  if (typeof id !== 'string' || !id) return null;
  for (const market of catalog?.marketplaces ?? []) {
    const plugin = (market.plugins ?? []).find(item => item.id === id);
    if (plugin) return { market, plugin };
  }
  return null;
}

function mapCatalog(catalog: Catalog, config: Awaited<ReturnType<typeof readConfig>>) {
  return {
    marketplaces: catalog.marketplaces.map(market => ({
      name: market.name, path: market.path,
      plugins: market.plugins.map(plugin => ({
        id: plugin.id, name: plugin.name, installed: plugin.installed, enabled: plugin.enabled, availability: plugin.availability, installPolicy: plugin.installPolicy,
        source: plugin.source, interface: { displayName: plugin.interface?.displayName, shortDescription: plugin.interface?.shortDescription },
        shareContext: plugin.shareContext?.shareUrl ? { shareUrl: plugin.shareContext.shareUrl } : null,
      })),
    })),
    feature: (config.config.features as Record<string, unknown> | undefined)?.plugins ?? null,
    version: userLayer(config)?.version,
    warnings: (catalog.marketplaceLoadErrors || []).map(error => error.message),
  };
}

export async function plugins(client: CodexClient, cwd: string, input: IntegrationInput): Promise<unknown> {
  const config = await readConfig(client, cwd);
  const state = clientCatalogState(client);
  if (input.action === 'feature') {
    if (input.value !== null && typeof input.value !== 'boolean') throw new PolyError('invalid', 'Choose the CLI default, Enabled, or Disabled.');
    await writeConfig(client, config, [{ keyPath: 'features.plugins', value: input.value, mergeStrategy: 'replace' }], input.version);
    clearClientCatalog(client);
    const updated = await readConfig(client, cwd);
    return {
      version: userLayer(updated)?.version,
      feature: (updated.config.features as Record<string, unknown> | undefined)?.plugins ?? null,
    };
  }
  if (input.action === 'marketplace-add') {
    if (typeof input.name !== 'string' || !input.name.trim()) throw new PolyError('invalid', 'Give the marketplace source.');
    const result = await client.request('marketplace/add', { source: input.name.trim() });
    clearClientCatalog(client);
    return result;
  }
  if (input.action === 'marketplace-remove' || input.action === 'marketplace-upgrade') {
    // Only local marketplaces (`market.path != null`) can be upgraded or removed; requesting `marketplaceKinds: ['local']`
    // avoids pulling the 19k-entry remote catalog (~260 ms instead of ~8 s), falling back to full `plugin/list` on older CLIs.
    let localCatalog: Catalog;
    try {
      localCatalog = await client.request<Catalog>('plugin/list', { cwds: [cwd], marketplaceKinds: ['local'] });
    } catch (error) {
      if (client.closed) throw error;
      localCatalog = await client.request<Catalog>('plugin/list', { cwds: [cwd] });
    }
    const market = localCatalog.marketplaces.find(market => market.name === input.name && market.path);
    if (!market) throw new PolyError('invalid', 'Choose a configured local marketplace.');
    const result = await client.request<{ errors?: { message: string }[] }>(input.action === 'marketplace-remove' ? 'marketplace/remove' : 'marketplace/upgrade', { marketplaceName: market.name });
    if (result.errors?.length) throw new PolyError('unavailable', result.errors.map(error => error.message).join('\n'));
    clearClientCatalog(client);
    return result;
  }
  if (input.action === 'list') {
    const epoch = state.epoch;
    let catalog: Catalog;
    try { catalog = await client.request<Catalog>('plugin/list', { cwds: [cwd] }); }
    catch (error) {
      return {
        marketplaces: null, feature: (config.config.features as Record<string, unknown> | undefined)?.plugins ?? null,
        version: userLayer(config)?.version, warnings: [(error as Error).message],
      };
    }
    if (state.epoch === epoch && !client.closed) state.byCwd.set(cwd, { at: Date.now(), catalog });
    return mapCatalog(catalog, config);
  }
  if (!['share', 'install', 'remove', 'toggle'].includes(input.action)) {
    throw new PolyError('invalid', 'Choose an installed plugin or a marketplace action.');
  }
  let found: { market: Catalog['marketplaces'][number]; plugin: Plugin } | null = null;
  const cached = state.byCwd.get(cwd);
  if (cached && Date.now() - cached.at < CATALOG_CACHE_MS) {
    found = findPluginInCatalog(cached.catalog, input.name);
  }
  // On a cold worker, installed-plugin actions (`toggle`, `remove`, `share`) can resolve from `plugin/installed` (~300 ms)
  // before falling back to the full 19k-entry `plugin/list` (~8 s).
  if (!found && input.action !== 'install') {
    try {
      const installed = await client.request<Catalog>('plugin/installed', { cwds: [cwd] });
      found = findPluginInCatalog(installed, input.name);
    } catch { /* Fall back to full catalog lookup below. */ }
  }
  if (!found) {
    const epoch = state.epoch;
    const catalog = await client.request<Catalog>('plugin/list', { cwds: [cwd] });
    if (state.epoch === epoch && !client.closed) state.byCwd.set(cwd, { at: Date.now(), catalog });
    found = findPluginInCatalog(catalog, input.name);
  }
  if (!found) throw new PolyError('not-found', 'This plugin is no longer in the marketplace. Refresh the list.');
  const { market, plugin } = found;
  if (input.action === 'share') {
    if (plugin.shareContext?.shareUrl) return { shareUrl: plugin.shareContext.shareUrl };
    if (plugin.source.type !== 'local' || !plugin.source.path || !plugin.installed) throw new PolyError('invalid', 'This plugin has no supported share source.');
    const shared = await client.request<{ shareUrl?: string | null }>('plugin/share/save', { pluginPath: plugin.source.path, discoverability: 'UNLISTED' });
    if (typeof shared?.shareUrl === 'string' && shared.shareUrl) {
      for (const entry of state.byCwd.values()) {
        const hit = findPluginInCatalog(entry.catalog, plugin.id);
        if (hit) hit.plugin.shareContext = { shareUrl: shared.shareUrl };
      }
    }
    return shared;
  }
  if (plugin.availability === 'DISABLED_BY_ADMIN') throw new PolyError('unavailable', 'This plugin is disabled by an administrator.');
  if (input.action === 'install') {
    if (plugin.installPolicy === 'NOT_AVAILABLE') throw new PolyError('unavailable', 'This plugin is not available to install.');
    const result = await client.request('plugin/install', {
      pluginName: plugin.name,
      ...(market.path ? { marketplacePath: market.path } : { remoteMarketplaceName: market.name }),
    });
    clearClientCatalog(client);
    return result;
  }
  if (input.action === 'remove') {
    const result = await client.request('plugin/uninstall', { pluginId: plugin.id });
    clearClientCatalog(client);
    return result;
  }
  if (typeof input.enabled !== 'boolean') throw new PolyError('invalid', 'Choose Enable or Disable.');
  await writeConfig(client, config, [{ keyPath: `plugins.${JSON.stringify(plugin.id)}.enabled`, value: input.enabled, mergeStrategy: 'replace' }], input.version);
  const updated = await readConfig(client, cwd);
  const pluginsCfg = updated.config.plugins && typeof updated.config.plugins === 'object' && !Array.isArray(updated.config.plugins)
    ? updated.config.plugins as Record<string, { enabled?: unknown } | undefined> : null;
  const confirmedEnabled = typeof pluginsCfg?.[plugin.id]?.enabled === 'boolean'
    ? pluginsCfg[plugin.id]!.enabled as boolean : input.enabled;
  // Bump epoch so any in-flight pre-toggle `plugin/list` cannot overwrite the cache with stale enabled state.
  state.epoch += 1;
  for (const entry of state.byCwd.values()) {
    const hit = findPluginInCatalog(entry.catalog, plugin.id);
    if (hit) hit.plugin.enabled = confirmedEnabled;
  }
  return {
    version: userLayer(updated)?.version,
    feature: (updated.config.features as Record<string, unknown> | undefined)?.plugins ?? null,
    enabled: confirmedEnabled,
  };
}

/**
 * Claude Code's plugins and marketplaces via its own CLI commands (code.claude.com `docs/en/plugins/cli-reference`): the list
 * by `claude plugin list --json --available` (installed, with `enabled` and `scope`, and what the marketplaces offer)
 * with `claude plugin marketplace list --json`; install, uninstall, enable and disable by `claude plugin <action> <id>
 * --json`, and a marketplace added, updated or removed by `claude plugin marketplace <action> --json`, each answering one
 * JSON object on its last line (`command`, `outcome`, `message`). A plugin whose marketplace runs a command to install it
 * is refused without a terminal and its command shown (`shownCommand`), which the page shows the person before the
 * install is asked again with `--accept-command <sha256>`, as that page says. In the folder of the chosen project, so that
 * its project scope is read; with the environment Poly starts every CLI with.
 */
interface ClaudeInstalled { id: string; version?: string; scope?: string; enabled?: boolean; errors?: string[] }
interface ClaudeAvailable { pluginId: string; name: string; marketplaceName: string; description?: string; version?: string; installCount?: number }
interface ClaudeMarketplace { name: string; source?: string; repo?: string; url?: string; path?: string; installLocation?: string }
const safeDir = (cwd: string): string => {
  try { return fs.statSync(cwd).isDirectory() ? cwd : os.homedir(); } catch { return os.homedir(); }
};
const runCli = async (bin: string, cwd: string, args: string[]): Promise<{ status: number; stdout: string; stderr: string }> => {
  const { spawn } = await import('node:child_process');
  return new Promise(resolve => {
    const child = spawn(bin, args, { cwd: safeDir(cwd), env: withBinaryPath(bin, { ...process.env }), stdio: ['ignore', 'pipe', 'pipe'], shell: false });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const timer = setTimeout(() => child.kill('SIGTERM'), 120_000);
    child.on('error', error => { clearTimeout(timer); resolve({ status: -1, stdout, stderr: error.message }); });
    child.on('close', code => { clearTimeout(timer); resolve({ status: code ?? -1, stdout, stderr }); });
  });
};
// The whole output read as JSON, else its last line, which is where a `--json` result stands.
const jsonOf = (text: string): unknown => {
  try { return JSON.parse(text); } catch { /* A line before it. */ }
  const last = text.trim().split('\n').at(-1) ?? '';
  try { return JSON.parse(last); } catch { return null; }
};
const word = (value: unknown, what: string): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > 1000 || value.startsWith('-') || /[\r\n\0]/.test(value)) throw new PolyError('invalid', `Choose ${what}.`);
  return value.trim();
};
export async function claudePlugins(bin: string | null, cwd: string, input: IntegrationInput & { accept?: string }): Promise<unknown> {
  if (!bin) throw new PolyError('not-installed', 'Claude Code is not installed.');
  if (input.action === 'list') {
    const [plugins, markets] = await Promise.all([runCli(bin, cwd, ['plugin', 'list', '--json', '--available']), runCli(bin, cwd, ['plugin', 'marketplace', 'list', '--json'])]);
    const read = jsonOf(plugins.stdout) as { installed?: ClaudeInstalled[]; available?: ClaudeAvailable[] } | ClaudeInstalled[] | null;
    if (plugins.status !== 0 || !read) throw new PolyError('unavailable', (plugins.stderr || plugins.stdout).trim().slice(-2000) || 'Claude Code did not list its plugins.');
    const installed = Array.isArray(read) ? read : read.installed ?? [];
    const available = Array.isArray(read) ? [] : read.available ?? [];
    const configured = (jsonOf(markets.stdout) as ClaudeMarketplace[] | null) ?? [];
    // A plugin's marketplace is the part of its id after "@" (`builtin`, `inline`, `synced` and `skills-dir` among them).
    const names = [...new Set([...configured.map(market => market.name), ...installed.map(plugin => plugin.id.slice(plugin.id.lastIndexOf('@') + 1)), ...available.map(plugin => plugin.marketplaceName)])];
    return {
      marketplaces: names.map(name => {
        const market = configured.find(item => item.name === name);
        return {
          name, path: market ? market.path ?? market.installLocation ?? null : null, configured: Boolean(market),
          source: market ? market.repo ?? market.url ?? market.path ?? market.source ?? null : null,
          plugins: [
            ...installed.filter(plugin => plugin.id.slice(plugin.id.lastIndexOf('@') + 1) === name).map(plugin => ({
              id: plugin.id, name: plugin.id.slice(0, plugin.id.lastIndexOf('@')), installed: true, enabled: plugin.enabled === true, scope: plugin.scope ?? null,
              availability: 'AVAILABLE', installPolicy: 'AVAILABLE', source: { type: 'claude' }, interface: { shortDescription: plugin.errors?.length ? plugin.errors.join(' ') : '' },
            })),
            ...available.filter(plugin => plugin.marketplaceName === name && !installed.some(item => item.id === plugin.pluginId)).map(plugin => ({
              id: plugin.pluginId, name: plugin.name, installed: false, enabled: false, scope: null,
              availability: 'AVAILABLE', installPolicy: 'AVAILABLE', source: { type: 'claude' }, interface: { shortDescription: plugin.description ?? '' },
            })),
          ],
        };
      }),
      warnings: markets.status !== 0 ? [(markets.stderr || 'Claude Code did not list its marketplaces.').trim().slice(-500)] : [],
    };
  }
  const scope = ['user', 'project', 'local'].includes(input.scope ?? '') ? ['--scope', input.scope!] : [];
  const args = input.action === 'install' ? ['plugin', 'install', word(input.name, 'a plugin'), ...(typeof input.accept === 'string' && /^[0-9a-f]{64}$/.test(input.accept) ? ['--accept-command', input.accept] : [])]
    // Uninstall looks in the user scope alone unless told (`claude plugin uninstall --help`), so it and the toggle are given
    // the scope the list gave; a plugin of another kind of scope (a built-in) is left to the CLI.
    : input.action === 'remove' ? ['plugin', 'uninstall', word(input.name, 'a plugin'), ...scope]
    : input.action === 'toggle' ? ['plugin', input.enabled === true ? 'enable' : 'disable', word(input.name, 'a plugin'), ...scope]
    : input.action === 'marketplace-add' ? ['plugin', 'marketplace', 'add', word(input.name, 'the marketplace source')]
    : input.action === 'marketplace-remove' ? ['plugin', 'marketplace', 'remove', word(input.name, 'a marketplace')]
    : input.action === 'marketplace-upgrade' ? ['plugin', 'marketplace', 'update', word(input.name, 'a marketplace')]
    : null;
  if (!args) throw new PolyError('invalid', 'Choose a plugin or a marketplace action.');
  const ran = await runCli(bin, cwd, [...args, '--json']);
  const result = jsonOf(ran.stdout) as { outcome?: string; message?: string; shownCommand?: { command?: string; sha256?: string }; alreadyInGoalState?: boolean } | null;
  if (result?.outcome === 'ok' || result?.alreadyInGoalState) return { message: result.message ?? '' };
  if (result?.shownCommand?.sha256) return { shownCommand: { command: result.shownCommand.command ?? '', sha256: result.shownCommand.sha256 }, message: result.message ?? '' };
  throw new PolyError('unavailable', result?.message || (ran.stderr || ran.stdout).trim().slice(-2000) || 'Claude Code refused.');
}

/**
 * Antigravity CLI's plugins through `agy plugin {list --json, install, uninstall, enable, disable}`,
 * normalized into the same `{ marketplaces, warnings }` shape Settings › Plugins renders for Codex and Claude Code.
 */
interface AgyPluginEntry {
  id?: string;
  dir?: string;
  name?: string;
  displayName?: string;
  description?: string;
  shortDescription?: string;
  version?: string;
  enabled?: boolean;
  disabled?: boolean;
  installed?: boolean;
  path?: string;
  scope?: string;
  isGlobal?: boolean;
  builtin?: boolean;
  marketplace?: string;
  marketplaceName?: string;
  source?: string | { type?: string; path?: string; url?: string; repo?: string };
}

export async function antigravityPlugins(bin: string | null, cwd: string, input: IntegrationInput): Promise<unknown> {
  if (!bin) throw new PolyError('not-installed', 'Antigravity is not installed.');
  if (input.action === 'list') {
    const ran = await runCli(bin, cwd, ['plugin', 'list', '--json']);
    const read = jsonOf(ran.stdout) as AgyPluginEntry[] | { plugins?: AgyPluginEntry[]; installed?: AgyPluginEntry[] } | null;
    if (ran.status !== 0 || !read) {
      throw new PolyError('unavailable', (ran.stderr || ran.stdout).trim().slice(-2000) || 'Antigravity did not list its plugins.');
    }
    const entries = Array.isArray(read) ? read : read.plugins ?? read.installed ?? [];
    const grouped = new Map<string, {
      id: string; name: string; installed: boolean; enabled: boolean; scope: string | null;
      availability: string; installPolicy: string; source: { type: string; path?: string };
      interface: { displayName?: string; shortDescription?: string };
    }[]>();
    for (const raw of entries) {
      if (!raw || typeof raw !== 'object') continue;
      const dirName = typeof raw.dir === 'string' && raw.dir.trim() ? raw.dir.trim()
        : typeof raw.path === 'string' && raw.path.trim() ? path.basename(raw.path.trim()) : '';
      const id = (typeof raw.id === 'string' && raw.id.trim()) || dirName || (typeof raw.name === 'string' ? raw.name.trim() : '');
      if (!id) continue;
      const name = (typeof raw.name === 'string' && raw.name.trim()) || dirName || id;
      const displayName = (typeof raw.displayName === 'string' && raw.displayName.trim()) || name;
      const shortDescription = (typeof raw.shortDescription === 'string' && raw.shortDescription) || (typeof raw.description === 'string' ? raw.description : '');
      const isBuiltin = raw.builtin === true || (typeof raw.path === 'string' && raw.path.includes('/builtin/plugins/'));
      const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : raw.disabled === true ? false : true;
      const installed = raw.installed !== false;
      const scope = typeof raw.scope === 'string' && raw.scope ? raw.scope : isBuiltin ? 'builtin' : raw.isGlobal === false ? 'project' : 'user';
      const marketName = (typeof raw.marketplaceName === 'string' && raw.marketplaceName.trim())
        || (typeof raw.marketplace === 'string' && raw.marketplace.trim())
        || (isBuiltin ? 'Built-in' : 'Installed');
      const sourceObj = raw.source && typeof raw.source === 'object'
        ? { type: typeof raw.source.type === 'string' ? raw.source.type : 'antigravity', ...(typeof raw.source.path === 'string' ? { path: raw.source.path } : {}) }
        : { type: 'antigravity', ...(typeof raw.path === 'string' ? { path: raw.path } : {}) };
      const list = grouped.get(marketName) ?? [];
      list.push({
        id, name, installed, enabled, scope,
        availability: 'AVAILABLE', installPolicy: 'AVAILABLE',
        source: sourceObj,
        interface: { displayName, shortDescription },
      });
      grouped.set(marketName, list);
    }
    return {
      marketplaces: [...grouped.entries()].map(([name, list]) => ({
        name, path: null, configured: false, source: null, plugins: list,
      })),
      warnings: [],
    };
  }
  const args = input.action === 'install' ? ['plugin', 'install', word(input.name, 'a plugin')]
    : input.action === 'remove' ? ['plugin', 'uninstall', word(input.name, 'a plugin')]
    : input.action === 'toggle' ? (() => {
      if (typeof input.enabled !== 'boolean') throw new PolyError('invalid', 'Choose Enable or Disable.');
      return ['plugin', input.enabled ? 'enable' : 'disable', word(input.name, 'a plugin')];
    })()
    : null;
  if (!args) throw new PolyError('invalid', 'Choose Install, Uninstall, Enable, or Disable.');
  const ran = await runCli(bin, cwd, args);
  if (ran.status !== 0) {
    throw new PolyError('unavailable', (ran.stderr || ran.stdout).trim().slice(-2000) || 'Antigravity refused.');
  }
  return { message: (ran.stdout || '').trim() };
}
