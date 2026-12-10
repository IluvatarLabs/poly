// Settings persistence, validation, agent/program discovery, native Codex config,
// 3-harness integrations (MCP, Plugins, Customize, Permissions, CUA), and SITREP reads.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findCommand, resolveBinary, setPrograms } from '../binaries.ts';
import {
  AGENTS, PolyError, type Agent, type AgentInfo, type AgentSelector, type ChatSession, type ChatSitrep, type Connection, type CustomAgent,
  type HostAgent, type NativeConfigAction, type NativeConfigResult, type ServerAuth, type Settings, type SettingsAnswer,
  type SettingsPatch, type SitrepStatus, type SitrepTrace, type Tag,
} from '../contract.ts';
import { hostAgents } from '../final-machines/agents.ts';
import { discoverHosts } from '../final-machines/discovery.ts';
import { claudeJsonFile } from '../final-machines/mcp.ts';
import type { IntegrationInput } from '../final-machines/integrations.ts';
import { keyText, ProviderKeys } from '../final-machines/keys.ts';
import { claudeKeyHeld, claudeProviderChanges, type ClaudeProviderChoice } from '../final-machines/permissions.ts';
import { askedFields, chosen, filled, gatewayGroup, keyGroup } from '../final-machines/provider-catalogue.ts';
import { readJson, writeJson } from '../log.ts';
import { acpModels, forgetAcpSettings, remember, rememberedOf, type RememberedSettings } from '../acp-settings.ts';
import { agentInfos, invalidateAgentProbes } from '../providers.ts';
import { refusedPaths } from '../../server/explorer.ts';
import { NAMES } from '../turn.ts';
import {
  DEFAULT_SETTINGS, EFFORTS, TAG_COLORS, invalid, isDirectory, isNative, primaryOf,
  type ChatEntry, type EngineSettings, type StoredProject,
} from './engine-types.ts';
import { codexSaved, providerKey } from './log-derive.ts';
import { ReaderPool, type DiskCacheOptions } from './reader-pool.ts';

/** The fields of `settings.json` that may be shared across machines. */
export const sentFields = (settings: Settings): SettingsPatch => ({
  forcePush: settings.forcePush === true,
  order: [...settings.order], atLimit: settings.atLimit, agents: settings.agents.map(agent => ({ ...agent, args: [...agent.args] })),
  start: { ...settings.start }, hidden: [...settings.hidden], hiddenModels: structuredClone(settings.hiddenModels),
  tags: settings.tags.map(tag => ({ ...tag })),
  upstreamRefresh: settings.upstreamRefresh,
  autoDeleteWorktrees: settings.autoDeleteWorktrees, worktreesToKeep: settings.worktreesToKeep, agentDefaults: structuredClone(settings.agentDefaults),
  deleteAgentHistory: settings.deleteAgentHistory === true,
});

/** Validates `settings.json`; with `known`, also checks that `order` only names runnable agents. */
export function checkSettings(settings: Settings, known: Set<Agent> | null): void {
  const { order, atLimit, keepAwake, agents } = settings;
  if (!Array.isArray(agents) || !agents.every(agent => agent && typeof agent.id === 'string' && agent.id.trim() && agent.id.length <= 100 && !isNative(agent.id)
    && typeof agent.name === 'string' && agent.name.trim() && agent.name.length <= 200 && typeof agent.command === 'string' && agent.command.trim()
    && agent.command.length <= 1000 && Array.isArray(agent.args) && agent.args.every(arg => typeof arg === 'string' && arg.length <= 1000))
    || new Set(agents.map(agent => agent.id)).size !== agents.length) {
    throw invalid('An added agent has its own id, a name, a command and its arguments.');
  }
  if (!Array.isArray(order) || !order.length || new Set(order).size !== order.length || !order.every(agent => typeof agent === 'string' && (!known || known.has(agent)))) {
    throw invalid('The order lists each agent at most once, and at least one.');
  }
  if (!['ask', 'switch', 'stop'].includes(atLimit)) throw invalid('At a limit, choose ask, switch or stop.');
  if (typeof keepAwake !== 'boolean') throw invalid('Keep the Mac awake is on or off.');
  const { start, programs, hidden, hiddenModels, tags, connections } = settings;
  const plain = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  const names = (value: unknown, most: number, length: number) => Array.isArray(value) && value.length <= most
    && value.every(item => typeof item === 'string' && item && item.length <= length) && new Set(value).size === value.length;
  // An ACP agent's picks among its selectors by id, as a chat's (`log-derive.ts` `checkSelection`), its effort among them.
  const picks = (value: unknown) => value === undefined || (plain(value) && Object.keys(value).length <= 50
    && Object.entries(value).every(([id, chosen]) => id.length <= 200 && typeof chosen === 'string' && chosen.length <= 1000));
  if (!plain(start) || typeof start.agent !== 'string' || !start.agent || start.agent.length > 100
    || (start.model !== null && (typeof start.model !== 'string' || !start.model.trim() || start.model.length > 200))
    || (start.effort !== null && !EFFORTS.includes(start.effort as string)) || !picks(start.options)) {
    throw invalid('New chats start with an agent, its model or its own, and an effort or its own.');
  }
  if (!plain(programs) || !Object.entries(programs).every(([agent, file]) => agent.length <= 100 && typeof file === 'string' && file && file.length <= 1000)) {
    throw invalid('Name each agent\'s program by the agent\'s id.');
  }
  if (!names(hidden, 100, 100)) throw invalid('The agents left out of the menus are a list of agents.');
  if (!plain(hiddenModels) || !Object.values(hiddenModels).every(models => names(models, 1000, 200))) throw invalid('The models left out of the menu are each agent\'s list of models.');
  if (!Array.isArray(tags) || tags.length > 200 || new Set(tags.map(tag => tag?.id)).size !== tags.length || !tags.every(tag => plain(tag)
    && typeof tag.id === 'string' && /^[\w-]{1,100}$/.test(tag.id) && typeof tag.name === 'string' && tag.name.trim() && tag.name.length <= 100
    && TAG_COLORS.includes(tag.color))) {
    throw invalid('A tag has a name of 1 to 100 characters and one of the eight colours.');
  }
  if (!Array.isArray(connections) || new Set(connections.map(item => item?.id)).size !== connections.length || !connections.every(item => plain(item)
    && typeof item.id === 'string' && item.id && typeof item.host === 'string' && item.host && typeof item.name === 'string' && typeof item.on === 'boolean')) {
    throw invalid('A connection has an id, a host, a name, and is on or off.');
  }
  const { autoDeleteWorktrees, worktreesToKeep, agentDefaults } = settings;
  if (typeof autoDeleteWorktrees !== 'boolean') throw invalid('Automatically delete old worktrees is on or off.');
  if (!Number.isSafeInteger(worktreesToKeep) || worktreesToKeep < 1) throw invalid('Worktrees to keep is a whole number of 1 or more.');
  if (!plain(agentDefaults) || !Object.entries(agentDefaults).every(([agent, own]) => agent.length <= 100 && plain(own)
    && (own.model === null || (typeof own.model === 'string' && own.model.trim() && own.model.length <= 200))
    && (own.effort === null || EFFORTS.includes(own.effort as string)) && picks(own.options))) {
    throw invalid('An agent\'s default is its model or its own, an effort or its own, and its other choices by id.');
  }
  if (typeof settings.worktreeRoot !== 'string' || settings.worktreeRoot.length > 1000) throw invalid('The worktree root is a folder\'s path, or empty for the default.');
  if (settings.deleteAgentHistory !== undefined && typeof settings.deleteAgentHistory !== 'boolean') throw invalid('Delete agent history with a chat is on or off.');
  const provider = settings.provider;
  if (provider !== undefined && (!plain(provider)
    || (provider.claude !== undefined && (!plain(provider.claude) || !['account', 'bedrock', 'vertex', 'gateway'].includes(provider.claude.kind as string)
      || (provider.claude.kind === 'gateway' && (typeof provider.claude.baseUrl !== 'string' || !/^https?:\/\/[^\s/]+\S*$/.test(provider.claude.baseUrl) || provider.claude.baseUrl.length > 1000))
      || (provider.claude.kind !== 'gateway' && provider.claude.baseUrl !== undefined)))
    || (provider.codex !== undefined && (!plain(provider.codex) || typeof provider.codex.modelProvider !== 'string' || !/^[\w.-]{1,100}$/.test(provider.codex.modelProvider))))) {
    throw invalid("A provider is Claude Code's account, Bedrock, Vertex or a gateway at an http or https address, and Codex's by an id its config defines.");
  }
  const sitrep = settings.sitrep;
  if (sitrep !== undefined && (!plain(sitrep) || typeof sitrep.on !== 'boolean' || typeof sitrep.url !== 'string' || sitrep.url.length > 1000
    || (sitrep.url !== '' && !/^https?:\/\/[^\s/]+/.test(sitrep.url)))) {
    throw invalid('SITREP is on or off, at an http or https address.');
  }
}

