// An ACP agent's settings list: its models, each model's own effort values, its mode and its other choices, one list for
// each agent on each machine, read without opening a chat's session, as Orca and T3 Code read theirs before a first
// send. It comes from the first of these that gives one: the protocol's `session/options`, where the agent's `initialize` advertises it; the agent's own list command
// or RPC (`HARNESSES` `settings.list`); a short probe `session/new`, read and left, only for an agent shown to list no
// session it opened and left unused (`settings.probe`); and, filling what those leave out, or alone, the last settings a
// real session of the agent reported on this machine (`remember`, kept by the engine in `agent-options.json`). Every read
// runs in the home folder, so that no project's folder is written by it, and every process it starts is ended with what
// runs under it. Nothing here is given to any session: a pick goes to the agent at a turn through its own
// `session/set_config_option` (`acp.ts` `apply`).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readAcpSettings, selectorsIn } from './acp.ts';
import { startOf } from './agent-server.ts';
import { listIn, loaded, majorVersion, SERVERS, textOf, withServer, type ServerKind } from './cli-server.ts';
import { findCommand } from './binaries.ts';
import type { AgentCommand, AgentInfo, AgentSelector } from './contract.ts';
import type { AcpFacts } from './acp.ts';
import { childProcesses } from './platform/index.ts';
import { providerName, providerTitle } from './final-machines/agent-keys.ts';
import { harnessSettings, type HarnessSettings } from './providers.ts';

/** A provider an agent has connected, by the agent's own id and name; `plan`, a subscription plan's (`isPlan`). */
export interface AcpProvider { id: string; name: string; plan?: true }
/** A model as the model menu lists it, in the shape of Claude's and Codex's lists (`model-picker.js` `rowsOf`, `levels`). */
/**
 * The maker of a model a gateway serves, by its id within the gateway (`anthropic/claude-…`): its first part, less the
 * mark of an alias that follows the maker's latest (Kilo's and OpenRouter's `~anthropic/claude-opus-latest`); null for a
 * model of the provider's own.
 */
const familyOf = (inner: string): string | null => {
  const slash = inner.indexOf('/');
  return slash > 0 ? inner.slice(0, slash).replace(/^~/, '') || null : null;
};
export interface AcpModel {
  id: string; value: string; model: string; displayName: string; description?: string;
  /** Whose account or models it runs on, by the agent's own id and name, where the agent says; `displayName` is then the model's own name. */
  provider?: AcpProvider;
  /** As the menu reads them (`acpModels`): `provider`'s name, and true where it is a plan. */
  providerName?: string; plan?: true;
  /** The maker of a model a gateway serves (OpenRouter's `anthropic/…`): its id's first part, for the menu's grouping. */
  family?: string;
  /** The agent's own price of it is nothing, on a provider that is no plan (OpenCode's free models). */
  free?: true;
  /** Its own effort values, where known; empty where it has none. */
  supportedEffortLevels?: string[];
  /** The effort value it runs at with none picked, where known. */
  defaultReasoningEffort?: string;
  /** The model the agent runs with none picked, where known. */
  isDefault?: true;
}
/** One source's reading of an agent's settings. */
export interface AcpSettings {
  from: 'options' | 'list' | 'probe' | 'remembered';
  models: AcpModel[];
  /** The agent's effort selector: its id (a pick goes in `Selection.options` under it), its name, each value's own label. */
  effort: { id: string; name: string; labels: Record<string, string> } | null;
  /** The agent's mode and other select options, `current` what it starts with where known, else ''. */
  selectors: AgentSelector[];
  /** The providers the agent has connected, where its own list says (OpenCode, Kilo, Pi). */
  providers?: AcpProvider[];
}

/**
 * A subscription plan's provider, by the names its makers give them (models.dev's, which OpenCode and Kilo use, carry no
 * plan field): ids ending `-coding-plan`, `-token-plan` or `-step-plan`, Kimi's `kimi-code-plan-*` and `kimi-coding`,
 * `google-ai-plan`, `opencode-go`; names with "Coding Plan", "Token Plan", "Step Plan", "For Coding" or "AI Ultra plan".
 */
export function isPlan(id: string, name = ''): boolean {
  // OpenCode Go is a subscription by its own page (https://opencode.ai/docs/console/go), whatever its name says.
  return /-(?:coding|token|step)-plan(?:-|$)|^kimi-code-plan-|^kimi-coding$|^google-ai-plan$|^opencode-go$/i.test(id)
    || /\b(?:coding|token|step) plan\b|\bfor coding\b|\bai ultra plan\b/i.test(name);
}
/**
 * The catalogue's plan options for Claude Code and Codex by the same providers' names (models.dev's; MiniMax's own, "M Plan",
 * which its pages give the key OpenCode's "MiniMax Token Plan (minimax.io)" takes, `agent-keys.ts` `NAMES`), so that a plan
 * has one name whichever agent runs on it ("Claude Code · Z.AI Coding Plan").
 */
const MAKER_PLANS: Record<string, string> = {
  'zai/coding-plan': 'Z.AI Coding Plan', 'minimax/m-plan': 'MiniMax M Plan',
  'kimi/code-256k': 'Kimi For Coding (kimi.ai)', 'kimi/code-1m': 'Kimi For Coding (kimi.ai)', 'kimi/code': 'Kimi For Coding (kimi.ai)',
  'kimi/code-china': 'Kimi For Coding (kimi.com)', 'alibaba/coding-plan': 'Alibaba Coding Plan', 'opencode-go/go': 'OpenCode Go',
};
/** A catalogue maker option's plan, by its provider's models.dev name, else null (a key paid as it is used). */
export function makerPlan(maker: string, option: string): string | null {
  return MAKER_PLANS[`${maker}/${option}`] ?? null;
}
/** A provider by the agent's id for it and one name across agents (`providerName`), a plan marked. */
const providerOf = (agent: string, id: string, own: string): AcpProvider => {
  const name = providerName(agent, id, own || id);
  return { id, name, ...(isPlan(id, name) ? { plan: true as const } : {}) };
};

/**
 * The plan an ACP agent's model runs on, by its provider's name (`isPlan`), else null: the model given, or the one the agent
 * starts with, as its last settings reading on this machine has it (its provider's own name there, else models.dev's,
 * `agent-keys.ts`). A plan's cost figure is the agent's estimate at list price, not what the person pays.
 */
export function planOf(agent: string, model: string | null, memory?: RememberedSettings): string | null {
  const provider = modelProvider(agent, model, memory);
  return provider?.plan ? provider.name : null;
}
/** An agent's latest settings reading on this machine, in any folder; null where none has ended. */
const latestRead = (agent: string): AcpSettings | null => [...readings.entries()]
  .filter(([key, reading]) => key.startsWith(`${agent}\0`) && reading.done?.value).map(([, reading]) => reading.done!)
  .sort((a, b) => b.at - a.at)[0]?.value ?? null;
