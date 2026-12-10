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
import { findCommand } from './binaries.ts';
import type { AgentInfo, AgentSelector } from './contract.ts';
import { childProcesses } from './platform/index.ts';
import { harnessSettings, type HarnessSettings } from './providers.ts';

/** A model as the model menu lists it, in the shape of Claude's and Codex's lists (`model-picker.js` `rowsOf`, `levels`). */
export interface AcpModel {
  id: string; value: string; model: string; displayName: string; description?: string;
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
  return value as unknown as RememberedSettings;
}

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
  const known = memory ? fromSelectors(memory.selectors, 'remembered', memory) : null;
  if (!read || !read.models.length) return known && (known.models.length || known.selectors.length || !read) ? known : read;
  if (!known) return read;
  // A session's report made after the list was read is the newer word: its models the list lacks (a provider signed in
  // since) are added, and its selectors' values stand; an older report only names what the list leaves out.
  const newer = Date.parse(memory!.at) > readAt;
  const theirs = new Map(known.models.map(row => [row.value, row]));
  const hasDefault = read.models.some(row => row.isDefault);
  const models = read.models.map((row): AcpModel => {
    const mine = theirs.get(row.value);
    if (!mine) return row;
    const runs = mine.defaultReasoningEffort ?? row.defaultReasoningEffort;
    return {
      ...row, displayName: mine.displayName || row.displayName,
      ...(row.supportedEffortLevels === undefined && mine.supportedEffortLevels ? { supportedEffortLevels: mine.supportedEffortLevels } : {}),
      ...(!hasDefault && mine.isDefault ? { isDefault: true as const } : {}),
      ...((row.isDefault || (!hasDefault && mine.isDefault)) && runs ? { defaultReasoningEffort: runs } : {}),
    };
  });
  if (newer) models.push(...known.models.filter(row => !read.models.some(item => item.value === row.value)));
  const effort = read.effort || known.effort ? {
    id: read.effort?.id ?? known.effort!.id, name: known.effort?.name ?? read.effort!.name,
    labels: { ...(read.effort?.labels ?? {}), ...(known.effort?.labels ?? {}) },
  } : null;
  // A selector as the newer of the two gives it; what it starts with, the session's where known.
  const selectors = [...known.selectors.map(selector => {
    const listed = read.selectors.find(item => item.id === selector.id);
    const values = newer || !listed ? selector.options : listed.options;
    return { ...selector, options: values, current: selector.current || listed?.current || '' };
  }), ...read.selectors.filter(selector => !known.selectors.some(item => item.id === selector.id))];
  return { from: read.from, models, effort, selectors };
}

// ---- The agents' own list commands ---------------------------------------------------------------------------------

/** OpenCode's and Kilo's effort value names (`formatVariantName`, both `acp/config-option.ts`). */
const variantName = (variant: string): string => variant.split(/[_-]/).map(part => (part ? part.charAt(0).toUpperCase() + part.slice(1) : part)).join(' ');

/**
 * A program's output, run in the home folder with the agent's own environment (`startOf`: as its ACP process has it), its
 * whole process tree ended at `timeout`; rejected with its own words where it fails.
 */
function output(bin: string, args: string[], env: NodeJS.ProcessEnv, timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd: os.homedir(), env, stdio: ['ignore', 'pipe', 'pipe'] });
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
function modelListing(text: string): { id: string; name: string | null; variants: string[] }[] {
  const lines = text.split(/\r?\n/);
  const found = new Map<string, { id: string; name: string | null; variants: string[] }>();
  for (let at = 0; at < lines.length; at++) {
    const id = lines[at].trim();
    const slash = id.indexOf('/');
    if (slash <= 0 || slash === id.length - 1 || /\s/.test(id) || id.startsWith('{')) continue;
    let meta: { name?: unknown; variants?: unknown } | null = null;
    if (lines[at + 1]?.startsWith('{')) {
      const from = at + 1;
      let to = from;
      while (to < lines.length && !(lines[to].trimEnd() === '}' || (to === from && lines[to].trimEnd() === '{}'))) to++;
      try { meta = JSON.parse(lines.slice(from, to + 1).join('\n')); } catch { meta = null; }
      at = to;
    }
    const variants = meta?.variants && typeof meta.variants === 'object' && !Array.isArray(meta.variants) ? Object.keys(meta.variants) : [];
    if (!found.has(id)) found.set(id, { id, name: typeof meta?.name === 'string' && meta.name ? meta.name : null, variants });
  }
  return [...found.values()];
}

