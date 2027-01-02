// Settings persistence, validation, agent/program discovery, native Codex config,
// 3-harness integrations (MCP, Plugins, Customize, Permissions, CUA), and SITREP reads.
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { findCommand, NATIVE_NAMES, resolveBinary, setPrograms } from '../binaries.ts';
import {
  AGENTS, GLOBAL_HARNESS_SETTINGS_KEYS, PAGE_SETTINGS_KEYS, PolyError, SHARED_SETTINGS_KEYS, type Agent, type AgentInfo, type AgentKeysView, type AgentSelector, type ChatSession, type ChatSitrep, type Connection, type CustomAgent,
  type AgentCommand, type HostAgent, type NativeConfigAction, type NativeConfigResult, type ServerAuth, type Settings, type SettingsAnswer,
  type SettingsPatch, type SitrepStatus, type SitrepTrace, type Tag,
} from '../contract.ts';
import { hostAgents } from '../final-machines/agents.ts';
import { discoverHosts } from '../final-machines/discovery.ts';
import { claudeJsonFile } from '../final-machines/mcp.ts';
import type { IntegrationInput } from '../final-machines/integrations.ts';
import { keyText, ProviderKeys } from '../final-machines/keys.ts';
import { claudeKeyHeld, claudeProviderChanges, isEffort, type ClaudeProviderChoice } from '../final-machines/permissions.ts';
import { askedFields, chosen, filled, gatewayGroup, keyGroup } from '../final-machines/provider-catalogue.ts';
import { oneAtATime, onDisk, outside, readJson, replaceJson, saved, saveJson } from '../log.ts';
import { acpModels, agentFiles, forgetAcpSettings, modelLabel, modelProvider, remember, rememberedOf, unreported, type RememberedSettings } from '../acp-settings.ts';
import type { AcpFacts } from '../acp-client.ts';
import { agentInfos, archivedAs, fixedSignIn, harnessModes, invalidateAgentProbes, invalidateCodexModels, listModels, othersProgram, providerUsage } from '../providers.ts';
import { agentModels, setModels, type AgentModelsView, type ModelChange } from '../final-machines/agent-models.ts';
import { isKeyAgent, loginKey, logoutKey, offeredProviders, providerId, providerTitle, readAgentCredentialsAndOffers, type AgentProgram, type KeyAgent } from '../final-machines/agent-keys.ts';
import { refusedPaths } from '../../server/explorer.ts';
import {
  DEFAULT_SETTINGS, TAG_COLORS, invalid, isDirectory, isNative, primaryOf,
  type ChatEntry, type EngineSettings, type StoredProject,
} from './engine-types.ts';
import { codexSaved, providerKey } from './log-derive.ts';
import { ReaderPool, type DiskCache } from './reader-pool.ts';

const SHARED_KEYS = new Set<string>(SHARED_SETTINGS_KEYS);
const GLOBAL_HARNESS_KEYS = new Set<string>(GLOBAL_HARNESS_SETTINGS_KEYS);
const GLOBAL_HARNESS_BACKUP = 'settings-harness-overrides.json';
const GLOBAL_HARNESS_MIGRATION = 'settings-harness-global.json';

const validStuckMinutes = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && (value === 0 || (value >= 5 && value <= 1440));

function cleanNotifications(
  given: Settings['notifications'],
  fallback?: Settings['notifications'],
): Settings['notifications'] {
  if (!given || typeof given !== 'object' || Array.isArray(given)) return given;
  if (!Object.hasOwn(given, 'stuckMinutes')) {
    return validStuckMinutes(fallback?.stuckMinutes) ? { ...given, stuckMinutes: fallback.stuckMinutes } : given;
  }
  if (validStuckMinutes(given.stuckMinutes)) return given;
  const cleaned = { ...given };
  if (validStuckMinutes(fallback?.stuckMinutes)) cleaned.stuckMinutes = fallback.stuckMinutes;
  else delete cleaned.stuckMinutes;
  return cleaned;
}

/** Validates `settings.json`; with `known`, also checks that `order` names agents in the supplied runtime or catalogue. */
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
    || (start.effort !== null && !isEffort(start.agent, start.effort)) || !picks(start.options)) {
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
  const { autoDeleteWorktrees, worktreesToKeep, largeFileMb, agentDefaults } = settings;
  if (typeof autoDeleteWorktrees !== 'boolean') throw invalid('Automatically delete old worktrees is on or off.');
  if (!Number.isSafeInteger(worktreesToKeep) || worktreesToKeep < 1) throw invalid('Worktrees to keep is a whole number of 1 or more.');
  if (!Number.isSafeInteger(largeFileMb) || largeFileMb < 1 || largeFileMb > 1024) throw invalid('Large file threshold is a whole number from 1 to 1024 MB.');
  if (!plain(agentDefaults) || !Object.entries(agentDefaults).every(([agent, own]) => agent.length <= 100 && plain(own)
    && (own.model === null || (typeof own.model === 'string' && own.model.trim() && own.model.length <= 200))
    && (own.effort === null || isEffort(agent, own.effort)) && picks(own.options))) {
    throw invalid('An agent\'s default is its model or its own, an effort or its own, and its other choices by id.');
  }
  if (typeof settings.worktreeRoot !== 'string' || settings.worktreeRoot.length > 1000) throw invalid('The worktree root is a folder\'s path, or empty for the default.');
  if (settings.deleteAgentHistory !== undefined && typeof settings.deleteAgentHistory !== 'boolean') throw invalid('Delete agent history with a chat is on or off.');
  if (settings.resumeOnRestart !== undefined && typeof settings.resumeOnRestart !== 'boolean') throw invalid('Resume chats after restart is on or off.');
  if (settings.continueEnabled !== undefined && typeof settings.continueEnabled !== 'boolean') throw invalid('Continue prompt enabled is on or off.');
  if (settings.chatMessageLimit !== undefined && (!Number.isSafeInteger(settings.chatMessageLimit) || settings.chatMessageLimit < 0 || settings.chatMessageLimit > 100_000)) throw invalid('Stop chats messaging each other after 1 to 100,000 messages, or 0 for never.');
  const told = settings.notifications;
  if (told !== undefined && (!plain(told) || !['never', 'background', 'always'].includes(told.finished)
    || [told.approvals, told.questions, told.problems].some(on => typeof on !== 'boolean')
    || (told.stuckMinutes !== undefined && !validStuckMinutes(told.stuckMinutes)))) {
    throw invalid('Notifications are finished: never, background or always, approvals, questions and problems on or off, and stuckMinutes 0 or 5 to 1440.');
  }
  if (settings.bypassNeverAsks !== undefined && typeof settings.bypassNeverAsks !== 'boolean') throw invalid('Never ask in Bypass permissions is on or off.');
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
  const localOverrides = settings.localOverrides;
  if (localOverrides !== undefined) {
    if (!Array.isArray(localOverrides) || !localOverrides.every(item => typeof item === 'string' && SHARED_KEYS.has(item)) || new Set(localOverrides).size !== localOverrides.length) {
      throw invalid('Local overrides are a list of shared setting names.');
    }
  }
}