const providerIdOf = (value: string): string | null => (value.indexOf('/') > 0 ? value.slice(0, value.indexOf('/')) : null);
/**
 * An agent's models as its menu holds them now, with nothing read anew: its last reading on this machine with what its
 * sessions reported (`memory`, `settingsAnswer`), each with its provider apart where its label names it.
 */
function menuModels(agent: string, memory: RememberedSettings | undefined): AcpModel[] {
  const read = latestRead(agent);
  // Made again only when the reading or the report changed: each chat's state asks it (`planOf`).
  const key = `${memory?.at ?? ''}\0${memory?.selectors.length ?? 0}`;
  const kept = menus.get(agent);
  if (kept && kept.key === key && kept.read === read) return kept.models;
  const split = splitOf(agent);
  const models = (settingsAnswer(read, memory, 0)?.models ?? []).map(row => apart(row, split, agent));
  menus.set(agent, { key, read, models });
  return models;
}
const menus = new Map<string, { key: string; read: AcpSettings | null; models: AcpModel[] }>();
/**
 * The provider an ACP agent's model runs on (`provider/model`; null, the one it starts with), as its last settings reading
 * on this machine names it (its provider's own name there, else models.dev's, `agent-keys.ts`), else null.
 */
export function modelProvider(agent: string, model: string | null, memory?: RememberedSettings): AcpProvider | null {
  const models = menuModels(agent, memory);
  const value = model ?? models.find(row => row.isDefault)?.value ?? null;
  const id = value ? providerIdOf(value) : null;
  if (!value || !id) return null;
  const name = models.find(row => row.value === value)?.provider?.name ?? latestRead(agent)?.providers?.find(item => item.id === id)?.name
    ?? providerTitle(agent === 'pi-acp' ? 'pi-acp' : 'opencode', id);
  return providerOf(agent, id, name);
}
/** An ACP agent's model by the name its last settings reading on this machine gives it, else its id. */
export const modelLabel = (agent: string, value: string, memory?: RememberedSettings): string =>
  menuModels(agent, memory).find(row => row.value === value)?.displayName || value;
/**
 * Where an ACP agent goes on after limits on its providers (`spent`: the models that reached them, null the one it starts
 * with): one model of each other provider it has connected, as its last settings reading on this machine lists them, plans
 * first (already paid for), then free ones, then those paid by the token, each kind in the agent's own order; none where it
 * was not read. On each provider, the first of `used` it still lists (the chat's own models of the agent, the last first,
 * then its Settings default; null, the one it starts with), else that provider's first free model, else its first.
 */
export function otherProviders(agent: string, spent: (string | null)[], used: (string | null)[], memory?: RememberedSettings): string[] {
  const models = menuModels(agent, memory);
  const out = new Set(spent.map(model => modelProvider(agent, model, memory)?.id).filter(Boolean));
  if (!out.size) return [];
  const idOf = (row: AcpModel) => row.provider?.id ?? providerIdOf(row.value);
  const first = new Map<string, AcpModel>();
  for (const row of models) {
    const id = idOf(row);
    if (!id || out.has(id)) continue;
    const had = first.get(id);
    if (!had || (row.free && !had.free)) first.set(id, row);
  }
  const start = models.find(row => row.isDefault)?.value ?? null;
  const chosen = new Set<string>();
  for (const value of used) {
    const row = models.find(item => item.value === (value ?? start));
    const id = row ? idOf(row) : null;
    if (!row || !id || !first.has(id) || chosen.has(id)) continue;
    first.set(id, row);
    chosen.add(id);
  }
  const rank = (row: AcpModel) => (row.provider?.plan ? 0 : row.free ? 1 : 2);
  return [...first.values()].sort((a, b) => rank(a) - rank(b)).map(row => row.value);
}
/** What a real session of an agent last reported on this machine (`agent-options.json`, one entry an agent). */
export interface RememberedSettings {
  at: string;
  /** Its selectors as last reported, whole. */
  selectors: AgentSelector[];
  /** Each selector's value as its last new session opened, before any pick: what the agent runs with when none is made. */
  opened: Record<string, string>;
  /** Each model's own effort values, as a session reported them while it ran that model ([] for none). */
  efforts: Record<string, { value: string; name: string }[]>;
  /** Its effort selector's id and name, as last seen, for a model that has none now. */
  effort?: { id: string; name: string };
  /** What its last `initialize` on this machine said of it (`acp.ts` `AcpFacts`), with when. */
  facts?: Omit<AcpFacts, 'commands'> & { at: string };
  /** The `/` commands its last session listed (`available_commands_update`, as the worker passes them on), for the menu before a session runs. */
  commands?: AgentCommand[];
}

/** A remembered entry as `agent-options.json` holds it, where it has exactly that shape; else null (read as absent). */
export function rememberedOf(value: unknown): RememberedSettings | null {
  const plain = (item: unknown): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item);
  const text = (item: unknown): item is string => typeof item === 'string';
  const named = (item: unknown) => plain(item) && text(item.value) && text(item.name);
  const selector = (item: unknown) => plain(item) && text(item.id) && text(item.name) && text(item.category) && text(item.current)
    && Array.isArray(item.options) && item.options.every(option => named(option) && (option.description === null || text(option.description)));
  if (!plain(value) || !text(value.at) || !Array.isArray(value.selectors) || !value.selectors.every(selector)) return null;
  if (!plain(value.opened) || !Object.values(value.opened).every(text)) return null;
  if (!plain(value.efforts) || !Object.values(value.efforts).every(list => Array.isArray(list) && list.every(named))) return null;
  if (value.effort !== undefined && !(plain(value.effort) && text(value.effort.id) && text(value.effort.name))) return null;
  const facts = value.facts;
  if (facts !== undefined && !(plain(facts) && text(facts.at) && plain(facts.session) && plain(facts.prompt) && (facts.version === null || text(facts.version))
    && (facts.signIn === null || (plain(facts.signIn) && Array.isArray(facts.signIn.args) && text(facts.signIn.label))))) return null;
  if (value.commands !== undefined && !(Array.isArray(value.commands) && value.commands.every(item => plain(item) && text(item.name) && text(item.description)
    && text(item.hint) && Array.isArray(item.aliases)))) return null;
  return value as unknown as RememberedSettings;
}

/** An entry with no session's report yet, for what an `initialize` or a command list says first. */
export const unreported = (): RememberedSettings => ({ at: '', selectors: [], opened: {}, efforts: {} });

/** A remembered entry after one more report of a session's selectors (`opened`: a new session's, before any pick). */
export function remember(previous: RememberedSettings | undefined, list: AgentSelector[], opened: boolean): RememberedSettings {
  const model = list.find(selector => selector.category === 'model');
  const thought = list.find(selector => selector.category === 'thought_level');
  const efforts = { ...(previous?.efforts ?? {}) };
  if (model?.current) {
    delete efforts[model.current];
    efforts[model.current] = thought ? thought.options.map(option => ({ value: option.value, name: option.name })) : [];
  }
  // A list of a few hundred models is kept whole; the effort lists of the models seen last are kept, a thousand at most.
  const kept = Object.entries(efforts).slice(-1000);
  return {
    at: new Date().toISOString(), selectors: list,
    opened: opened ? Object.fromEntries(list.map(selector => [selector.id, selector.current])) : previous?.opened ?? {},
    efforts: Object.fromEntries(kept),
    ...(thought ? { effort: { id: thought.id, name: thought.name } } : previous?.effort ? { effort: previous.effort } : {}),
    ...(previous?.facts ? { facts: previous.facts } : {}), ...(previous?.commands ? { commands: previous.commands } : {}),
  };
}