/**
 * OpenCode 1.x or Kilo: `models --verbose`, each model's variants its effort values, as their ACP side offers them (the
 * model's variants, OpenCode adding its `default`; it runs `default` where listed, else the first: Orca's
 * `opencode-model-catalog-listing.ts`); and `agent list`'s primary agents, their modes, less the ones both keep hidden
 * (`compaction`, `title`, `summary`, `agent/agent.ts`), the line `<name> (<mode>)` naming no other that is hidden. Ids and
 * names as their ACP side gives them (`acp/config-option.ts`): `model`, `effort` ("Effort"), `mode` ("Session Mode").
 */
async function openCodeLike(bin: string, env: NodeJS.ProcessEnv, appendDefault: boolean, startMode: string): Promise<AcpSettings> {
  // One after the other: each opens the CLI's own database, which two first runs at once found locked.
  const listing = await output(bin, ['models', '--verbose'], env, 90_000);
  const agents = await output(bin, ['agent', 'list'], env, 30_000).catch(() => '');
  const labels: Record<string, string> = {};
  const models = modelListing(listing).map((item): AcpModel => {
    const levels = item.variants.length ? [...new Set([...item.variants, ...(appendDefault ? ['default'] : [])])] : [];
    for (const level of levels) labels[level] = variantName(level);
    const runs = item.variants.includes('default') ? 'default' : item.variants[0];
    const provider = item.id.slice(0, item.id.indexOf('/'));
    return {
      id: item.id, value: item.id, model: item.id, displayName: item.name ? `${provider}/${item.name}` : item.id,
      supportedEffortLevels: levels, ...(runs ? { defaultReasoningEffort: runs } : {}),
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
  };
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
async function pi(acp: string, env: NodeJS.ProcessEnv): Promise<AcpSettings> {
  const beside = path.join(path.dirname(acp), 'pi');
  const bin = env.PI_ACP_PI_COMMAND || (fs.existsSync(beside) ? beside : findCommand('pi'));
  if (!bin) throw new Error('Pi\'s own program, `pi`, was not found.');
  const answers = await rpc(bin, ['--mode', 'rpc', '--no-session', '--no-themes'], env, ['get_state', 'get_available_models'], 20_000);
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
    return [{
      id, value: id, model: id, displayName: name === item.id ? `${item.id} (${item.provider})` : `${item.provider}/${name}`,
      supportedEffortLevels: levels, ...(id === first ? { isDefault: true as const, ...(runs ? { defaultReasoningEffort: runs } : {}) } : {}),
    }];
  });
  return { from: 'list', models, effort: { id: 'thought_level', name: 'Thinking', labels }, selectors: [] };
}

/**
 * Commands to a program speaking Pi's RPC (one JSON object a line, its answers `{ type: 'response', id, data }`), each
 * answer by its command; the program and everything under it ended once all are answered or at `timeout`.
 */
function rpc(bin: string, args: string[], env: NodeJS.ProcessEnv, commands: string[], timeout: number): Promise<Map<string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd: os.homedir(), env, stdio: ['pipe', 'pipe', 'pipe'] });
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
      if (error) reject(error); else resolve(answers);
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
const LISTS: Record<Exclude<NonNullable<HarnessSettings['list']>, 'cursor'>, (bin: string, env: NodeJS.ProcessEnv) => Promise<AcpSettings>> = {
  opencode: (bin, env) => openCodeLike(bin, env, true, 'build'),
  kilo: (bin, env) => openCodeLike(bin, env, false, 'code'),
  pi,
  kiro,
};

/**
 * One reading of an agent's sources, in their order: `session/options` (with `initialize`, in its own process); its list
 * command's answer where it names any model; else the probe, for an agent declared for one.
 * Null where none gives one, with what failed.
 */