/** What the page keeps (`Settings.page`), with the names a patch gives set, or cleared by null. */
function pagePatch(now: Settings['page'], patch: unknown): Settings['page'] {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).every(key => (PAGE_SETTINGS_KEYS as readonly string[]).includes(key))) {
    throw invalid('The page\'s choices are given by their names.');
  }
  const next = Object.fromEntries(Object.entries({ ...now, ...patch }).filter(([, value]) => value !== null && value !== undefined));
  if (JSON.stringify(next).length > 1_000_000) throw invalid('The page\'s choices are too long to keep.');
  return next;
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
async function claudeLock(): Promise<() => Promise<void>> {
  const lock = `${claudeJsonFile()}.lock`;
  for (const until = Date.now() + CLAUDE_LOCK_MS; ;) {
    try {
      await onDisk(() => fs.promises.mkdir(lock));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      let held: number;
      try { held = Date.now() - fs.statSync(lock).mtimeMs; } catch { continue; }
      if (held > CLAUDE_LOCK_STALE_MS) {
        await onDisk(() => fs.promises.rm(lock, { recursive: true, force: true }));
        continue;
      }
      if (Date.now() > until) throw new PolyError('unavailable', 'Claude Code is saving its settings. Try again in a moment.');
      await new Promise(done => setTimeout(done, 25));
    }
  }
  return () => onDisk(() => fs.promises.rmdir(lock))
    .catch(error => console.error(`Poly could not release Claude Code's lock ${lock}:`, (error as Error).message));
}

/**
 * One key of Claude Code's global config changed under its lock (`claudeLock`, held by the caller): the file is read
 * again and replaced whole at its real path, 0600, so a write of Claude Code's own is kept and a symlink stays one.
 */