/**
 * Settings from an agent's selectors: a `session/options` or probe answer, which reports what it starts with as
 * `current`; or a remembered report (`opened`), whose `current` is the last session's, the values it opened with standing
 * for what it starts with instead. One thought level of the model it runs is the effort; the rest stay selectors.
 */
function fromSelectors(list: AgentSelector[], from: AcpSettings['from'], memory: Pick<RememberedSettings, 'opened' | 'efforts' | 'effort'> | null): AcpSettings {
  const model = list.find(selector => selector.category === 'model') ?? null;
  const thought = list.find(selector => selector.category === 'thought_level') ?? null;
  const start = (selector: AgentSelector): string => (memory ? memory.opened[selector.id] ?? '' : selector.current);
  const first = model ? start(model) : '';
  const levelsOf = (value: string) => (model && value === model.current && thought ? thought.options : memory?.efforts[value]);
  const labels: Record<string, string> = {};
  for (const levels of [...Object.values(memory?.efforts ?? {}), thought?.options ?? []]) for (const level of levels) labels[level.value] = level.name;
  const effortOf = thought ? { id: thought.id, name: thought.name } : memory?.effort ?? null;
  // The level the model it starts with runs at: the thought level it opened with.
  const runs = effortOf ? (memory ? memory.opened[effortOf.id] ?? '' : thought?.current ?? '') : '';
  return {
    from,
    models: (model?.options ?? []).map((option): AcpModel => {
      const levels = levelsOf(option.value);
      return {
        id: option.value, value: option.value, model: option.value, displayName: option.name,
        ...(option.description ? { description: option.description } : {}),
        ...(levels ? { supportedEffortLevels: levels.map(level => level.value) } : {}),
        ...(option.value === first ? { isDefault: true as const, ...(runs ? { defaultReasoningEffort: runs } : {}) } : {}),
      };
    }),
    effort: effortOf ? { ...effortOf, labels } : null,
    selectors: list.filter(selector => selector !== model && selector !== thought).map(selector => ({ ...selector, current: start(selector) })),
  };
}

/**
 * What the model menu, the message box and Settings are given: the list read (`read`), the remembered one filling what it
 * leaves out (the agent's own names for its models and values, the model and values it starts with, the effort values of
 * a model the list has none for, the selectors as a session reports them); the remembered one alone where nothing was read.
 */
export function settingsAnswer(read: AcpSettings | null, memory: RememberedSettings | undefined, readAt = 0): AcpSettings | null {
  // An entry no session has reported to (`unreported`: an `initialize`'s facts alone) holds no settings.
  const known = memory?.selectors.length ? fromSelectors(memory.selectors, 'remembered', memory) : null;
  if (!read || !read.models.length) return known && (known.models.length || known.selectors.length || !read) ? known : read;
  if (!known) return read;
  // A session's report is the agent's own word on what it runs: its models and values the list lacks (a provider signed in
  // since, a project's own configuration, which a list read in the home folder does not see) are kept, never dropped by a
  // later read, so that a saved pick of one stays offered; where the report is the newer, its values stand.
  const newer = Date.parse(memory!.at) > readAt;
  const theirs = new Map(known.models.map(row => [row.value, row]));
  const hasDefault = read.models.some(row => row.isDefault);
  const models = read.models.map((row): AcpModel => {
    const mine = theirs.get(row.value);
    if (!mine) return row;
    const runs = mine.defaultReasoningEffort ?? row.defaultReasoningEffort;
    return {
      ...row, displayName: row.provider ? row.displayName : mine.displayName || row.displayName,
      ...(row.supportedEffortLevels === undefined && mine.supportedEffortLevels ? { supportedEffortLevels: mine.supportedEffortLevels } : {}),
      ...(!hasDefault && mine.isDefault ? { isDefault: true as const } : {}),
      ...((row.isDefault || (!hasDefault && mine.isDefault)) && runs ? { defaultReasoningEffort: runs } : {}),
    };
  });
  const listed = new Set(read.models.map(row => row.value));
  models.push(...known.models.filter(row => !listed.has(row.value)));
  const effort = read.effort || known.effort ? {
    id: read.effort?.id ?? known.effort!.id, name: known.effort?.name ?? read.effort!.name,
    labels: { ...(read.effort?.labels ?? {}), ...(known.effort?.labels ?? {}) },
  } : null;
  // A selector as the newer of the two gives it; what it starts with, the session's where known.
  const selectors = [...known.selectors.map(selector => {
    const listed = read.selectors.find(item => item.id === selector.id);
    const [first, second] = newer || !listed ? [selector.options, listed?.options ?? []] : [listed.options, selector.options];
    const values = [...first, ...second.filter(option => !first.some(item => item.value === option.value))];
    return { ...selector, options: values, current: selector.current || listed?.current || '' };
  }), ...read.selectors.filter(selector => !known.selectors.some(item => item.id === selector.id))];
  return { from: read.from, models, effort, selectors, ...(read.providers ? { providers: read.providers } : {}) };
}

// ---- The agents' own list commands ---------------------------------------------------------------------------------

/** OpenCode's and Kilo's effort value names (`formatVariantName`, both `acp/config-option.ts`). */
const variantName = (variant: string): string => variant.split(/[_-]/).map(part => (part ? part.charAt(0).toUpperCase() + part.slice(1) : part)).join(' ');

/**
 * A program's output, run in the home folder with the agent's own environment (`startOf`: as its ACP process has it), its
 * whole process tree ended at `timeout`; rejected with its own words where it fails.
 */
function output(bin: string, args: string[], env: NodeJS.ProcessEnv, timeout: number, folder = os.homedir()): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd: folder, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let size = 0;
    let said = '';
    let settled = false;
    const settle = (error: Error | null, text = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(text);
    };
    // Ended with what runs under it, and settled at once: a descendant that left its tree may hold the pipes open.
    const end = async (why: string) => {
      settle(new Error(why));
      const below = child.pid ? await childProcesses(child.pid).catch(() => [] as number[]) : [];
      for (const pid of [...below, child.pid]) if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* Already gone. */ } }
    };
    const named = `\`${path.basename(bin)} ${args.join(' ')}\``;
    const timer = setTimeout(() => { void end(`${named} did not finish in ${Math.round(timeout / 1000)} s.`); }, timeout);
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 64 * 1024 * 1024) { void end(`${named} printed more than 64 MB.`); return; }
      out.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => { said = (said + chunk.toString('utf8')).slice(-4000); });
    child.on('error', error => { settle(error); });
    child.on('close', code => {
      if (code !== 0) settle(new Error(said.trim() || `${named} ended with ${code}.`));
      else settle(null, Buffer.concat(out).toString('utf8'));
    });
  });
}