async function readSources(info: AgentInfo): Promise<{ value: AcpSettings | null; error: string | null }> {
  const bin = info.command!;
  const own = info.custom ? null : harnessSettings(info.id);
  const home = os.homedir();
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
  if (!listed?.models.length && list) listed = await list(bin, startOf(info.id, bin, info.args).env).catch(said);
  if (listed?.models.length) return { value: listed, error: null };
  if (first?.from === 'probe') return { value: fromSelectors(first.selectors, 'probe', null), error: null };
  if (list && own?.probe) {
    const probed = await readAcpSettings(info.id, bin, info.args, home, { probe: true }).catch(said);
    if (probed?.from === 'options' || probed?.from === 'probe') return { value: fromSelectors(probed.selectors, probed.from, null), error: null };
  }
  // Each failure once: the same words from two sources (its ACP process and its list command print one stack trace) kept
  // where they are fullest.
  const unique = [...new Set(failed.map(text => text.trim()))];
  const once = unique.filter(text => !unique.some(other => other !== text && other.includes(text)));
  return { value: listed, error: once.length ? once.join('\n') : null };
}

/** The programs (agent, command, arguments) whose `initialize` advertised no `session/options` this run. */
const noOptions = new Set<string>();
/** Each agent's reading, or the one under way, with the last that finished before it. */
type Read = { value: AcpSettings | null; error: string | null; at: number };
interface Reading { at: number; read: Promise<Read>; done?: Read; last?: Read }
const readings = new Map<string, Reading>();
/** How long a reading stands before the next request reads again (T3 Code's 5 minutes), still answering meanwhile. */
const FRESH_MS = 5 * 60_000;
/** How long a request waits for a reading under way before it answers with what is known, marked `pending`. */
const WAIT_MS = 1500;

/** Forgets the readings, an agent's or all: a program or an added agent changed in Settings (`invalidateAgentProbes`). */
export function forgetAcpSettings(agent?: string): void {
  if (agent) readings.delete(agent);
  else readings.clear();
  for (const program of noOptions) if (!agent || program.startsWith(`${agent}\0`)) noOptions.delete(program);
}

/**
 * An ACP agent's settings for the model menu, the message box and Settings (`GET /api/providers/:agent/models`): read
 * again where none was, at `refresh`, or once 5 minutes old, the last answering meanwhile; a request waits for a reading
 * under way 1.5 s at most (`wait`: until it ends), then answers with what is known, `pending` (Kilo's `models` takes 13 s),
 * and the page asks once more with `wait`. Its models carry each one's effort values; `effort` names the selector a pick of
 * effort goes under; `selectors`, the mode and other choices. `error`: what failed, where nothing was found.
 */
export async function acpModels(info: AgentInfo, memory: RememberedSettings | undefined, { refresh = false, wait = false }: { refresh?: boolean; wait?: boolean } = {}): Promise<Record<string, unknown>> {
  let reading = readings.get(info.id);
  if (info.command && (!reading || (refresh && reading.done) || Date.now() - reading.at > FRESH_MS)) {
    const last = reading ? reading.done ?? reading.last : undefined;
    const read = readSources(info).catch(error => ({ value: null, error: (error as Error).message }))
      .then((done): Read => ({ ...done, at: Date.now() }));
    const next: Reading = { at: Date.now(), read, ...(last ? { last } : {}) };
    next.read.then(done => { next.done = done; });
    readings.set(info.id, next);
    reading = next;
  }
  const later = Symbol('later');
  const settled = !reading ? null
    : wait ? await reading.read
      : await Promise.race([reading.read, new Promise<typeof later>(resolve => { setTimeout(() => resolve(later), WAIT_MS).unref(); })]);
  const pending = settled === later;
  const got = pending ? reading?.last ?? null : settled as Read | null;
  const answer = settingsAnswer(got?.value ?? null, memory, got?.at ?? 0);
  return {
    models: answer?.models ?? [], effort: answer?.effort ?? null, selectors: answer?.selectors ?? [], from: answer?.from ?? null, source: 'provider',
    ...(pending ? { pending: true } : {}),
    ...(!answer?.models.length && !pending && got?.error ? { error: got.error } : {}),
    ...(!info.command ? { error: `${info.name}'s program was not found.` } : {}),
  };
}