/** Claude Code's global config, read whole; refused, never taken as empty, where it is there and is not a JSON object. */
function claudeGlobal(): Record<string, unknown> {
  let text: string;
  try { text = fs.readFileSync(claudeJsonFile(), 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${claudeJsonFile()} is not a JSON object.`);
  return value as Record<string, unknown>;
}

/** A file's stamp, its inode, size and time, by `stat` alone; null where it is not there. */
function claudeStamp(file: string): string | null {
  try {
    const stat = fs.statSync(file);
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** How long a change waits for Claude Code's lock on its global config, and when proper-lockfile takes a lock as stale. */
const CLAUDE_LOCK_MS = 2000;
const CLAUDE_LOCK_STALE_MS = 10_000;
const STALE_TMP_MS = 5 * 60_000;
const PRUNE_INTERVAL_MS = 30 * 60_000;

interface PluginListPayload {
  marketplaces: {
    name: string;
    path?: string | null;
    plugins: { id: string; enabled: boolean; [key: string]: unknown }[];
    [key: string]: unknown;
  }[] | null;
  feature?: boolean | null;
  version?: string;
  warnings?: string[];
  [key: string]: unknown;
}

function isValidPluginList(value: unknown): value is PluginListPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as { marketplaces?: unknown };
  if (!Array.isArray(candidate.marketplaces)) return false;
  return candidate.marketplaces.every(market =>
    Boolean(market) && typeof market === 'object' && !Array.isArray(market)
    && typeof (market as { name?: unknown }).name === 'string'
    && Array.isArray((market as { plugins?: unknown }).plugins),
  );
}

function patchCodexPluginCatalog(
  cached: PluginListPayload,
  input: IntegrationInput,
  result: unknown,
): PluginListPayload {
  const answer = result && typeof result === 'object' && !Array.isArray(result)
    ? result as { version?: unknown; feature?: unknown; enabled?: unknown } : {};
  let marketplaces = cached.marketplaces;
  if (input.action === 'toggle' && typeof input.name === 'string' && Array.isArray(cached.marketplaces)) {
    const nextEnabled = typeof answer.enabled === 'boolean' ? answer.enabled : input.enabled === true;
    marketplaces = cached.marketplaces.map(market => {
      const idx = market.plugins.findIndex(plugin => plugin.id === input.name);
      if (idx < 0) return market;
      const plugins = market.plugins.slice();
      plugins[idx] = { ...plugins[idx], enabled: nextEnabled };
      return { ...market, plugins };
    });
  }
  return {
    ...cached,
    marketplaces,
    ...(answer.version !== undefined ? { version: answer.version as string } : {}),
    ...(answer.feature !== undefined ? { feature: answer.feature as boolean | null } : {}),
  };
}

/**
 * Claude Code's lock on its global config taken, as Claude Code takes it to change one key (`saveGlobalConfig`, 2.1.337,
 * which has no command for it): the folder `<file>.lock` made by `mkdir` (proper-lockfile's, stale after 10 s), tried every
 * 25 ms for up to 2 s while Claude Code holds it, the engine taking other requests meanwhile. Its release.
 */
async function claudeLock(): Promise<() => void> {
  const lock = `${claudeJsonFile()}.lock`;
  for (const until = Date.now() + CLAUDE_LOCK_MS; ;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      let held: number;
      try { held = Date.now() - fs.statSync(lock).mtimeMs; } catch { continue; }
      if (held > CLAUDE_LOCK_STALE_MS) {
        fs.rmSync(lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > until) throw new PolyError('unavailable', 'Claude Code is saving its settings. Try again in a moment.');
      await new Promise(done => setTimeout(done, 25));
    }
  }
  return () => {
    try { fs.rmdirSync(lock); } catch (error) { console.error(`Poly could not release Claude Code's lock ${lock}:`, (error as Error).message); }
  };
}

/**
 * One key of Claude Code's global config changed under its lock (`claudeLock`, held by the caller): the file is read
 * again and replaced whole at its real path, 0600, so a write of Claude Code's own is kept and a symlink stays one.
 */
function setClaudeGlobal(key: string, value: unknown): void {
  const file = claudeJsonFile();
  let real = file;
  try { real = fs.realpathSync(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  writeJson(real, { ...claudeGlobal(), [key]: value });
}

export interface SettingsHost {
  reader: ReaderPool;
  folderAt: (given: unknown) => string;
  project: (id: string) => StoredProject;
  entries: Map<string, ChatEntry>;
  cwd: (entry: ChatEntry) => string;
  checkCheckout: (chatId: string, folder?: string, restoring?: boolean) => void;
  writeIn: <T>(chatId: string | null, write: () => Promise<T> | T) => Promise<T>;
  touched: (entry: ChatEntry) => void;
  chatSessions: (chatId: string) => ChatSession[];
  onAwake: () => void;
  onIndex: () => void;
  onWorktreeSettingsChanged: () => void;
}

export class SettingsService {
  private readonly root: string;
  private readonly settingsFile: string;
  private currentValue: Settings;
  private infosValue: AgentInfo[];
  private host: SettingsHost | null = null;
  /** `claudeChrome` as Claude Code's global config held it at its stamp (`claudeStamp`): read again only once it changes. */
  private chromeRead: { stamp: string; on: boolean } | null = null;
  /** Timestamp of the last best-effort expired plugin disk cache prune. */
  private lastCachePrune = 0;

  /** A provider's several keys, kept in the data folder (`final-machines/keys.ts`); Codex's written by its own API. */
  readonly keys: ProviderKeys;

  constructor(root: string, settingsFile: string) {
    this.root = root;
    this.settingsFile = settingsFile;
    this.keys = new ProviderKeys(root, (provider, listed, key) => this.host!.reader.read('codexKey', provider, listed, key, this.program('codex')));
    const saved = readJson(this.settingsFile) ?? {};
    if (typeof saved !== 'object' || Array.isArray(saved)) throw new Error(`Poly could not read ${this.settingsFile}: it is not an object.`);
    const own = saved as Partial<Settings>;
    this.currentValue = { ...DEFAULT_SETTINGS, ...own, start: own.start ?? { agent: (own.order ?? DEFAULT_SETTINGS.order)[0], model: null, effort: null } };
    checkSettings(this.currentValue, null);
    setPrograms(this.currentValue.programs);
    this.infosValue = agentInfos(this.currentValue.agents);
    // Drop removed built-in harnesses (e.g. deprecated Gemini CLI) from persisted order/start so old settings files boot cleanly.
    const known = new Set([...AGENTS, ...this.infosValue.filter(info => info.installed || info.custom).map(info => info.id)]);
    const catalog = new Set([...AGENTS, ...this.infosValue.map(info => info.id)]);
    const prunedOrder = this.currentValue.order.filter(agent => known.has(agent));
    const order = prunedOrder.length ? prunedOrder : [...DEFAULT_SETTINGS.order];
    const start = catalog.has(this.currentValue.start.agent) ? this.currentValue.start : { agent: order[0], model: null, effort: null };
    if (prunedOrder.length !== this.currentValue.order.length || start !== this.currentValue.start) {
      this.currentValue = { ...this.currentValue, order, start };
    }
  }

  bind(host: SettingsHost): void {
    this.host = host;
  }

  get current(): Settings {
    return this.currentValue;
  }

  get infos(): AgentInfo[] {
    return this.infosValue;
  }

  saveConnections(connections: Connection[]): void {
    const next = { ...this.currentValue, connections };
    writeJson(this.settingsFile, next);
    this.currentValue = next;
  }

  settings(): SettingsAnswer {
    return { ...structuredClone(this.currentValue), claudeChrome: this.claudeChrome(), worktreeRootDefault: path.join(this.root, 'worktrees') };
  }

  /**
   * Claude in Chrome is Claude Code's own "Enabled by default", `claudeInChromeDefaultEnabled` in its global config,
   * which its `/chrome` writes; Poly keeps no setting of its own for it. Unreadable, it is off. Every Claude turn asks,
   * and the file is half a megabyte, so it is read again only once its stamp changes.
   */
  claudeChrome(): boolean {
    const file = claudeJsonFile();
    let stamp: string | null;
    try { stamp = claudeStamp(file); } catch { return false; }
    if (stamp === null) return false;
    if (this.chromeRead?.stamp === stamp) return this.chromeRead.on;
    let on = false;
    try { on = claudeGlobal().claudeInChromeDefaultEnabled === true; } catch { on = false; }
    this.chromeRead = { stamp, on };
    return on;
  }

  name(agent: Agent): string {
    return NAMES[agent] ?? this.infosValue.find(info => info.id === agent)?.name ?? agent;
  }

  known(agent: Agent): boolean {
    return isNative(agent) || this.infosValue.some(info => info.id === agent && (info.installed || info.custom));
  }

  program(agent: Agent): string | null {
    if (isNative(agent)) return resolveBinary(agent);
    const info = this.infosValue.find(item => item.id === agent);
    if (info?.command) return findCommand(info.command) ?? info.command;
    if (agent === 'antigravity') return findCommand('agy');
    return null;
  }

  agents(): AgentInfo[] {
    this.infosValue = agentInfos(this.currentValue.agents);
    return this.infosValue.map(info => {
      const old = this.oldServers.get(info.id);
      return { ...info, args: [...info.args], ...(old ? { oldServer: { ...old } } : {}) };
    });
  }

  /**
   * Each agent whose last process said it is an OpenCode or Kilo too old to give its local server a password
   * (`src/agent-server.ts`), kept while the engine runs, for its row in Settings › Agents; a later process that does not
   * say so takes it away.
   */
  private readonly oldServers = new Map<Agent, ServerAuth>();
  sawServer(agent: Agent, report: ServerAuth | null): void {
    if (report && !report.on) this.oldServers.set(agent, report);
    else this.oldServers.delete(agent);
  }

  /**
   * Each ACP agent's settings as a real session of it last reported them on this machine (`agent-options.json`,
   * `src/acp-settings.ts` `remember`), kept across restarts: the settings list's last source (`acpModels`), by which the
   * message box and the model menu keep an agent's choices once its process has ended, and before its first chat where
   * nothing else reads them. Written at each report that changes it; one that cannot be read is moved aside, to
   * `agent-options.json.unreadable`, and started again empty.
   */
  private remembered: Record<string, RememberedSettings> | null = null;
  private memory(): Record<string, RememberedSettings> {
    if (this.remembered) return this.remembered;
    const file = path.join(this.root, 'agent-options.json');
    let saved: unknown = null;
    try { saved = readJson(file); } catch (error) {
      console.error('Poly could not read agent-options.json, so it is kept as agent-options.json.unreadable and each agent\'s last reported settings start again:', (error as Error).message);
      try { fs.renameSync(file, `${file}.unreadable`); } catch { /* Left where it is; the next write replaces it. */ }
    }
    // Without a prototype, so that an added agent named "constructor" finds only its own entry; an entry not of the shape
    // `remember` writes is read as absent, and said once (the next report writes it whole again).
    const all = Object.create(null) as Record<string, RememberedSettings>;
    for (const [agent, entry] of Object.entries(saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {})) {
      const kept = rememberedOf(entry);
      if (kept) all[agent] = kept;
      else console.error(`Poly read ${agent}'s entry in agent-options.json as absent: it is not the shape Poly writes.`);
    }
    this.remembered = all;
    return this.remembered;
  }
  sawSelectors(agent: Agent, list: AgentSelector[], opened: boolean): void {
    const all = this.memory();
    const next = remember(all[agent], list, opened);
    const { at: _at, ...was } = all[agent] ?? { at: '' };
    const { at: _now, ...is } = next;
    if (JSON.stringify(was) === JSON.stringify(is)) return;
    all[agent] = next;
    try { writeJson(path.join(this.root, 'agent-options.json'), all); } catch (error) {
      console.error(`Poly could not keep ${this.name(agent)}'s reported settings in agent-options.json:`, (error as Error).message);
    }
  }
  /** An ACP agent's settings list (`GET /api/providers/:agent/models`, `src/acp-settings.ts` `acpModels`). */
  acpModels(agent: Agent, options: { refresh?: boolean; wait?: boolean }): Promise<Record<string, unknown>> {
    const info = this.agents().find(item => item.id === agent);
    if (!info || info.kind !== 'acp') throw new PolyError('not-found', 'No such agent.');
    return acpModels(info, this.memory()[agent], options);
  }

  hostAgents(): Promise<HostAgent[]> {
    return hostAgents(this.agents());
  }

  discoverHosts(): Promise<{ hosts: string[]; warnings: string[] }> {
    return discoverHosts();
  }

  private checkProjectSettings(patch: SettingsPatch): void {
    if (patch.upstreamRefresh !== undefined && typeof patch.upstreamRefresh !== 'boolean') throw invalid('Upstream refresh is on or off.');
    if (patch.projectlessFolder !== undefined && patch.projectlessFolder !== '') {
      const folder = this.host!.folderAt(patch.projectlessFolder);
      if (refusedPaths([folder]).length) throw invalid('Choose a folder outside private and runtime directories.');
    }
  }

  private reviewSettings(patch: SettingsPatch): Pick<Settings, 'forcePush'> {
    if (patch.forcePush !== undefined && typeof patch.forcePush !== 'boolean') throw invalid('Always force push is on or off.');
    return { forcePush: patch.forcePush ?? this.currentValue.forcePush ?? false };
  }

  private rootAt(given: unknown): string {
    if (typeof given !== 'string' || given.length > 1000) throw invalid('The worktree root is a folder\'s path, or empty for the default.');
    const root = given.trim();
    if (!root) return '';
    if (!path.isAbsolute(root)) throw invalid('Give the folder as an absolute path.');
    const refused = () => invalid(`${root} is in a CLI's own session store, which Poly leaves to its CLI.`);
    const cannot = () => invalid(`Poly can't make worktrees in ${root}.`);
    if (refusedPaths([root]).length) throw refused();
    let there = path.resolve(root);
    const rest: string[] = [];
    while (!fs.existsSync(there) && path.dirname(there) !== there) {
      rest.unshift(path.basename(there));
      there = path.dirname(there);
    }
    let leads: string;
    try { leads = path.join(fs.realpathSync(there), ...rest); } catch { throw cannot(); }
    if (refusedPaths([leads]).length) throw refused();
    try {
      fs.mkdirSync(leads, { recursive: true });
      if (!isDirectory(leads)) throw new Error('Not a folder.');
      fs.accessSync(leads, fs.constants.W_OK | fs.constants.X_OK);
    } catch {
      throw cannot();
    }
    return root;
  }

  private pluginDiskCache(agent: string, bin: string | null, cwd: string): DiskCacheOptions {
    const hash = createHash('sha256').update(`${agent}\0${bin ?? ''}\0${cwd}`).digest('hex');
    return {
      file: path.join(this.root, 'cache', `plugins-${hash}.json`),
      ttlMs: ReaderPool.DISK_STALE_MS,
      agent,
      validate: isValidPluginList,
      shouldPersist: isValidPluginList,
    };
  }

  private async pruneExpiredPluginDiskCache(): Promise<void> {
    const now = Date.now();
    if (now - this.lastCachePrune < PRUNE_INTERVAL_MS) return;
    this.lastCachePrune = now;
    const dir = path.join(this.root, 'cache');
    let names: string[];
    try {
      names = await fs.promises.readdir(dir);
    } catch {
      return;
    }
    await Promise.all(names.map(async name => {
      if (!name.startsWith('plugins-')) return;
      const isJson = name.endsWith('.json');
      const isTmp = name.endsWith('.tmp');
      if (!isJson && !isTmp) return;
      const file = path.join(dir, name);
      try {
        const stat = await fs.promises.stat(file);
        const age = now - stat.mtimeMs;
        if ((isJson && age >= ReaderPool.DISK_STALE_MS) || (isTmp && age >= STALE_TMP_MS)) {
          await fs.promises.unlink(file).catch(() => {});
        }
      } catch { /* Gone already. */ }
    }));
  }

  private async clearPluginDiskCache(agent?: string, exceptFile?: string): Promise<void> {
    await this.host?.reader.flushDiskWrites();
    const dir = path.join(this.root, 'cache');
    let names: string[];
    try {
      names = await fs.promises.readdir(dir);
    } catch {
      return;
    }
    const now = Date.now();
    await Promise.all(names.map(async name => {
      if (!name.startsWith('plugins-')) return;
      const file = path.join(dir, name);
      if (name.endsWith('.tmp')) {
        try {
          const stat = await fs.promises.stat(file);
          if (now - stat.mtimeMs >= STALE_TMP_MS) await fs.promises.unlink(file).catch(() => {});
        } catch { /* Gone already. */ }
        return;
      }
      if (!name.endsWith('.json')) return;
      if (exceptFile && file === exceptFile) return;
      if (agent) {
        let match = true;
        let handle: fs.promises.FileHandle | null = null;
        try {
          handle = await fs.promises.open(file, 'r');
          const buf = Buffer.alloc(256);
          const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
          const head = buf.subarray(0, bytesRead).toString('utf8');
          const found = /"agent"\s*:\s*"([^"]+)"/.exec(head);
          if (found) match = found[1] === agent;
        } catch {
          match = true;
        } finally {
          await handle?.close().catch(() => {});
        }
        if (!match) {
          // Prune expired (> 24 h) cache files for other agents opportunistically.
          try {
            const stat = await fs.promises.stat(file);
            if (now - stat.mtimeMs >= ReaderPool.DISK_STALE_MS) await fs.promises.unlink(file).catch(() => {});
          } catch { /* Gone already. */ }
          return;
        }
      }
      await fs.promises.unlink(file).catch(() => {});
    }));
  }

  /**
   * Where Claude in Chrome changes, wait for Claude Code's lock on its global config first, without holding
   * the engine (`claudeLock`); the rest is done in one step under it, as before, so two saves never interleave.
   */
  async setSettings(patch: SettingsPatch): Promise<SettingsAnswer> {
    if (!patch || typeof patch !== 'object') throw invalid('Send an object.');
    const chrome = (patch as SettingsPatch & { claudeChrome?: unknown }).claudeChrome;
    const release = typeof chrome === 'boolean' && chrome !== this.claudeChrome() ? await claudeLock() : null;
    let answer: SettingsAnswer;
    try {
      answer = this.saveSettings(patch, release !== null);
    } finally {
      release?.();
    }
    if (patch.programs !== undefined) await this.clearPluginDiskCache();
    return answer;
  }

  private saveSettings(patch: SettingsPatch, locked: boolean): SettingsAnswer {
    this.checkProjectSettings(patch);
    const given = <K extends keyof SettingsPatch>(field: K) => patch[field] !== undefined;
    if (given('programs') && (typeof patch.programs !== 'object' || patch.programs === null || Array.isArray(patch.programs))) throw invalid('Name each agent\'s program by the agent\'s id.');
    if (given('tags') && !Array.isArray(patch.tags)) throw invalid('The tags are a list.');
    const claudeChrome = (patch as SettingsPatch & { claudeChrome?: unknown }).claudeChrome;
    if (claudeChrome !== undefined && typeof claudeChrome !== 'boolean') throw invalid('Claude in Chrome is on or off.');
    const next: EngineSettings = {
      ...this.currentValue, ...this.reviewSettings(patch),
      order: given('order') ? patch.order as Agent[] : this.currentValue.order,
      atLimit: given('atLimit') ? patch.atLimit as Settings['atLimit'] : this.currentValue.atLimit,
      keepAwake: given('keepAwake') ? patch.keepAwake as boolean : this.currentValue.keepAwake,
      agents: given('agents') ? patch.agents as CustomAgent[] : this.currentValue.agents,
      start: given('start') ? patch.start as Settings['start'] : this.currentValue.start,
      programs: given('programs') ? Object.fromEntries(Object.entries(patch.programs as Record<string, unknown>).filter(([, file]) => file !== '')) as Record<Agent, string> : this.currentValue.programs,
      hidden: given('hidden') ? patch.hidden as Agent[] : this.currentValue.hidden,
      hiddenModels: given('hiddenModels') ? patch.hiddenModels as Settings['hiddenModels'] : this.currentValue.hiddenModels,
      tags: given('tags') ? (patch.tags as unknown[]).map(item => {
        const tag = (item && typeof item === 'object' ? item : {}) as Partial<Tag>;
        return { id: tag.id === undefined ? randomUUID() : tag.id, name: typeof tag.name === 'string' ? tag.name.trim() : tag.name, color: tag.color } as Tag;
      }) : this.currentValue.tags,
      connections: this.currentValue.connections,
      autoDeleteWorktrees: given('autoDeleteWorktrees') ? patch.autoDeleteWorktrees as boolean : this.currentValue.autoDeleteWorktrees,
      worktreesToKeep: given('worktreesToKeep') ? patch.worktreesToKeep as number : this.currentValue.worktreesToKeep,
      agentDefaults: given('agentDefaults') ? patch.agentDefaults as Settings['agentDefaults'] : this.currentValue.agentDefaults,
      worktreeRoot: given('worktreeRoot') ? this.rootAt(patch.worktreeRoot) : this.currentValue.worktreeRoot,
      upstreamRefresh: patch.upstreamRefresh ?? this.currentValue.upstreamRefresh ?? false,
      projectlessFolder: patch.projectlessFolder ?? this.currentValue.projectlessFolder ?? '',
      ...(given('deleteAgentHistory') ? { deleteAgentHistory: patch.deleteAgentHistory } : {}),
      ...(given('provider') ? { provider: patch.provider } : {}),
      ...(given('sitrep') ? { sitrep: patch.sitrep && typeof patch.sitrep === 'object' ? { on: patch.sitrep.on, url: typeof patch.sitrep.url === 'string' ? patch.sitrep.url.trim() : patch.sitrep.url } : patch.sitrep } : {}),
    };
    delete next.claudeChrome;
    checkSettings(next, null);
    if (given('programs')) for (const file of Object.values(next.programs)) if (findCommand(file) === null) throw invalid(`No program runs at ${file}`);
    setPrograms(next.programs);
    let infos: AgentInfo[];
    try {
      infos = agentInfos(next.agents);
      const known = new Set([...AGENTS, ...infos.filter(info => info.installed || info.custom).map(info => info.id)]);
      const catalog = new Set([...AGENTS, ...infos.map(info => info.id)]);
      next.order = next.order.filter(agent => known.has(agent));
      if (!next.order.length) next.order = [...DEFAULT_SETTINGS.order];
      if (!given('start') && (!catalog.has(next.start.agent) || (!known.has(next.start.agent) && this.known(next.start.agent))) && next.order.length) {
        next.start = { agent: next.order[0], model: null, effort: null };
      }
      checkSettings(next, known);
      writeJson(this.settingsFile, next);
    } catch (error) {
      setPrograms(this.currentValue.programs);
      throw error;
    }
    // Written where Claude Code keeps it, as its `/chrome` "Enabled by default" writes it, the rest of the file kept,
    // under Claude Code's lock (`setSettings`).
    if (claudeChrome !== undefined && claudeChrome !== this.claudeChrome()) {
      if (!locked) throw new PolyError('unavailable', 'Claude Code is saving its settings. Try again in a moment.');
      setClaudeGlobal('claudeInChromeDefaultEnabled', claudeChrome);
    }
    const before = this.currentValue;
    this.currentValue = structuredClone(next);
    this.infosValue = infos;
    const host = this.host!;
    // An added agent changed or removed is read again at its next ask (`src/acp-settings.ts`), the others' readings kept.
    if (given('agents') && !given('programs')) {
      const now = new Map(next.agents.map(agent => [agent.id, JSON.stringify(agent)]));
      for (const agent of before.agents) if (now.get(agent.id) !== JSON.stringify(agent)) forgetAcpSettings(agent.id);
    }
    if (given('programs')) {
      invalidateAgentProbes();
      forgetAcpSettings();
      host.reader.invalidateReadCache();
      host.reader.retireIfIdle();
    }
    host.onAwake();
    host.onIndex();
    if (next.autoDeleteWorktrees !== before.autoDeleteWorktrees || next.worktreesToKeep !== before.worktreesToKeep) {
      host.onWorktreeSettingsChanged();
    }
    return this.settings();
  }

  async nativeConfig(cwd = os.homedir(), action?: NativeConfigAction): Promise<NativeConfigResult> {
    const host = this.host!;
    // A maker saved by name against the keys Poly keeps for it (`keys.ts` `saving`), its entry its plan's, at the address
    // its fields fill in where it asks any (`keyGroup`): a key typed is the table's key, kept with them once the table is
    // written. The offer after Claude Code's Save (`keysFrom`) takes the maker's key here, for the plan
    // that offer pairs with Claude Code's alone, so no key passes through the page a second time; and, as with any Save,
    // re-checks the list once the table is written. A Save that succeeded and changed the provider's table
    // (`providerKey`, read before the write and after it, before `after`, whose `tidy` is a key rotation) is counted
    // (`log-derive.ts` `codexSaved`): a Codex process on that provider then ends at its next turn, holding work or not,
    // even when the Save changed only the key (which would otherwise look in the file like a rotation).
    const named = action?.operation === 'write' && action.provider?.operation === 'named' ? action.provider : null;
    let given = action;
    let after: (() => Promise<void>) | null = null;
    let table: { id: string; before: string } | null = null;
    if (named) {
      const { maker, option } = chosen('codex', named.maker, named.option);
      table = { id: option.provider.id, before: providerKey({ provider: 'codex', modelProvider: option.provider.id }) };
      if (named.keysFrom === 'claude') {
        const offer = this.keys.keyFor(maker.id, option.id);
        if (!offer) throw new PolyError('invalid', `Enter your ${maker.name} API key.`);
        given = { ...action!, provider: { ...named, key: offer.key, keysFrom: undefined } };
        after = offer.after;
      } else {
        let typed: string | null | undefined;
        let address: string | undefined;
        // A key that is no one line, or fields the Save refuses, are refused by the Save itself, in its own words
        // (`importer.ts` `makerEdits`).
        try { typed = keyText(named.key); address = filled(option.provider.base_url, askedFields(option, named.fields)); } catch { typed = undefined; }
        if (typed !== undefined && address !== undefined) {
          const plan = this.keys.saving('codex', keyGroup(maker.id, option, address), typed, { provider: option.provider.id });
          after = plan.after;
          if (plan.after || plan.key !== typed) given = { ...action!, provider: { ...named, key: plan.key ?? '' } };
        }
      }
    }
    const result = await host.reader.read('nativeConfig', cwd, given, this.program('codex'));
    if (result.saved) {
      if (table && providerKey({ provider: 'codex', modelProvider: table.id }) !== table.before) codexSaved(table.id);
      await after?.();
      host.reader.invalidateReadCache('integrations:');
      await this.clearPluginDiskCache();
      (await import('../providers.ts')).invalidateCodexModels();
    }
    return result;
  }

  /**
   * A Claude Code provider's Save, and its check, against the keys Poly keeps for its entry (`keys.ts` `saving`): a maker
   * by name, or the user's own gateway, whose keys are kept by its address (`gatewayGroup`). `after` keeps a typed key
   * and re-reads the list once the settings are written. The check never warns about losing a key Poly already stores,
   * since each provider's saved keys persist when switching away and back.
   */
  private claudeSaving(choice: ClaudeProviderChoice): { choice: ClaudeProviderChoice; after: (() => Promise<void>) | null } {
    if (!choice || typeof choice !== 'object' || (choice.kind !== 'named' && choice.kind !== 'gateway')) return { choice, after: null };
    // An address the Save itself refuses is refused there, in its own words (`planClaudeProvider`).
    if (choice.kind === 'gateway' && (typeof choice.baseUrl !== 'string' || !choice.baseUrl.trim())) return { choice, after: null };
    let group: string;
    let typed: string | null;
    // A key that is no one line, or fields the Save refuses, are refused by the Save itself, in its own words (`planClaudeProvider`).
    try {
      typed = keyText(choice.key);
      if (choice.kind === 'gateway') group = gatewayGroup(choice.baseUrl!);
      else {
        const { maker, option } = chosen('claude', choice.maker, choice.option);
        group = keyGroup(maker.id, option, filled(option.env.ANTHROPIC_BASE_URL, askedFields(option, choice.fields)));
      }
    } catch { return { choice, after: null }; }
    const plan = this.keys.saving('claude', group, typed);
    return { choice: plan.after || plan.key !== typed ? { ...choice, key: plan.key } : choice, after: plan.after };
  }

  async integrations(input: IntegrationInput, projectId?: string, options?: { fresh?: boolean }): Promise<unknown> {
    if (!input || typeof input !== 'object') throw invalid('Choose an integration action.');
    const host = this.host!;
    const project = projectId ? host.project(projectId) : null;
    const cwd = project ? primaryOf(project) : os.homedir();
    const agent = input.agent ?? 'codex';
    // What a Claude Code provider's Save would replace or take out (`permissions.ts` `claudeProviderChanges`): one file read
    // here, in the engine, so that it never waits behind the reader child's other reads (Settings' model lists).
    if (input.kind === 'provider' && agent === 'claude' && input.action === 'check') {
      const changes = claudeProviderChanges(this.claudeSaving(input.choice as ClaudeProviderChoice).choice);
      // The outgoing provider's key is no loss where Poly keeps it among that provider's keys.
      return changes.key && this.keys.keeps(claudeKeyHeld()?.key ?? null) ? { ...changes, key: null } : changes;
    }
    // A Save against the keys Poly keeps (`claudeSaving`): the settings written with the key in use, then a key typed kept.
    let after: (() => Promise<void>) | null = null;
    if (input.kind === 'provider' && agent === 'claude' && input.action === 'write') {
      const saving = this.claudeSaving(input.choice as ClaudeProviderChoice);
      input = { ...input, choice: saving.choice };
      after = saving.after;
    }
    const mutates = !['list', 'read', 'reveal', 'enabled'].includes(input.action);
    const entry = mutates ? [...host.entries.values()].find(item => host.cwd(item) === cwd || item.project === cwd) : null;
    if (entry) host.checkCheckout(entry.id, cwd);
    const programs = { codex: this.program('codex'), claude: this.program('claude'), antigravity: this.program('antigravity') };
    const agentBin = agent === 'claude' ? programs.claude : agent === 'antigravity' ? programs.antigravity : programs.codex;
    const fresh = options?.fresh === true;
    const cacheable = (input.kind === 'plugins' || input.kind === 'mcp') && input.action === 'list';
    const cacheKey = cacheable ? `integrations:${input.kind}:${agent}:${cwd}` : null;
    // Only `toggle` preserves marketplace membership and can safely patch the cached catalog; `feature` changes whether
    // Codex returns marketplaces at all (`[]` vs populated) and must invalidate and reload live.
    const isCodexPluginPatch = input.kind === 'plugins' && agent === 'codex' && input.action === 'toggle';
    const pluginDisk = input.kind === 'plugins' ? this.pluginDiskCache(agent, agentBin, cwd) : undefined;
    if (input.kind === 'plugins' && input.action === 'list') void this.pruneExpiredPluginDiskCache().catch(() => {});

    if (mutates && !isCodexPluginPatch) {
      if (input.kind === 'plugins') {
        host.reader.invalidateReadCache(`integrations:plugins:${agent}:`);
        await this.clearPluginDiskCache(agent);
      } else if (input.kind === 'mcp') {
        host.reader.invalidateReadCache(`integrations:mcp:${agent}:`);
      } else {
        host.reader.invalidateReadCache('integrations:');
        await this.clearPluginDiskCache();
      }
    }

    let result: unknown;
    try {
      result = await host.writeIn(entry?.id ?? null, async () => {
        if (cacheKey) {
          return host.reader.cachedRead(cacheKey, () => host.reader.read('integrations', cwd, input, programs), {
            fresh,
            staleMs: input.kind === 'plugins' ? ReaderPool.READ_STALE_MS : 0,
            clone: false,
            ...(pluginDisk ? { disk: pluginDisk } : {}),
          });
        }
        return host.reader.read('integrations', cwd, input, programs);
      });
    } catch (error) {
      // Invalidate on any failure except pure client input validation (e.g. `okOverridden` still bumps config.toml version).
      if (isCodexPluginPatch && !(error instanceof PolyError && error.code === 'invalid')) {
        host.reader.invalidateReadCache('integrations:plugins:codex:');
        await this.clearPluginDiskCache('codex');
      }
      throw error;
    }
    await after?.();

    if (isCodexPluginPatch && pluginDisk) {
      const targetKey = `integrations:plugins:codex:${cwd}`;
      const cached = await host.reader.peekCachedRead(targetKey, pluginDisk);
      if (cached && isValidPluginList(cached)) {
        const patched = patchCodexPluginCatalog(cached, input, result);
        // Prime memory synchronously right after invalidate so concurrent reads never see an unpatched disk gap.
        host.reader.invalidateReadCache('integrations:plugins:codex:');
        const patchEpoch = host.reader.currentCacheEpoch();
        const diskWrite = host.reader.primeCachedRead(targetKey, patched, { clone: false, disk: pluginDisk });
        await diskWrite;
        if (host.reader.currentCacheEpoch() === patchEpoch) {
          await this.clearPluginDiskCache('codex', pluginDisk.file);
        }
        if (host.reader.currentCacheEpoch() === patchEpoch) {
          void host.reader.revalidateCachedRead(
            targetKey,
            () => host.reader.read('integrations', cwd, { kind: 'plugins', agent: 'codex', action: 'list' }, programs),
            { clone: false, disk: pluginDisk },
          ).catch(() => {});
        }
      } else {
        host.reader.invalidateReadCache('integrations:plugins:codex:');
        await this.clearPluginDiskCache('codex');
      }
    } else if (mutates) {
      if (input.kind === 'plugins') {
        host.reader.invalidateReadCache(`integrations:plugins:${agent}:`);
        await this.clearPluginDiskCache(agent);
      } else if (input.kind === 'mcp') {
        host.reader.invalidateReadCache(`integrations:mcp:${agent}:`);
      } else {
        host.reader.invalidateReadCache('integrations:');
        await this.clearPluginDiskCache();
      }
    }
    if (mutates) {
      for (const item of host.entries.values()) {
        item.commands.delete('codex');
        host.touched(item);
      }
    }
    return result;
  }

  // ---- SITREP read --------------------------------------------------------------------------------------------------

  private sitrepBase(): string | null {
    const kept = this.currentValue.sitrep;
    if (!kept?.on) return null;
    return (kept.url || 'http://127.0.0.1:7487').replace(/\/+$/, '');
  }

  private async sitrepState(): Promise<{ status: SitrepStatus; gated: boolean; state: { sessions?: { id: string; nativeId: string }[] } | null }> {
    const base = this.sitrepBase();
    if (!base) return { status: { state: 'off', url: null, dashboard: null, error: null }, gated: false, state: null };
    const status = (state: SitrepStatus['state'], error: string | null): SitrepStatus => ({ state, url: base, dashboard: `${base}/#/`, error });
    try {
      const answer = await fetch(`${base}/api/fleet/state`, { signal: AbortSignal.timeout(4000), headers: { accept: 'application/json' } });
      if (answer.status === 401) return { status: status('connected', 'SITREP asks for a sign-in to view its sessions. Open it in the browser to see them there.'), gated: true, state: null };
      if (!answer.ok) return { status: status('unreachable', `SITREP answered ${answer.status}.`), gated: false, state: null };
      return { status: status('connected', null), gated: false, state: await answer.json() as { sessions?: { id: string; nativeId: string }[] } };
    } catch (error) {
      return { status: status('unreachable', `SITREP did not answer at ${base}: ${(error as Error).message}`), gated: false, state: null };
    }
  }

  async sitrep(): Promise<SitrepStatus> {
    return (await this.sitrepState()).status;
  }

  private async sitrepTrace(base: string, key: string, url: string): Promise<SitrepTrace | null> {
    const read = async <T>(address: string): Promise<T | null> => {
      const answer = await fetch(address, { signal: AbortSignal.timeout(4000), headers: { accept: 'application/json' } }).catch(() => null);
      return answer?.ok ? await answer.json().catch(() => null) as T | null : null;
    };
    const at = `${base}/api/fleet/sessions/${encodeURIComponent(key)}`;
    const [view, page] = await Promise.all([read<Record<string, unknown>>(at), read<{ rows?: SitrepTrace['rows']; more?: boolean }>(`${at}/rows`)]);
    if (!view) return null;
    const number = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
    const text = (value: unknown) => (typeof value === 'string' ? value : null);
    const agents = (Array.isArray(view.agents) ? view.agents as Record<string, unknown>[] : []).filter(agent => typeof agent.id === 'string').map(agent => ({
      id: agent.id as string, url: `${url}?agent=${encodeURIComponent(agent.id as string)}`, parentId: text(agent.parentId), type: text(agent.type) ?? '',
      name: text(agent.name), description: text(agent.description) ?? '', status: text(agent.status) ?? '', model: text(agent.model),
      startedAt: number(agent.startedAt) ?? 0, endedAt: number(agent.endedAt),
    }));
    return {
      status: typeof view.status === 'string' ? view.status : JSON.stringify(view.status ?? null), model: text(view.model), costUsd: number(view.costUsd),
      tokensTotal: number(view.tokensTotal), startedAt: number(view.startedAt) ?? 0, lastActivityAt: number(view.lastActivityAt),
      toolFailures: number(view.toolFailures), stuck: view.stuck === true, agents,
      rows: Array.isArray(page?.rows) ? page.rows.map(({ text: _text, ...row }: SitrepTrace['rows'][number] & { text?: unknown }) => row) : [], more: page?.more === true,
    };
  }

  async chatSitrep(chatId: string): Promise<ChatSitrep> {
    const sessions = this.host!.chatSessions(chatId);
    const { status, gated, state } = await this.sitrepState();
    const base = status.url;
    const found: ChatSitrep['sessions'] = [];
    for (const session of sessions) {
      const there = state?.sessions?.find(item => item.nativeId === session.id);
      const url = base && there ? `${base}/#/s/${encodeURIComponent(there.id)}` : null;
      found.push({ agent: session.agent, session: session.id, url, trace: base && there && url ? await this.sitrepTrace(base, there.id, url) : null });
    }
    return { ...status, gated, sessions: found };
  }
}