/**
 * `<provider>/<model>` lines, each followed by its JSON (`models --verbose`, OpenCode 1.x and its forks, as Orca reads
 * them, `opencode-model-catalog-listing.ts`): its name and its `variants`, whose keys are its effort values.
 */
function modelListing(text: string): { id: string; name: string | null; variants: string[]; cost: unknown }[] {
  const lines = text.split(/\r?\n/);
  const found = new Map<string, { id: string; name: string | null; variants: string[]; cost: unknown }>();
  for (let at = 0; at < lines.length; at++) {
    const id = lines[at].trim();
    const slash = id.indexOf('/');
    if (slash <= 0 || slash === id.length - 1 || /\s/.test(id) || id.startsWith('{')) continue;
    let meta: { name?: unknown; variants?: unknown; cost?: unknown } | null = null;
    if (lines[at + 1]?.startsWith('{')) {
      const from = at + 1;
      let to = from;
      while (to < lines.length && !(lines[to].trimEnd() === '}' || (to === from && lines[to].trimEnd() === '{}'))) to++;
      try { meta = JSON.parse(lines.slice(from, to + 1).join('\n')); } catch { meta = null; }
      at = to;
    }
    const variants = meta?.variants && typeof meta.variants === 'object' && !Array.isArray(meta.variants) ? Object.keys(meta.variants) : [];
    if (!found.has(id)) found.set(id, { id, name: typeof meta?.name === 'string' && meta.name ? meta.name : null, variants, cost: meta?.cost });
  }
  return [...found.values()];
}

/**
 * OpenCode 1.x or Kilo: `models --verbose`, each model's variants its effort values, as their ACP side offers them (the
 * model's variants, OpenCode adding its `default`; it runs `default` where listed, else the first: Orca's
 * `opencode-model-catalog-listing.ts`); and `agent list`'s primary agents, their modes, less the ones both keep hidden
 * (`compaction`, `title`, `summary`, `agent/agent.ts`), the line `<name> (<mode>)` naming no other that is hidden. Ids and
 * names as their ACP side gives them (`acp/config-option.ts`): `model`, `effort` ("Effort"), `mode` ("Session Mode"). The
 * model it starts with and each provider's name from its own server (`openCode1Server`).
 */
async function openCodeLike(bin: string, env: NodeJS.ProcessEnv, appendDefault: boolean, startMode: string, folder: string, kind: ServerKind, own: string): Promise<AcpSettings> {
  // One after the other: each opens the CLI's own database, which two first runs at once found locked.
  const listing = await output(bin, ['models', '--verbose'], env, 90_000, folder);
  const agents = await output(bin, ['agent', 'list'], env, 30_000, folder).catch(() => '');
  const server = await openCode1Server(kind, own, bin, env, folder).catch(() => ({ first: '', names: new Map<string, string>() }));
  const labels: Record<string, string> = {};
  const models = modelListing(listing).map((item): AcpModel => {
    const levels = item.variants.length ? [...new Set([...item.variants, ...(appendDefault ? ['default'] : [])])] : [];
    for (const level of levels) labels[level] = variantName(level);
    const runs = item.variants.includes('default') ? 'default' : item.variants[0];
    const slash = item.id.indexOf('/');
    const provider = providerOf(own, item.id.slice(0, slash), server.names.get(item.id.slice(0, slash)) ?? '');
    const inner = item.id.slice(slash + 1);
    return {
      id: item.id, value: item.id, model: item.id, displayName: item.name ?? inner, provider,
      ...(familyOf(inner) ? { family: familyOf(inner)! } : {}), ...(!provider.plan && costless(item.cost) ? { free: true as const } : {}),
      supportedEffortLevels: levels, ...(runs ? { defaultReasoningEffort: runs } : {}), ...(item.id === server.first ? { isDefault: true as const } : {}),
    };
  });
  const hidden = new Set(['compaction', 'title', 'summary']);
  const listed = [...agents.matchAll(/^(\S[^\n]*?) \((primary|all)\)$/gm)].map(match => match[1]).filter(name => !hidden.has(name));
  // In their ACP side's order (`Agent.list`: the default agent first, then by name; `agent list` puts its own first
  // instead), the default its built-in one (`build`, Kilo's `code`), which a session's report replaces where the user's
  // configuration names another (`settingsAnswer`).
  const others = listed.filter(name => name !== startMode).sort((a, b) => a.localeCompare(b));
  const modes = listed.includes(startMode) ? [startMode, ...others] : others;
  return {
    from: 'list', models, effort: { id: 'effort', name: 'Effort', labels },
    selectors: modes.length ? [{ id: 'mode', name: 'Session Mode', category: 'mode', current: listed.includes(startMode) ? startMode : '', options: modes.map(name => ({ value: name, name, description: null })) }] : [],
    providers: [...new Map(models.map(row => [row.provider!.id, row.provider!])).values()],
  };
}

// ---- OpenCode's and Kilo's own servers (`cli-server.ts`) ----------------------------------------------------------

/** No price: each of its cost entries (2.x a list, 1.x one) is nothing for input and output. */
const costless = (cost: unknown): boolean => {
  const entries = Array.isArray(cost) ? cost : cost && typeof cost === 'object' ? [cost] : [];
  return entries.length > 0 && entries.every(entry => (entry as { input?: unknown }).input === 0 && (entry as { output?: unknown }).output === 0);
};

/**
 * OpenCode 2.x, from its own server (`opencode serve`): the models it has turned on (`GET /api/model`, enabled models of
 * the providers it can use; one turned off in its configuration is absent: `packages/core/src/model.ts`), each one's
 * provider by name (`GET /api/provider`), effort values (`variants`, with the `default` its ACP side adds,
 * `packages/cli/src/acp/catalog.ts`) and price; the model it starts with (`GET /api/model/default`, as its ACP side takes
 * it); its primary agents as modes (`GET /api/agent`, the default first, hidden ones left out), once its catalogue has
 * loaded (`loaded`). In the folder given: a project's own configuration counts.
 */