function setClaudeGlobal(key: string, value: unknown): Promise<void> {
  const file = claudeJsonFile();
  let real = file;
  try { real = fs.realpathSync(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return replaceJson(real, { ...claudeGlobal(), [key]: value });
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
  chatSessions: (chatId: string) => Promise<ChatSession[]>;
  onAwake: () => void;
  onIndex: () => void;
  onWorktreeSettingsChanged: () => void;
  onNotificationsChanged: () => void;
  /** An agent's lists changed (its models, providers, modes, commands or what its `initialize` said): every open view reads them again. */
  onLists: (agent: Agent) => void;
}

/** A word for a shell line: plain, else in single quotes (as `providers.ts` `connectLine`). */
const shellWord = (text: string): string => (/^[A-Za-z0-9@%_+=:,./-]+$/.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`);

/**
 * What an ACP agent's last `initialize` on this machine said of it, for its `AgentInfo`: its version, the session methods
 * and prompt content it takes, its own sign-in (its `terminal-auth` command, else its terminal method's arguments on its
 * own program, else its connect line), its mode table for the version its sessions report (`harnessModes`) less the modes
 * they do not report, and the archived program that version is, if it is one (`archivedAs`).
 */
function heardOf(info: AgentInfo, memory: RememberedSettings | undefined): Partial<AgentInfo> {
  const facts = memory?.facts;
  const reported = memory?.selectors.find(selector => selector.category === 'mode')?.options.map(option => option.value);
  const table = info.modes && !info.custom ? harnessModes(info.id, reported) ?? info.modes : info.modes;
  const modes = table && reported ? Object.fromEntries(Object.entries(table).filter(([, id]) => reported.includes(id))) : table;
  const archived = facts?.version && !info.custom ? archivedAs(info.id, facts.version) : null;
  const fullModes = info.fullModes && reported ? info.fullModes.filter(id => reported.includes(id)) : info.fullModes;
  const fallback = info.signIn ?? (info.connect ? { command: info.connect.line, label: 'Sign in', ...(info.connect.then ? { then: info.connect.then } : {}) } : null);
  let signIn: AgentInfo['signIn'] = fallback;
  const own = info.custom || !fixedSignIn(info.id) ? facts?.signIn : null;
  // A sign-in naming another offered agent's program runs the agent's own (Kilo 7.8.40's `terminal-auth` names `opencode`,
  // its upstream's, while its description says `kilo auth login`); so does one naming the JavaScript runtime it runs on,
  // its `process.execPath` without its script (Qoder CLI 1.1.108 installed by npm: `node login` for `qodercli login`).
  const runtime = own?.command ? /^(?:node|bun|deno)(?:\.exe)?$/i.test(path.basename(own.command)) : false;
  const program = own ? (own.command && !runtime && !othersProgram(info.id, own.command) ? own.command : info.command) : null;
  if (own && program) {
    const env = Object.entries(own.env).map(([name, value]) => `${name}=${shellWord(value)}`);
    signIn = {
      command: [...env, shellWord(program), ...(own.command ? [] : info.args).map(shellWord), ...own.args.map(shellWord)].join(' '),
      ...(fallback?.remoteCommand ? { remoteCommand: fallback.remoteCommand } : {}),
      ...(fallback?.logout ? { logout: fallback.logout } : {}),
      label: own.label,
    };
  }
  return {
    ...(modes ? { modes } : {}), ...(fullModes ? { fullModes } : {}),
    ...(facts ? { session: { ...facts.session }, prompt: { ...facts.prompt }, ...(facts.version ? { version: facts.version } : {}) } : {}),
    ...(archived && facts?.version ? { archived: { name: archived, version: facts.version } } : {}),
    ...(facts || fallback ? { signIn } : {}),
  };
}

export class SettingsService {
  private readonly root: string;
  private readonly settingsFile: string;
  private currentValue: Settings;
  private infosValue: AgentInfo[];
  private host: SettingsHost | null = null;
  /** `claudeChrome` as Claude Code's global config held it at its stamp (`claudeStamp`): read again only once it changes. */
  private chromeRead: { stamp: string; on: boolean } | null = null;
  /** Stable per-agent callbacks fired when a slow background ACP model probe settles after returning `pending: true`. */
  private readonly acpSettled = new Map<Agent, () => void>();

  /** A provider's several keys, kept in the data folder (`final-machines/keys.ts`); Codex's written by its own API. */
  readonly keys: ProviderKeys;

  constructor(root: string, settingsFile: string) {
    this.root = root;
    this.settingsFile = settingsFile;
    this.keys = new ProviderKeys(root, (provider, listed, key) => this.host!.reader.read('codexKey', provider, listed, key, this.program('codex')),
      // OpenCode's, Kilo's and Pi's own login; its model list read again, now that it may name this provider's models.
      async (agent, provider, key) => { await loginKey(this.keyAgent(agent), provider, key); forgetAcpSettings(agent); this.host?.onLists(agent); });
    const saved = readJson(this.settingsFile) ?? {};
    if (typeof saved !== 'object' || Array.isArray(saved)) throw new Error(`Poly could not read ${this.settingsFile}: it is not an object.`);
    const own = saved as Partial<Settings>;
    const rawOverrides = own.localOverrides;
    const cleanedOverrides = Array.isArray(rawOverrides) && rawOverrides.every(item => typeof item === 'string')
      ? [...new Set(rawOverrides.filter(key => SHARED_KEYS.has(key)))]
      : rawOverrides;
    const loaded: Settings = {
      ...DEFAULT_SETTINGS, ...own,
      ...(own.notifications !== undefined ? { notifications: cleanNotifications(own.notifications) } : {}),
      start: own.start ?? { agent: (own.order ?? DEFAULT_SETTINGS.order)[0], model: null, effort: null },
    };
    if (Array.isArray(cleanedOverrides)) {
      if (cleanedOverrides.length) loaded.localOverrides = cleanedOverrides;
      else delete loaded.localOverrides;
    } else if (cleanedOverrides !== undefined) {
      loaded.localOverrides = cleanedOverrides as unknown as string[];
    }
    this.currentValue = loaded;
    checkSettings(this.currentValue, null);
    setPrograms(this.currentValue.programs);
    this.infosValue = agentInfos(this.currentValue.agents);
    // Drop removed built-in harnesses (e.g. deprecated Gemini CLI) from persisted order/start so old settings files boot cleanly.
    const catalog = new Set([...AGENTS, ...this.infosValue.map(info => info.id)]);
    // Keep a global preference for a built-in harness even where this machine has not installed it. Runtime selection
    // still checks `known`; persistence only removes ids Poly no longer offers at all.
    const prunedOrder = this.currentValue.order.filter(agent => catalog.has(agent));
    const order = prunedOrder.length ? prunedOrder : [...DEFAULT_SETTINGS.order];
    const start = catalog.has(this.currentValue.start.agent) ? this.currentValue.start : { agent: order[0], model: null, effort: null };
    if (prunedOrder.length !== this.currentValue.order.length || start !== this.currentValue.start) {
      this.currentValue = { ...this.currentValue, order, start };
    }
  }

  bind(host: SettingsHost): void {
    this.host = host;
    this.watchAgents();
  }

  /**
   * Each installed ACP agent's own files (`agentFiles` `watched`), stat'ed every 2 s and never opened: a change (a provider
   * signed in or out, a model turned on, from Poly or the agent's own terminal) tells every open view to read the agent's
   * lists again (`onLists`), which reads them anew (`acpModels` compares the same times). Kept to the agents installed now.
   */
  private readonly watchedFiles = new Map<string, Agent>();
  private watchAgents(): void {
    const want = new Map<string, Agent>();
    for (const info of agentInfos(this.currentValue.agents)) {
      if (info.kind === 'acp' && info.installed) for (const file of agentFiles(info.id).watched) want.set(file, info.id);
    }
    for (const file of [...this.watchedFiles.keys()]) {
      if (want.get(file) === this.watchedFiles.get(file)) continue;
      fs.unwatchFile(file);
      this.watchedFiles.delete(file);
    }
    for (const [file, agent] of want) {
      if (this.watchedFiles.has(file)) continue;
      this.watchedFiles.set(file, agent);
      fs.watchFile(file, { interval: 2000, persistent: false }, (now, before) => {
        if (now.mtimeMs !== before.mtimeMs) this.host?.onLists(agent);
      });
    }
  }
  /** Stops watching the agents' files, and waits for the saves asked for (the engine's `close`). */
  close(): Promise<void> {
    for (const file of this.watchedFiles.keys()) fs.unwatchFile(file);
    this.watchedFiles.clear();
    return this.saving(async () => {});
  }

  /**
   * Reads an agent's lists anew, or every installed agent's: its models and providers (an ACP agent's settings list, Claude's
   * and Codex's model lists) and its plan usage where it reports one, each open view told (`onLists`, and `usage` for a
   * reading) once its own is read. Answers with the agents read; one that fails says so in its own list, as before.
   */
  async refreshAgents(agent: Agent | undefined, onUsage: (agent: Agent, reading: import('../contract.ts').PlanUsage | null, account?: import('../contract.ts').UsageAccount) => void): Promise<{ refreshed: Agent[] }> {
    const all = this.agents().filter(info => info.installed && (agent === undefined || info.id === agent));
    if (agent !== undefined && !all.length) throw new PolyError('not-found', 'No such agent, or it is not installed.');
    invalidateAgentProbes(agent);
    forgetAcpSettings(agent);
    await Promise.all(all.map(async info => {
      const listed = info.kind === 'acp' && info.id !== 'antigravity'
        ? this.acpModels(info.id, { refresh: true, wait: true, force: true }) : listModels(info.id, { refresh: true });
      const usage = providerUsage(info.id, { refresh: true }).then(answer => {
        if (answer.reading || answer.account) onUsage(info.id, answer.reading ?? null, answer.account);
      });
      await Promise.allSettled([listed, usage]);
      this.host?.onLists(info.id);
    }));
    return { refreshed: all.map(info => info.id) };
  }

  get current(): Settings {
    return this.currentValue;
  }

  get infos(): AgentInfo[] {
    return this.infosValue;
  }

  /** Saves of settings.json, each from what the one before it left; the engine goes on meanwhile. */
  private readonly saving = oneAtATime();

  /** Thrown where the disk refuses it, and nothing changed then: what is saved holds only once this is done. */
  private async write(next: Settings): Promise<void> {
    const refused = await saved(this.settingsFile);
    if (refused) throw refused;
    await replaceJson(this.settingsFile, next);
  }

  /** The connections as given from now on, saved behind (`saveJson`): for a request answered at once. */
  keepConnections(connections: Connection[]): void {
    this.currentValue = { ...this.currentValue, connections };
    void this.saving(async () => saveJson(this.settingsFile, this.currentValue));
  }

  /** The connections as `change` makes them, once saved. */
  saveConnections(change: (connections: Connection[]) => Connection[]): Promise<void> {
    return this.saving(async () => {
      const connections = change(this.currentValue.connections);
      await this.write({ ...this.currentValue, connections });
      this.currentValue = { ...this.currentValue, connections };
    });
  }

  settings(): SettingsAnswer {
    return { ...structuredClone(this.currentValue), bypassNeverAsks: this.bypassNeverAsks(), claudeChrome: this.claudeChrome(), worktreeRootDefault: path.join(this.root, 'worktrees') };
  }

  /** The person's choice, else Claude Code's own switch for it, read as Claude Code reads it (`1` or `true` in the environment). */
  bypassNeverAsks(): boolean {
    return this.currentValue.bypassNeverAsks ?? /^(1|true)$/.test(process.env.CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS ?? '');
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
    return NATIVE_NAMES[agent] ?? this.infosValue.find(info => info.id === agent)?.name ?? agent;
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

  refreshInstalled(): Agent[] {
    this.infosValue = agentInfos(this.currentValue.agents);
    return this.infosValue.filter(info => info.installed).map(info => info.id);
  }

  agents(): AgentInfo[] {
    this.infosValue = agentInfos(this.currentValue.agents);
    const memory = this.memory();
    return this.infosValue.map(info => {
      const old = this.oldServers.get(info.id);
      return { ...info, args: [...info.args], ...(old ? { oldServer: { ...old } } : {}), ...(info.kind === 'acp' ? heardOf(info, memory[info.id]) : {}) };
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
  /** What an ACP agent's sessions last reported on this machine (`memory`), for what its menu holds without a reading. */
  rememberedOf(agent: string): RememberedSettings | undefined { return this.memory()[agent]; }
  private memory(): Record<string, RememberedSettings> {
    if (this.remembered) return this.remembered;
    const file = path.join(this.root, 'agent-options.json');
    let saved: unknown = null;
    try { saved = readJson(file); } catch (error) {
      console.error('Poly could not read agent-options.json, so it is kept as agent-options.json.unreadable and each agent\'s last reported settings start again:', (error as Error).message);
      // Before the next write, which replaces it where this fails.
      onDisk(() => fs.promises.rename(file, `${file}.unreadable`)).catch(() => {});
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
    this.keep(agent, remember(this.memory()[agent], list, opened));
  }
  /** What an ACP agent's `initialize` said of it (`acp.ts` `factsOf`), from a chat's process, History's or a settings read. */
  sawFacts(agent: Agent, facts: AcpFacts): void {
    const { commands: _commands, ...said } = facts;
    const was = this.memory()[agent];
    const { at: _at, ...before } = was?.facts ?? { at: '' };
    if (JSON.stringify(before) === JSON.stringify(said)) return;
    this.keep(agent, { ...(was ?? unreported()), facts: { ...said, at: new Date().toISOString() } });
  }
  /** An ACP agent's `/` commands as its session last listed them, for the menu before its next session lists them. */
  sawCommands(agent: Agent, list: AgentCommand[]): void {
    const was = this.memory()[agent];
    if (JSON.stringify(was?.commands ?? null) === JSON.stringify(list)) return;
    this.keep(agent, { ...(was ?? unreported()), commands: list.map(item => ({ ...item, aliases: [...item.aliases] })) });
  }
  /** Those commands, where a session of the agent has listed any on this machine. */
  rememberedCommands(agent: Agent): AgentCommand[] | null {
    const list = this.memory()[agent]?.commands;
    return list ? list.map(item => ({ ...item, aliases: [...item.aliases] })) : null;
  }
  /** An agent's entry, written where it changed (its time aside), and every open view told. */
  private keep(agent: Agent, next: RememberedSettings): void {
    const all = this.memory();
    const { at: _at, ...was } = all[agent] ?? { at: '' };
    const { at: _now, ...is } = next;
    if (JSON.stringify(was) === JSON.stringify(is)) return;
    all[agent] = next;
    saveJson(path.join(this.root, 'agent-options.json'), all);
    this.host?.onLists(agent);
  }
  /** A key-carrying agent's program, as its chats run it, where installed. */
  private keyAgent(agent: KeyAgent): AgentProgram {
    const info = this.agents().find(item => item.id === agent);
    if (!info?.command) throw new PolyError('unavailable', `${info?.name ?? agent} is not installed.`);
    return { id: agent, command: info.command, args: info.args };
  }
  /**
   * An agent's key window (`GET /api/agent-keys/:agent`): the providers it offers (`agent-keys.ts`), the ones it holds a key
   * for now by its own key-free list (OpenCode's and Kilo's `auth list`; Pi's, the providers of the models it lists), and
   * Poly's kept keys of each provider (`keys.ts` `rows`).
   */
  async agentKeys(agent: string): Promise<AgentKeysView> {
    if (!isKeyAgent(agent)) throw new PolyError('not-found', 'This agent takes no key from Poly.');
    const program = this.keyAgent(agent);
    let connected: AgentKeysView['connected'] = [];
    let offered = offeredProviders(agent).map(item => ({ ...item, name: providerTitle(agent, item.id) }));
    let error: string | null = null;
    try {
      if (agent === 'pi-acp') {
        const listed = await this.acpModels(agent, { wait: true });
        const models = Array.isArray(listed.models) ? listed.models as { value: string }[] : [];
        connected = [...new Set(models.map(row => row.value.slice(0, row.value.indexOf('/'))).filter(Boolean))].map(id => ({ id, name: providerTitle(agent, id), kind: null }));
      } else {
        const read = await readAgentCredentialsAndOffers(program);
        connected = read.connected.map(item => ({ id: item.id ?? offeredProviders(agent).find(one => one.name === item.name)?.id ?? null, name: item.name, kind: item.kind }));
        offered = read.offered;
      }
    } catch (failed) { error = (failed as Error).message; }
    let groups: AgentKeysView['groups'] = [];
    try { groups = this.keys.rows(); } catch (failed) { error = [error, (failed as Error).message].filter(Boolean).join('\n'); }
    return { agent, offered, connected, groups, error };
  }
  /** Add a key (given through the agent's own login, then kept), or remove a provider (the agent's own logout). */
  async agentKeysAct(input: { agent?: unknown; action?: unknown; provider?: unknown; key?: unknown }): Promise<AgentKeysView> {
    const agent = input?.agent;
    if (!isKeyAgent(agent)) throw new PolyError('not-found', 'This agent takes no key from Poly.');
    if (input.action === 'add') {
      const key = keyText(input.key);
      if (!key) throw new PolyError('invalid', 'Paste the API key.');
      await this.keys.agentSave(agent, providerId(input.provider), key);
    } else if (input.action === 'remove') {
      const named = typeof input.provider === 'string' ? input.provider.trim() : '';
      if (!named || named.length > 200 || /[\r\n\0]/.test(named)) throw new PolyError('invalid', 'Choose a provider.');
      await logoutKey(this.keyAgent(agent), named);
      // OpenCode and Kilo name a provider in their list by its models.dev name: the id it was given by, where Poly gave one
      // (an offered provider's name, or an id that reads as the name).
      const plainName = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, '');
      const id = offeredProviders(agent).find(item => item.name === named)?.id ?? this.keys.agentProviders(agent).find(item => plainName(item) === plainName(named)) ?? named;
      this.keys.agentForget(agent, id);
      forgetAcpSettings(agent);
      this.host?.onLists(agent);
    } else throw new PolyError('invalid', 'Add a key or remove a provider.');
    return this.agentKeys(agent);
  }

  /**
   * OpenCode's models turned off in its own configuration (`GET /api/agent-models/opencode`), or turned off or on there at
   * the user's act (`POST /api/agent-models`): one (`action` `off` or `on`, `model` its `provider/model`) or several in one
   * edit (`changes`: `[{ model, on }]`, Manage models' Save), every open view then told once to read its list again
   * (`final-machines/agent-models.ts`).
   */
  async agentModels(input: { agent?: unknown; action?: unknown; model?: unknown; changes?: unknown }): Promise<AgentModelsView> {
    // Kilo is named as itself: the sheet shows these words above Poly's own boxes, which hide a model in Poly's menu alone.
    if (input?.agent === 'kilo') throw new PolyError('not-found', "Poly can't turn Kilo's models off in Kilo; here they're only hidden in Poly's menu.");
    if (input?.agent !== 'opencode') throw new PolyError('not-found', 'Turning a model off here works for OpenCode 2 and later.');
    const program = this.keyAgent('opencode');
    let changes: ModelChange[];
    if (input.changes !== undefined) {
      const list = input.changes;
      if (!Array.isArray(list) || !list.length || list.length > 5000
        || !list.every(item => Boolean(item) && typeof item === 'object' && typeof item.model === 'string' && typeof item.on === 'boolean')) {
        throw new PolyError('invalid', 'Choose the models to turn off or on.');
      }
      changes = list.map(item => ({ model: item.model as string, on: item.on as boolean }));
    } else {
      if (input.action === undefined || input.action === 'list') return agentModels(program, path.join(this.root, 'agent-models.json'));
      if (input.action !== 'off' && input.action !== 'on') throw new PolyError('invalid', 'Turn a model off or on.');
      if (typeof input.model !== 'string') throw new PolyError('invalid', 'Choose a model.');
      changes = [{ model: input.model, on: input.action === 'on' }];
    }
    // A model's names as the list Poly holds now gives them, kept as it is turned off (OpenCode lists it no more).
    const memory = this.memory().opencode;
    const named = (model: string) => {
      const name = modelLabel('opencode', model, memory);
      return name === model ? null : { name, providerName: modelProvider('opencode', model, memory)?.name ?? null };
    };
    const answer = await setModels(program, changes, path.join(this.root, 'agent-models.json'), named);
    forgetAcpSettings('opencode');
    this.host?.onLists('opencode');
    return answer;
  }

  /** An ACP agent's settings list (`GET /api/providers/:agent/models`, `src/acp-settings.ts` `acpModels`), in `workspace`'s project where it configures the agent. */
  acpModels(agent: Agent, options: { refresh?: boolean; wait?: boolean; force?: boolean; workspace?: string }): Promise<Record<string, unknown>> {
    const info = this.agents().find(item => item.id === agent);
    if (!info || info.kind !== 'acp') throw new PolyError('not-found', 'No such agent.');
    let onSettled = this.acpSettled.get(agent);
    if (!onSettled) {
      onSettled = () => this.host?.onLists(agent);
      this.acpSettled.set(agent, onSettled);
    }
    return acpModels(info, this.memory()[agent], { ...options, onSettled });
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

  private async rootAt(given: unknown): Promise<string> {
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
      if (!isDirectory(leads)) await outside(() => fs.promises.mkdir(leads, { recursive: true }));
      fs.accessSync(leads, fs.constants.W_OK | fs.constants.X_OK);
    } catch {
      throw cannot();
    }
    return root;
  }

  private pluginDiskCache(agent: string, bin: string | null, cwd: string): DiskCache {
    const hash = createHash('sha256').update(`${bin ?? ''}\0${cwd}`).digest('hex');
    return { file: path.join(this.root, 'cache', `plugins-${agent}-${hash}.json`), ttlMs: ReaderPool.DISK_STALE_MS, valid: isValidPluginList };
  }

  /** Removes the plugin lists kept on disk that `gone` names, and any past its time. */
  private async prunePluginDiskCache(gone: (name: string) => boolean = () => false): Promise<void> {
    const dir = path.join(this.root, 'cache');
    await onDisk(async () => {
      let names: string[];
      try { names = await fs.promises.readdir(dir); } catch { return; }
      for (const name of names) {
        if (!name.startsWith('plugins-') || name.endsWith('.tmp')) continue;
        const file = path.join(dir, name);
        const at = await fs.promises.stat(file).then(info => info.mtimeMs, () => 0);
        if (gone(name) || Date.now() - at >= ReaderPool.DISK_STALE_MS) await fs.promises.rm(file, { force: true });
      }
    });
  }
  /** One agent's kept plugin lists, else every agent's, but `except`. */
  private clearPluginDiskCache(agent?: string, except?: string): Promise<void> {
    return this.prunePluginDiskCache(name => (!agent || name.startsWith(`plugins-${agent}-`)) && (!except || name !== path.basename(except)));
  }

  /**
   * Where Claude in Chrome changes, wait for Claude Code's lock on its global config first (`claudeLock`); the rest is
   * done under it. Two saves never interleave (`saving`).
   */
  async setSettings(patch: SettingsPatch): Promise<SettingsAnswer> {
    if (!patch || typeof patch !== 'object') throw invalid('Send an object.');
    return this.saving(async () => {
      const chrome = (patch as SettingsPatch & { claudeChrome?: unknown }).claudeChrome;
      const release = typeof chrome === 'boolean' && chrome !== this.claudeChrome() ? await claudeLock() : null;
      let answer: SettingsAnswer;
      try {
        answer = await this.saveSettings(patch, release !== null);
      } finally {
        await release?.();
      }
      if (patch.programs !== undefined) await this.clearPluginDiskCache();
      return answer;
    });
  }

  private async saveSettings(patch: SettingsPatch, locked: boolean): Promise<SettingsAnswer> {
    const raw = patch as Record<string, unknown>;
    const sharedSync = raw._sharedSync === true;
    const markOverride = raw._markOverride === true;
    const clearOverride = typeof raw._clearOverride === 'string' ? raw._clearOverride : undefined;
    const currentOverrides = new Set((this.currentValue.localOverrides ?? []).filter(key => SHARED_KEYS.has(key)));
    const effectiveRaw: Record<string, unknown> = { ...raw };
    delete effectiveRaw._sharedSync;
    delete effectiveRaw._localOnly;
    delete effectiveRaw._markOverride;
    delete effectiveRaw._clearOverride;
    const migrationFile = path.join(this.root, GLOBAL_HARNESS_MIGRATION);
    if (sharedSync && !fs.existsSync(migrationFile)) {
      // Before the first authoritative copy, preserve any different harness preferences this Poly had actually saved.
      // This also catches old "This Mac only" values that were never named in localOverrides. Fresh data has no saved
      // fields and makes no backup. The marker makes this a migration, never a rolling history of ordinary later syncs.
      const saved = readJson(this.settingsFile);
      const prior = saved && typeof saved === 'object' && !Array.isArray(saved) ? saved as Record<string, unknown> : {};
      const changed = GLOBAL_HARNESS_SETTINGS_KEYS.filter(key => Object.hasOwn(prior, key) && effectiveRaw[key] !== undefined
        && JSON.stringify(prior[key]) !== JSON.stringify(effectiveRaw[key]));
      const backupFile = path.join(this.root, GLOBAL_HARNESS_BACKUP);
      if (changed.length && !fs.existsSync(backupFile)) {
        const values = Object.fromEntries(changed.map(key => [key, structuredClone(prior[key])]));
        await replaceJson(backupFile, { version: 1, localOverrides: changed.filter(key => currentOverrides.has(key)), settings: values });
      }
      // Written before settings.json: if its write fails, the next sync still applies the primary values, while any
      // prior differing values remain in the backup and are never overwritten.
      await replaceJson(migrationFile, { version: 1 });
    }
    if (sharedSync) {
      delete effectiveRaw.localOverrides;
      // Ordinary shared settings still honor per-machine overrides. Harness preferences always take the primary
      // machine's value, including when this remote had an override before global harness settings were introduced.
      for (const key of currentOverrides) if (!GLOBAL_HARNESS_KEYS.has(key)) delete effectiveRaw[key];
    }
    let overrideSet: Set<string>;
    if (effectiveRaw.localOverrides !== undefined) {
      const list = effectiveRaw.localOverrides;
      if (!Array.isArray(list) || !list.every(item => typeof item === 'string')) {
        throw invalid('Local overrides are a list of shared setting names.');
      }
      overrideSet = new Set(list.filter(key => SHARED_KEYS.has(key)));
    } else {
      overrideSet = new Set(currentOverrides);
    }
    if (markOverride && !sharedSync) {
      for (const key of Object.keys(effectiveRaw)) {
        if (effectiveRaw[key] !== undefined && SHARED_KEYS.has(key) && !GLOBAL_HARNESS_KEYS.has(key)) overrideSet.add(key);
      }
    }
    if (clearOverride !== undefined && !sharedSync) overrideSet.delete(clearOverride);
    if (sharedSync) for (const key of GLOBAL_HARNESS_SETTINGS_KEYS) overrideSet.delete(key);
    const effective = effectiveRaw as SettingsPatch;
    this.checkProjectSettings(effective);
    const given = <K extends keyof SettingsPatch>(field: K) => effective[field] !== undefined;
    if (given('programs') && (typeof effective.programs !== 'object' || effective.programs === null || Array.isArray(effective.programs))) throw invalid('Name each agent\'s program by the agent\'s id.');
    if (given('tags') && !Array.isArray(effective.tags)) throw invalid('The tags are a list.');
    const claudeChrome = (effective as SettingsPatch & { claudeChrome?: unknown }).claudeChrome;
    if (claudeChrome !== undefined && typeof claudeChrome !== 'boolean') throw invalid('Claude in Chrome is on or off.');
    const nextOverrides = [...overrideSet];
    const next: EngineSettings = {
      ...this.currentValue, ...this.reviewSettings(effective),
      order: given('order') ? effective.order as Agent[] : this.currentValue.order,
      atLimit: given('atLimit') ? effective.atLimit as Settings['atLimit'] : this.currentValue.atLimit,
      keepAwake: given('keepAwake') ? effective.keepAwake as boolean : this.currentValue.keepAwake,
      agents: given('agents') ? effective.agents as CustomAgent[] : this.currentValue.agents,
      start: given('start') ? effective.start as Settings['start'] : this.currentValue.start,
      programs: given('programs') ? Object.fromEntries(Object.entries(effective.programs as Record<string, unknown>).filter(([, file]) => file !== '')) as Record<Agent, string> : this.currentValue.programs,
      hidden: given('hidden') ? effective.hidden as Agent[] : this.currentValue.hidden,
      hiddenModels: given('hiddenModels') ? effective.hiddenModels as Settings['hiddenModels'] : this.currentValue.hiddenModels,
      tags: given('tags') ? (effective.tags as unknown[]).map(item => {
        const tag = (item && typeof item === 'object' ? item : {}) as Partial<Tag>;
        return { id: tag.id === undefined ? randomUUID() : tag.id, name: typeof tag.name === 'string' ? tag.name.trim() : tag.name, color: tag.color } as Tag;
      }) : this.currentValue.tags,
      connections: this.currentValue.connections,
      autoDeleteWorktrees: given('autoDeleteWorktrees') ? effective.autoDeleteWorktrees as boolean : this.currentValue.autoDeleteWorktrees,
      worktreesToKeep: given('worktreesToKeep') ? effective.worktreesToKeep as number : this.currentValue.worktreesToKeep,
      largeFileMb: given('largeFileMb') ? effective.largeFileMb as number : this.currentValue.largeFileMb,
      agentDefaults: given('agentDefaults') ? effective.agentDefaults as Settings['agentDefaults'] : this.currentValue.agentDefaults,
      worktreeRoot: given('worktreeRoot') ? await this.rootAt(effective.worktreeRoot) : this.currentValue.worktreeRoot,
      upstreamRefresh: effective.upstreamRefresh ?? this.currentValue.upstreamRefresh ?? false,
      projectlessFolder: effective.projectlessFolder ?? this.currentValue.projectlessFolder ?? '',
      ...(given('bypassNeverAsks') ? { bypassNeverAsks: effective.bypassNeverAsks } : {}),
      ...(given('deleteAgentHistory') ? { deleteAgentHistory: effective.deleteAgentHistory } : {}),
      ...(given('resumeOnRestart') ? { resumeOnRestart: effective.resumeOnRestart } : {}),
      ...(given('continueEnabled') ? { continueEnabled: effective.continueEnabled } : {}),
      ...(given('chatMessageLimit') ? { chatMessageLimit: effective.chatMessageLimit } : {}),
      ...(given('notifications') ? {
        notifications: effective.notifications && typeof effective.notifications === 'object' && !Array.isArray(effective.notifications)
          && !Object.hasOwn(effective.notifications, 'stuckMinutes') && !sharedSync && validStuckMinutes(this.currentValue.notifications?.stuckMinutes)
          ? { ...effective.notifications, stuckMinutes: this.currentValue.notifications.stuckMinutes }
          : effective.notifications,
      } : {}),
      ...(given('page') ? { page: pagePatch(this.currentValue.page, effective.page) } : {}),
      ...(given('provider') ? { provider: effective.provider } : {}),
      ...(given('sitrep') ? { sitrep: effective.sitrep && typeof effective.sitrep === 'object' ? { on: effective.sitrep.on, url: typeof effective.sitrep.url === 'string' ? effective.sitrep.url.trim() : effective.sitrep.url } : effective.sitrep } : {}),
    };
    // The primary Mac's copy without it: nothing is chosen there now, so what an earlier copy left here goes too.
    if (sharedSync && !given('bypassNeverAsks')) delete next.bypassNeverAsks;
    if (nextOverrides.length) next.localOverrides = nextOverrides;
    else delete next.localOverrides;
    delete next.claudeChrome;
    checkSettings(next, null);
    if (given('programs')) for (const file of Object.values(next.programs)) if (findCommand(file) === null) throw invalid(`No program runs at ${file}`);
    setPrograms(next.programs);
    let infos: AgentInfo[];
    try {
      infos = agentInfos(next.agents);
      const catalog = new Set([...AGENTS, ...infos.map(info => info.id)]);
      // The preference is app-wide, so an absent binary on this host must not erase its place for every other host.
      next.order = next.order.filter(agent => catalog.has(agent));
      if (!next.order.length) next.order = [...DEFAULT_SETTINGS.order];
      if (!given('start') && !catalog.has(next.start.agent) && next.order.length) {
        next.start = { agent: next.order[0], model: null, effort: null };
      }
      checkSettings(next, catalog);
    } finally {
      setPrograms(this.currentValue.programs);
    }
    // Written where Claude Code keeps it, as its `/chrome` "Enabled by default" writes it, the rest of the file kept,
    // under Claude Code's lock (`setSettings`). Done before `settings.json` so a failure never leaves disk ahead of memory.
    if (claudeChrome !== undefined && claudeChrome !== this.claudeChrome()) {
      if (!locked) throw new PolyError('unavailable', 'Claude Code is saving its settings. Try again in a moment.');
      await setClaudeGlobal('claudeInChromeDefaultEnabled', claudeChrome);
    }
    await this.write(next);
    const before = this.currentValue;
    setPrograms(next.programs);
    // A connection added meanwhile is there, and saved next (`keepConnections`).
    this.currentValue = { ...structuredClone(next), connections: before.connections };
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
    if (given('agents') || given('programs')) this.watchAgents();
    host.onAwake();
    host.onIndex();
    if (next.autoDeleteWorktrees !== before.autoDeleteWorktrees || next.worktreesToKeep !== before.worktreesToKeep) {
      host.onWorktreeSettingsChanged();
    }
    if (next.notifications?.stuckMinutes !== before.notifications?.stuckMinutes) {
      host.onNotificationsChanged();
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
      invalidateCodexModels();
      host.reader.retireIfIdle();
      host.onLists('codex');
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
    const chat = input.chatId ? host.entries.get(input.chatId) : null;
    const project = projectId ? host.project(projectId) : null;
    const cwd = chat ? host.cwd(chat) : project ? primaryOf(project) : os.homedir();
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
    if (input.kind === 'plugins' && input.action === 'list') void this.prunePluginDiskCache().catch(error => console.error('Poly could not remove an old plugin list:', (error as Error).message));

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
          return host.reader.cachedRead(cacheKey, () => host.reader.read('integrations', cwd, input, programs), { fresh, disk: pluginDisk });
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
      const cached = host.reader.peekCachedRead(targetKey, pluginDisk);
      if (isValidPluginList(cached)) {
        const patched = patchCodexPluginCatalog(cached, input, result);
        host.reader.invalidateReadCache('integrations:plugins:codex:');
        host.reader.primeCachedRead(targetKey, patched, pluginDisk);
        await this.clearPluginDiskCache('codex', pluginDisk.file);
        host.reader.revalidateCachedRead(targetKey, () => host.reader.read('integrations', cwd, { kind: 'plugins', agent: 'codex', action: 'list' }, programs), pluginDisk);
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

  /** JSON GET via `node:http`/`node:https` so SITREP does not load undici's WASM HTTP parser. */
  private httpGet(address: string, timeoutMs = 4000): Promise<{ status: number; ok: boolean; text: string }> {
    return new Promise((resolve, reject) => {
      let url: URL;
      try { url = new URL(address); } catch (error) { reject(error); return; }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') { reject(new Error(`Unsupported protocol: ${url.protocol}`)); return; }
      const transport = url.protocol === 'https:' ? https : http;
      let done = false;
      const fail = (error: Error) => { if (!done) { done = true; reject(error); } };
      const req = transport.request(url, { method: 'GET', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs), agent: false }, res => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('error', fail);
        res.on('end', () => {
          if (done) return;
          done = true;
          const status = res.statusCode ?? 0;
          resolve({ status, ok: status >= 200 && status < 300, text: Buffer.concat(chunks).toString('utf8') });
        });
        res.on('close', () => {
          if (!done) fail(new Error('Connection closed before response ended.'));
        });
      });
      req.on('error', fail);
      req.end();
    });
  }

  private async sitrepState(): Promise<{ status: SitrepStatus; gated: boolean; state: { sessions?: { id: string; nativeId: string }[] } | null }> {
    const base = this.sitrepBase();
    if (!base) return { status: { state: 'off', url: null, dashboard: null, error: null }, gated: false, state: null };
    const status = (state: SitrepStatus['state'], error: string | null): SitrepStatus => ({ state, url: base, dashboard: `${base}/#/`, error });
    try {
      const answer = await this.httpGet(`${base}/api/fleet/state`, 4000);
      if (answer.status === 401) return { status: status('connected', 'SITREP asks for a sign-in to view its sessions. Open it in the browser to see them there.'), gated: true, state: null };
      if (!answer.ok) return { status: status('unreachable', `SITREP answered ${answer.status}.`), gated: false, state: null };
      return { status: status('connected', null), gated: false, state: JSON.parse(answer.text) as { sessions?: { id: string; nativeId: string }[] } };
    } catch (error) {
      return { status: status('unreachable', `SITREP did not answer at ${base}: ${(error as Error).message}`), gated: false, state: null };
    }
  }

  async sitrep(): Promise<SitrepStatus> {
    return (await this.sitrepState()).status;
  }

  private async sitrepTrace(base: string, key: string, url: string): Promise<SitrepTrace | null> {
    const read = async <T>(address: string): Promise<T | null> => {
      const answer = await this.httpGet(address, 4000).catch(() => null);
      if (!answer?.ok) return null;
      try { return JSON.parse(answer.text) as T; } catch { return null; }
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
    const sessions = await this.host!.chatSessions(chatId);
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