async function openCode2(bin: string, env: NodeJS.ProcessEnv, folder: string): Promise<AcpSettings> {
  return withServer(SERVERS.opencode2, bin, env, folder, async get => {
    await loaded(get);
    const [models, fallback, providers, agents] = await Promise.all([get('/api/model'), get('/api/model/default'), get('/api/provider'), get('/api/agent')]);
    const names = new Map(listIn(providers).map(item => [textOf(item.id), textOf(item.name)]));
    const start = (fallback as { data?: { id?: unknown; providerID?: unknown } | null } | null)?.data;
    const first = start && typeof start.id === 'string' && typeof start.providerID === 'string' ? `${start.providerID}/${start.id}` : '';
    const labels: Record<string, string> = {};
    const rows = listIn(models).flatMap((item): AcpModel[] => {
      const id = textOf(item.id);
      const providerId = textOf(item.providerID);
      if (!id || !providerId || item.enabled === false || (item.type !== undefined && item.type !== 'chat')) return [];
      const value = `${providerId}/${id}`;
      const provider = providerOf('opencode', providerId, names.get(providerId) ?? '');
      const variants = (Array.isArray(item.variants) ? item.variants : []).map(variant => textOf((variant as { id?: unknown } | null)?.id)).filter(Boolean);
      const levels = variants.length ? [...new Set([...variants, 'default'])] : [];
      for (const level of levels) labels[level] = variantName(level);
      return [{
        id: value, value, model: value, displayName: textOf(item.name) || id, provider,
        ...(familyOf(id) ? { family: familyOf(id)! } : {}), ...(!provider.plan && costless(item.cost) ? { free: true as const } : {}),
        supportedEffortLevels: levels, ...(levels.length ? { defaultReasoningEffort: 'default' } : {}),
        ...(value === first ? { isDefault: true as const } : {}),
      }];
    });
    // Its ACP side starts with the first model where the default is none of its list (`catalog.ts`).
    if (rows.length && !rows.some(row => row.isDefault)) rows[0] = { ...rows[0], isDefault: true };
    const modes = listIn(agents).filter(agent => agent.mode === 'primary' && agent.hidden !== true && textOf(agent.id));
    const used = [...new Set(rows.map(row => row.provider!.id))];
    return {
      from: 'list', models: rows, effort: { id: 'effort', name: 'Effort', labels },
      selectors: modes.length ? [{ id: 'mode', name: 'Session Mode', category: 'mode', current: textOf(modes[0].id),
        options: modes.map(agent => ({ value: textOf(agent.id), name: textOf(agent.name) || textOf(agent.id), description: textOf(agent.description) || null })) }] : [],
      providers: [...new Set([...names.keys(), ...used])].filter(Boolean).map(id => providerOf('opencode', id, names.get(id) ?? '')),
    };
  });
}

/**
 * OpenCode 1.x's or Kilo's own server, for what their list commands leave out: the model their ACP side starts with (the
 * configured `model` where it lists it, else the best of their own provider, `default` of `GET /config/providers`, OpenCode
 * 1.19.6 and Kilo `acp/service.ts` `defaultModelFromConfig`), and each provider's name. Their best model overall, the last
 * fallback, is left to a session's report. Only those fields are read.
 */
async function openCode1Server(kind: ServerKind, own: string, bin: string, env: NodeJS.ProcessEnv, folder: string): Promise<{ first: string; names: Map<string, string> }> {
  return withServer(kind, bin, env, folder, async get => {
    const [config, catalogue] = await Promise.all([get('/config'), get('/config/providers')]);
    const configured = textOf((config as { model?: unknown } | null)?.model);
    const answer = catalogue as { providers?: unknown; default?: unknown } | null;
    const providers = (Array.isArray(answer?.providers) ? answer.providers : []) as { id?: unknown; name?: unknown; models?: unknown }[];
    const names = new Map(providers.map(item => [textOf(item.id), textOf(item.name)]));
    const has = (value: string) => {
      const slash = value.indexOf('/');
      const models = providers.find(item => item.id === value.slice(0, slash))?.models;
      return slash > 0 && Boolean(models && typeof models === 'object' && Object.hasOwn(models, value.slice(slash + 1)));
    };
    const best = textOf((answer?.default as Record<string, unknown> | undefined)?.[own]);
    return { first: configured && has(configured) ? configured : best ? `${own}/${best}` : '', names };
  });
}

/** Pi's thinking levels, in its order (Orca's `PI_THINKING_LEVELS`). */
const PI_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/**
 * Pi, through `pi --mode rpc --no-session` (the program pi-acp runs: its `PI_ACP_PI_COMMAND`, else `pi` beside pi-acp,
 * else found), as Orca reads it (`rpc-model-catalog-probe.ts`, `rpc-model-options.ts`): `get_available_models`, each
 * model's thinking levels from its `reasoning` and `thinkingLevelMap` (`off` alone for one without reasoning, as pi-acp
 * offers it), and `get_state`, the model and level it starts with. Ids, names and value names as pi-acp gives them
 * (`src/acp/agent.ts`): `model`, `<provider>/<name>`; `thought_level` "Thinking", `Thinking: <level>`.
 */
async function pi(acp: string, env: NodeJS.ProcessEnv, folder: string): Promise<AcpSettings> {
  const beside = path.join(path.dirname(acp), 'pi');
  const bin = env.PI_ACP_PI_COMMAND || (fs.existsSync(beside) ? beside : findCommand('pi'));
  if (!bin) throw new Error('Pi\'s own program, `pi`, was not found.');
  const { answers, stderr } = await rpc(bin, ['--mode', 'rpc', '--no-session', '--no-themes'], env, ['get_state', 'get_available_models'], 20_000, folder);
  const state = answers.get('get_state') as { model?: { provider?: unknown; id?: unknown }; thinkingLevel?: unknown } | undefined;
  const listed = (answers.get('get_available_models') as { models?: unknown } | undefined)?.models;
  const first = state?.model && typeof state.model.provider === 'string' && state.model.provider !== 'unknown' && typeof state.model.id === 'string'
    ? `${state.model.provider}/${state.model.id}` : '';
  const labels: Record<string, string> = {};
  const models = (Array.isArray(listed) ? listed : []).flatMap((raw): AcpModel[] => {
    const item = raw as { provider?: unknown; id?: unknown; name?: unknown; reasoning?: unknown; thinkingLevelMap?: Record<string, unknown> };
    if (typeof item?.provider !== 'string' || typeof item.id !== 'string' || !item.provider || !item.id) return [];
    const id = `${item.provider}/${item.id}`;
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : item.id;
    const levels = item.reasoning !== true ? ['off'] : PI_LEVELS.filter(level => {
      const mapped = item.thinkingLevelMap?.[level];
      return mapped !== null && ((level !== 'xhigh' && level !== 'max') || mapped !== undefined);
    });
    for (const level of levels) labels[level] = `Thinking: ${level}`;
    const runs = id === first && typeof state?.thinkingLevel === 'string' && levels.includes(state.thinkingLevel) ? state.thinkingLevel : '';
    const provider = providerOf('pi-acp', item.provider, providerTitle('pi-acp', item.provider));
    return [{
      id, value: id, model: id, displayName: name, provider, ...(familyOf(item.id) ? { family: familyOf(item.id)! } : {}),
      supportedEffortLevels: levels, ...(id === first ? { isDefault: true as const, ...(runs ? { defaultReasoningEffort: runs } : {}) } : {}),
    }];
  });
  const warning = stderr.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07|\r/g, '').trim();
  if (!models.length && warning) throw new Error(warning);
  return {
    from: 'list', models, effort: { id: 'thought_level', name: 'Thinking', labels }, selectors: [],
    providers: [...new Map(models.map(row => [row.provider!.id, row.provider!])).values()],
  };
}

/**
 * Commands to a program speaking Pi's RPC (one JSON object a line, its answers `{ type: 'response', id, data }`), each
 * answer by its command plus collected stderr; the program and everything under it ended once all are answered or at `timeout`.
 */
function rpc(bin: string, args: string[], env: NodeJS.ProcessEnv, commands: string[], timeout: number, folder = os.homedir()): Promise<{ answers: Map<string, unknown>; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd: folder, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const answers = new Map<string, unknown>();
    let buffered = '';
    let said = '';
    let settled = false;
    const finish = async (error: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const below = child.pid ? await childProcesses(child.pid).catch(() => [] as number[]) : [];
      for (const pid of [...below, child.pid]) if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* Already gone. */ } }
      if (error) reject(error); else resolve({ answers, stderr: said });
    };
    const timer = setTimeout(() => { void finish(new Error(said.trim() || `\`${path.basename(bin)}\` did not answer in ${Math.round(timeout / 1000)} s.`)); }, timeout);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffered += chunk;
      let newline: number;
      while ((newline = buffered.indexOf('\n')) !== -1) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        let message: { type?: unknown; id?: unknown; success?: unknown; data?: unknown; error?: unknown } | null = null;
        try { message = JSON.parse(line); } catch { continue; }
        if (message?.type !== 'response' || typeof message.id !== 'string' || !commands.includes(message.id)) continue;
        if (message.success === false) { void finish(new Error(`${message.id}: ${String(message.error ?? 'refused')}`)); return; }
        answers.set(message.id, message.data);
        if (answers.size === commands.length) void finish(null);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => { said = (said + chunk.toString('utf8')).slice(-4000); });
    child.on('error', error => { void finish(error); });
    child.on('close', () => { void finish(new Error(said.trim() || `\`${path.basename(bin)}\` ended before it answered.`)); });
    child.stdin.on('error', () => {});
    for (const type of commands) child.stdin.write(`${JSON.stringify({ id: type, type })}\n`);
  });
}

/**
 * Kiro: `kiro-cli chat --list-models --format json` (https://kiro.dev/docs/reference/cli-commands/), as Orca reads it
 * (`kiro-model-listing.ts`): `{ models: [{ model_id, model_name, description }], default_model }`. Kiro names a model's
 * efforts only in a chat that runs it, so those come from its sessions' reports (`remember`).
 */
async function kiro(bin: string, env: NodeJS.ProcessEnv): Promise<AcpSettings> {
  const answer = JSON.parse(await output(bin, ['chat', '--list-models', '--format', 'json'], env, 60_000)) as { models?: unknown; default_model?: unknown };
  const models = (Array.isArray(answer?.models) ? answer.models : []).flatMap((raw): AcpModel[] => {
    const item = raw as { model_id?: unknown; model_name?: unknown; description?: unknown };
    if (typeof item?.model_id !== 'string' || !item.model_id) return [];
    const name = typeof item.model_name === 'string' && item.model_name.trim() ? item.model_name.trim() : item.model_id;
    return [{
      id: item.model_id, value: item.model_id, model: item.model_id, displayName: name,
      ...(typeof item.description === 'string' && item.description ? { description: item.description } : {}),
      ...(item.model_id === answer.default_model ? { isDefault: true as const } : {}),
    }];
  });
  return { from: 'list', models, effort: null, selectors: [] };
}

/**
 * Cursor's `cursor/list_available_models` answer (asked before any session, `acp.ts` `readAcpSettings`), as Orca reads it
 * (`cursor-model-catalog.ts`): `{ models: [{ value, name, configOptions }] }`, each model's own options its effort (its
 * longest thought level, Orca's `acpEffortOption`), whose `currentValue` is that model's own default.
 */
function cursorModels(answer: unknown): AcpSettings {
  const listed = (answer as { models?: unknown } | null)?.models;
  const labels: Record<string, string> = {};
  const effort: { id?: string; name?: string } = {};
  const models = (Array.isArray(listed) ? listed : []).flatMap((raw): AcpModel[] => {
    const item = raw as { value?: unknown; name?: unknown; configOptions?: unknown };
    if (typeof item?.value !== 'string' || !item.value) return [];
    const thought = selectorsIn(item.configOptions).filter(selector => selector.category === 'thought_level')
      .sort((a, b) => b.options.length - a.options.length)[0];
    if (thought) {
      effort.id ??= thought.id;
      effort.name ??= thought.name;
      for (const option of thought.options) labels[option.value] = option.name;
    }
    return [{
      id: item.value, value: item.value, model: item.value, displayName: typeof item.name === 'string' && item.name ? item.name : item.value,
      supportedEffortLevels: thought ? thought.options.map(option => option.value) : [],
      ...(thought?.current ? { defaultReasoningEffort: thought.current } : {}),
    }];
  });
  return { from: 'list', models, effort: effort.id ? { id: effort.id, name: effort.name ?? 'Effort', labels } : null, selectors: [] };
}

/** Each list command or RPC by its name (`HarnessSettings.list`); Cursor's is a method of its ACP process (`readSources`). */
const LISTS: Record<Exclude<NonNullable<HarnessSettings['list']>, 'cursor'>, (bin: string, env: NodeJS.ProcessEnv, folder: string) => Promise<AcpSettings>> = {
  // OpenCode 2.x has no `models --verbose` ("Unrecognized flag"); its own server answers instead (`openCode2`).
  opencode: async (bin, env, folder) => ((await majorVersion(bin, env) ?? 0) >= 2
    ? openCode2(bin, env, folder) : openCodeLike(bin, env, true, 'build', folder, SERVERS.opencode1, 'opencode')),
  kilo: (bin, env, folder) => openCodeLike(bin, env, false, 'code', folder, SERVERS.kilo, 'kilo'),
  pi,
  kiro: (bin, env) => kiro(bin, env),
};

/**
 * One reading of an agent's sources, in their order: `session/options` (with `initialize`, in its own process); its list
 * command's answer where it names any model; else the probe, for an agent declared for one.
 * Null where none gives one, with what failed.
 */
async function readSources(info: AgentInfo, folder: string): Promise<{ value: AcpSettings | null; error: string | null }> {
  const bin = info.command!;
  const own = info.custom ? null : harnessSettings(info.id);
  const home = folder;
  const list = own?.list && own.list !== 'cursor' ? LISTS[own.list] : null;
  const extension = own?.list === 'cursor' ? 'cursor/list_available_models' : undefined;
  const probe = Boolean(own?.probe) && !list;
  const failed: string[] = [];
  const said = (error: unknown) => { failed.push((error as Error)?.message || String(error)); return null; };
  // Its ACP process is started where it may offer `session/options`, as its `initialize` last said this run, or where it
  // is asked for its list or probed; otherwise not, every 5 minutes, only to ask again.
  const program = `${info.id}\0${bin}\0${info.args.join('\0')}`;
  const ask = !noOptions.has(program) || Boolean(extension) || probe;
  // In turn, not at once: an agent's processes share its own database (OpenCode's and Kilo's found it locked).
  const first = ask ? await readAcpSettings(info.id, bin, info.args, home, { probe, extension }).catch(said) : null;
  if (first && first.from !== 'options') noOptions.add(program);
  if (first?.from === 'options') return { value: fromSelectors(first.selectors, 'options', null), error: null };
  let listed = first?.from === 'extension' ? cursorModels(first.answer) : null;
  if (!listed?.models.length && list) listed = await list(bin, startOf(info.id, bin, info.args).env, folder).catch(said);
  if (listed?.models.length) return { value: listed, error: null };
  if (first?.from === 'probe') return { value: fromSelectors(first.selectors, 'probe', null), error: null };
  if (list && own?.probe) {
    const probed = await readAcpSettings(info.id, bin, info.args, home, { probe: true }).catch(said);
    if (probed?.from === 'options' || probed?.from === 'probe') {
      const settings = fromSelectors(probed.selectors, probed.from, null);
      // Only treat an empty probe as a clean success when the primary list command did not report an actionable error.
      if (settings.models.length || !failed.length) return { value: settings, error: null };
      listed ??= settings;
    }
  }
  // Each failure once: the same words from two sources (its ACP process and its list command print one stack trace) kept
  // where they are fullest.
  const unique = [...new Set(failed.map(text => text.trim()))];
  const once = unique.filter(text => !unique.some(other => other !== text && other.includes(text)));
  return { value: listed, error: once.length ? once.join('\n') : null };
}

/** The programs (agent, command, arguments) whose `initialize` advertised no `session/options` this run. */
const noOptions = new Set<string>();
/**
 * Each agent's reading in a folder (`agent\0folder`: the home folder, or a project's whose own configuration of the agent
 * counts), or the one under way, with the last that finished before it; `stamp`, its own files' modification times as it
 * ended (`stampOf`), so the reading's own writes are not taken for a change.
 */
type Read = { value: AcpSettings | null; error: string | null; at: number };
interface Reading {
  at: number; stamp: string; read: Promise<Read>; done?: Read; last?: Read;
  /** True once at least one caller hit its deadline and received `pending: true`; fires `onSettled` when `read` finishes. */
  sawPending: boolean;
  onSettled: Set<() => void>;
}
const readings = new Map<string, Reading>();

// ---- The agents' own files, by modification time only ---------------------------------------------------------------

const xdg = (variable: string, fallback: string): string => process.env[variable] || path.join(os.homedir(), fallback);
/**
 * The files an agent keeps its sign-ins, providers and model choices in, by path alone: Poly never opens them, it only
 * reads when they were last changed, so that a provider signed in or a model turned on anywhere (its own terminal too) is
 * read again. `watched`, files a change of which is told to open views at once (`settings-service.ts`); `asked`, files
 * that change with every turn as well (OpenCode 2.x's database, which holds its sign-ins), compared only when a view asks.
 * OpenCode: `opencode.json`, `opencode.jsonc`, `config.json`, its CLI's `cli.json` in `$OPENCODE_CONFIG_DIR` or
 * `$XDG_CONFIG_HOME/opencode`, `$OPENCODE_CONFIG`; 1.x's `auth.json`, 2.x's `opencode.db` in `$XDG_DATA_HOME/opencode`
 * (`packages/cli/src/database-path.ts`, `config/discovery.ts`); `model.json`, its recent models, in `$XDG_STATE_HOME/opencode`.
 * Kilo: the same of `kilo` with `kilo.json` and `kilo.jsonc` (`config/config.ts`, `auth/index.ts`). Pi: `auth.json`,
 * `settings.json` (its `enabledModels`) and `models.json` in `$PI_CODING_AGENT_DIR` or `~/.pi/agent` (`src/config.ts`).
 */
export function agentFiles(agent: string): { watched: string[]; asked: string[] } {
  const config = (name: string, own?: string) => (own ? process.env[own] : undefined) || path.join(xdg('XDG_CONFIG_HOME', '.config'), name);
  const data = (name: string) => path.join(xdg('XDG_DATA_HOME', path.join('.local', 'share')), name);
  const state = (name: string) => path.join(xdg('XDG_STATE_HOME', path.join('.local', 'state')), name);
  if (agent === 'opencode') {
    const folder = config('opencode', 'OPENCODE_CONFIG_DIR');
    const db = process.env.OPENCODE_DB || path.join(data('opencode'), 'opencode.db');
    return {
      watched: [...['opencode.json', 'opencode.jsonc', 'config.json', 'cli.json'].map(name => path.join(folder, name)),
        ...(process.env.OPENCODE_CONFIG ? [process.env.OPENCODE_CONFIG] : []), path.join(data('opencode'), 'auth.json')],
      asked: [db, `${db}-wal`, path.join(state('opencode'), 'model.json')],
    };
  }
  if (agent === 'kilo') {
    const folder = config('kilo', 'KILO_CONFIG_DIR');
    return {
      watched: [...['kilo.json', 'kilo.jsonc', 'opencode.json', 'opencode.jsonc', 'config.json'].map(name => path.join(folder, name)),
        ...(process.env.KILO_CONFIG ? [process.env.KILO_CONFIG] : []), path.join(data('kilo'), 'auth.json')],
      asked: [path.join(state('kilo'), 'model.json')],
    };
  }
  if (agent === 'pi-acp') {
    const folder = process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent');
    return { watched: ['auth.json', 'settings.json', 'models.json'].map(name => path.join(folder, name)), asked: [] };
  }
  return { watched: [], asked: [] };
}
/** The names of an agent's own configuration in a project's folder (OpenCode's and Kilo's `opencode.json`, Pi's `.pi`). */
const PROJECT_FILES: Record<string, string[]> = {
  opencode: ['opencode.json', 'opencode.jsonc', '.opencode'],
  kilo: ['kilo.json', 'kilo.jsonc', 'opencode.json', 'opencode.jsonc', '.kilo', '.kilocode', '.opencode'],
  'pi-acp': [path.join('.pi', 'settings.json'), path.join('.pi', 'models.json')],
};
/**
 * The folder of a project's own configuration of the agent: the workspace or the nearest folder above it, short of the home
 * folder, that holds one (as OpenCode looks up to its worktree's root); null where none does.
 */
export function projectFolder(agent: string, workspace: string | undefined): string | null {
  const names = PROJECT_FILES[agent];
  if (!names || !workspace || !path.isAbsolute(workspace)) return null;
  const home = os.homedir();
  for (let folder = path.resolve(workspace); folder !== home && folder !== path.dirname(folder); folder = path.dirname(folder)) {
    if (names.some(name => fs.existsSync(path.join(folder, name)))) return folder;
  }
  return null;
}
/** Each file's modification time, 0 where it is not there: by `stat` alone. */
function stampOf(files: string[]): string {
  return files.map(file => { try { return String(fs.statSync(file).mtimeMs); } catch { return '0'; } }).join(',');
}
const filesFor = (agent: string, folder: string | null): string[] => {
  const own = agentFiles(agent);
  return [...own.watched, ...own.asked, ...(folder ? (PROJECT_FILES[agent] ?? []).map(name => path.join(folder, name)) : [])];
};
/** How long a reading stands before the next request reads again (T3 Code's 5 minutes), still answering meanwhile. */
const FRESH_MS = 5 * 60_000;
/** How long a request waits for a reading under way before it answers with what is known, marked `pending`. */
const WAIT_MS = 1500;
/**
 * How long the page's second ask (`wait`) waits for a reading under way: 20 times the first, enough for a slow agent's own
 * list (Kilo's 13 s), short enough that the page stops waiting in half a minute at most; what is known answers after it,
 * marked `pending`, and the reading goes on in the engine for the next ask.
 */
const WAIT_LONG_MS = 30_000;
/**
 * A reading that finished this recently answers a `refresh` too: one provider connect asks twice (the page's own read and
 * `refreshLists`), the second right after the first, and it must not throw away the reading the first just finished. Two
 * seconds covers that burst and stays far under `FRESH_MS`, so a later refresh still reads again.
 */
const RECENT_MS = 2_000;

/** Forgets the readings, an agent's or all: a program or an added agent changed in Settings (`invalidateAgentProbes`). */
export function forgetAcpSettings(agent?: string): void {
  for (const key of [...readings.keys()]) if (!agent || key.startsWith(`${agent}\0`)) readings.delete(key);
  for (const program of noOptions) if (!agent || program.startsWith(`${agent}\0`)) noOptions.delete(program);
}

/** What an offered agent's model labels put between provider and model (`HarnessSettings.split`), else null. */
function splitOf(agent: string): string | null {
  const own = harnessSettings(agent);
  return own?.split ?? (own?.list === 'opencode' || own?.list === 'kilo' ? ' / ' : own?.list === 'pi' ? '/' : null);
}
/**
 * A model of the agent's own session report, which names its provider in its label (OpenCode's and Kilo's
 * `<provider name> / <model name>`, `acp/config-option.ts`; pi-acp's and MiMo Code's `<provider>/<model name>`), with that
 * provider apart, under its one name (`providerName`).
 */
function apart(row: AcpModel, split: string | null, agent: string): AcpModel {
  const slash = row.value.indexOf('/');
  const at = split ? row.displayName.indexOf(split) : -1;
  if (row.provider || !split || slash <= 0 || at <= 0) return row;
  const id = row.value.slice(0, slash);
  const said = row.displayName.slice(0, at);
  return { ...row, displayName: row.displayName.slice(at + split.length), provider: providerOf(agent, id, said === id ? providerTitle('pi-acp', id) : said) };
}

/**
 * An ACP agent's settings for the model menu, the message box and Settings (`GET /api/providers/:agent/models`): read
 * again where none was, at `refresh`, once 5 minutes old, or once one of its own files changed since (`agentFiles`, by
 * modification time), the last answering meanwhile; a request waits for a reading under way 1.5 s at most (`wait`: half
 * a minute), then answers with what is known, `pending` (Kilo's `models` takes 13 s), and the page asks once more with
 * `wait`. Read in the home folder, or in `workspace`'s project where that holds the agent's own configuration
 * (`projectFolder`). Its models carry each one's provider, effort values and price; `effort` names the selector a pick of
 * effort goes under; `selectors`, the mode and other choices; `providers`, those it has connected. `error`: what failed,
 * where nothing was found.
 */
export async function acpModels(info: AgentInfo, memory: RememberedSettings | undefined,
  { refresh = false, wait = false, force = false, workspace, onSettled }: {
    refresh?: boolean; wait?: boolean; force?: boolean; workspace?: string; onSettled?: () => void;
  } = {}): Promise<Record<string, unknown>> {
  const project = projectFolder(info.id, workspace);
  const folder = project ?? os.homedir();
  const key = `${info.id}\0${folder}`;
  const stamp = stampOf(filesFor(info.id, project));
  let reading = readings.get(key);
  // A successful reading that finished a moment ago answers an automatic `refresh` too (`RECENT_MS`), while an explicit
  // `force` (user Refresh click) or a failed reading (`done.error`) always re-reads.
  const recent = Boolean(reading?.done && !reading.done.error && Date.now() - reading.done.at <= RECENT_MS);
  if (info.command && (!reading || ((refresh || force) && reading.done && (force || !recent)) || Date.now() - reading.at > FRESH_MS || (reading.done && reading.stamp !== stamp))) {
    const last = reading ? reading.done ?? reading.last : undefined;
    const read = readSources(info, folder).catch(error => ({ value: null, error: (error as Error).message }))
      .then((done): Read => ({ ...done, at: Date.now() }));
    const next: Reading = { at: Date.now(), stamp, read, sawPending: false, onSettled: new Set(), ...(last ? { last } : {}) };
    // Its files' times are taken again once the reading is done: reading starts the agent's own server, which writes its
    // own files (OpenCode 2.x's `opencode.db` at every start), and that is no change of the user's to read again for.
    next.read.then(done => {
      next.stamp = stampOf(filesFor(info.id, project));
      next.done = done;
      if (readings.get(key) === next && next.sawPending) {
        const callbacks = [...next.onSettled];
        next.onSettled.clear();
        for (const callback of callbacks) {
          try { callback(); } catch { /* Listener failure must not break settlement. */ }
        }
      }
    });
    readings.set(key, next);
    reading = next;
  }
  const later = Symbol('later');
  // Its second ask (`wait`) waits longer, but never without a deadline: what is known answers when it passes, marked
  // `pending`, as the first ask does, and the reading goes on in the engine, notifying `onSettled` once it finishes.
  let timer: NodeJS.Timeout | undefined;
  const settled = !reading ? null
    : await Promise.race([reading.read, new Promise<typeof later>(resolve => { timer = setTimeout(() => resolve(later), wait ? WAIT_LONG_MS : WAIT_MS).unref(); })]);
  if (timer) clearTimeout(timer);
  const pending = settled === later;
  if (pending && reading) {
    if (reading.done) {
      if (onSettled) queueMicrotask(onSettled);
    } else {
      reading.sawPending = true;
      if (onSettled) reading.onSettled.add(onSettled);
    }
  }
  const got = pending ? reading?.last ?? null : settled as Read | null;
  const answer = settingsAnswer(got?.value ?? null, memory, got?.at ?? 0);
  const split = info.custom ? null : splitOf(info.id);
  const models = (answer?.models ?? []).map(row => apart(row, split, info.id))
    .map(row => (row.provider ? { ...row, providerName: row.provider.name, ...(row.provider.plan ? { plan: true as const } : {}) } : row));
  const providers = [...new Map([...(answer?.providers ?? []), ...models.flatMap(row => (row.provider ? [row.provider] : []))].map(item => [item.id, item])).values()];
  return {
    models, effort: answer?.effort ?? null, selectors: answer?.selectors ?? [], from: answer?.from ?? null, source: 'provider',
    ...(providers.length ? { providers } : {}),
    ...(pending ? { pending: true } : {}),
    ...(!answer?.models.length && !pending && got?.error ? { error: got.error } : {}),
    ...(!info.command ? { error: `${info.name}'s program was not found.` } : {}),
  };
}
