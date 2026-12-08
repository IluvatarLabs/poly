// Pure log-derivation, session choice, `<poly-note>` delta calculation, and selection helpers.
// Zero mutable engine state; preserves harness-switch invariants byte-for-byte.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { toGiveBack } from '../codex.ts';
import {
  AGENTS, type Agent, type AgentState, type BriefKind, type ChatSummary, type FollowUp, type FollowUpFrom, type LogRecord,
  type OwnSettings, type PlanStep, type Selection, type SessionMode,
} from '../contract.ts';
import { claudeProvider, claudeProviderKey, claudeTurnProvider } from '../final-machines/permissions.ts';
import { codexModel, makerListFile } from '../final-machines/provider-catalogue.ts';
import { parse as parseToml } from 'smol-toml';
import { codexHome } from '../../server/explorer.ts';
import { cutOutput } from '../turn.ts';
import type { WorkerConfig } from '../worker-types.ts';
import {
  EFFORTS, KEPT_OUTPUT, SELECTION_FIELDS, invalid, isNative, isTranscript,
  type Of, type OwnRead, type OwnRecord,
} from './engine-types.ts';

export const claudeServerName = (name: string): string => name.replace(/[^a-zA-Z0-9_-]/g, '_');

export const gone = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ESRCH' || (code === 'EPERM' && process.platform === 'darwin');
};

export const titleOf = (text: string): string => {
  const chars = [...text.trim()];
  return chars.length > 64 ? `${chars.slice(0, 63).join('').trimEnd()}…` : chars.join('');
};

export const sameOptions = (a?: Record<string, string>, b?: Record<string, string>): boolean =>
  JSON.stringify(Object.entries(a ?? {}).sort()) === JSON.stringify(Object.entries(b ?? {}).sort());

export const chosen = (selection: Partial<Selection>, field: (typeof SELECTION_FIELDS)[number]) =>
  (field === 'speed' ? selection.speed ?? null : field === 'plan' ? selection.plan === true : selection[field]);

export const sameSelection = (a: Selection, b: Selection): boolean =>
  SELECTION_FIELDS.every(field => chosen(a, field) === chosen(b, field)) && sameOptions(a.options, b.options);

export const givenMode = (selection: Selection): string | null =>
  (selection.access === 'read' || selection.plan === true ? 'plan'
    : selection.approval === 'ask' ? 'default' : selection.approval === 'auto' ? 'auto' : selection.approval === 'full' ? 'bypassPermissions' : null);

export function lastOf(end: { status: string; category: string | null } | null): ChatSummary['last'] {
  if (!end) return null;
  if (end.status === 'completed') return 'completed';
  if (end.status === 'interrupted') return end.category === 'restart' ? 'cut' : 'stopped';
  return end.category === 'limit' ? 'limit' : 'failed';
}

export const shellOf = (agent: Agent, text: string | null): string | null =>
  (agent === 'codex' && text?.startsWith('!') && !/^!\d+(?:\s|$)/.test(text) ? text.slice(1) : null);

// A Codex process on a maker's provider reads that provider's table (its address and key) and its model list once, at its
// start: one whose table or list changed since (edited or removed) is started again at its chat's next turn, so the turn
// runs on what they now say, or fails in Codex's own words where the provider is gone. Any other write to `config.toml`,
// Codex's own among them, leaves it running. The table holds the key, so it is compared by a hash kept in memory alone;
// and, second, by a hash of it without its key, by which `src/engine.ts` `give` detects a key-only rotation.
// Both carry the count of Saves in Codex's dialog that changed the table (`codexSaved`):
// a Save that changed only the key looks in the file like a rotation, so the Save records it directly and ends the
// existing process cleanly.
const codexSaves = new Map<string, number>();
/** A Save in Codex's dialog (`settings-service.ts` `nativeConfig`) that changed provider `id`'s table, counted in this
 *  engine's memory: the engine that holds the processes of this machine's Codex. */
export const codexSaved = (id: string): void => { codexSaves.set(id, (codexSaves.get(id) ?? 0) + 1); };
const codexProviderStamps = (id: string): [string, string] => {
  let table = 'unread';
  let keyless = 'unread';
  const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  try {
    const parsed = parseToml(fs.readFileSync(path.join(codexHome(), 'config.toml'), 'utf8')) as { model_providers?: Record<string, unknown> };
    const own = parsed.model_providers?.[id] ?? null;
    table = hash(own);
    keyless = hash(own && typeof own === 'object' ? { ...own, experimental_bearer_token: undefined } : own);
  } catch { /* An unreadable file: the same stamp while it stays so. */ }
  let list = '';
  try { const { mtimeMs, size } = fs.statSync(makerListFile(id)); list = `${mtimeMs}:${size}`; } catch { /* No list. */ }
  const saves = codexSaves.get(id) ?? 0;
  return [`${table}:${list}:${saves}`, `${keyless}:${list}:${saves}`];
};
/**
 * Whether a Codex model (`codexModel`) names a provider that Codex's configuration no longer defines:
 * removed since a turn ran on it. Checks every config layer Codex reads (`codex-rs/config/src/loader/mod.rs`
 * `load_config_layers_state`): its packaged defaults define none (`config/defaults.toml`); the system's
 * `/etc/codex/config.toml`, the user's `config.toml` (where Poly writes a maker's table; a profile's file only by `--profile`,
 * which Poly never passes) and the legacy `/etc/codex/managed_config.toml` are read here; a project's `.codex` may define
 * none (`PROJECT_LOCAL_CONFIG_DENYLIST`). Where a layer Poly cannot read is in force, macOS managed preferences
 * (`loader/macos.rs`, `com.openai.codex`) or a workspace's cloud bundle (its cache, `cloud-config/src/cache.rs`), or a file
 * cannot be read or parsed, it is not known, and nothing is called gone. False for any other model; no layer at all
 * defines none. Read again only when a file's time or size changes.
 */
let providersRead: { stamp: string; ids: ReadonlySet<string> | null } | null = null;
const CODEX_LAYERS = (): string[] => ['/etc/codex/config.toml', path.join(codexHome(), 'config.toml'), '/etc/codex/managed_config.toml'];
const unreadLayer = (): boolean => {
  const managed = '/Library/Managed Preferences';
  let user = '';
  try { user = os.userInfo().username; } catch { /* No account name: the device's preferences alone. */ }
  if (fs.existsSync(path.join(managed, 'com.openai.codex.plist')) || (user && fs.existsSync(path.join(managed, user, 'com.openai.codex.plist')))) return true;
  try { return fs.readdirSync(codexHome()).some(name => name === 'cloud-config-bundle-cache.json' || /^managed-config-.+\.json$/.test(name)); } catch { return false; }
};
export const codexProviderGone = (model: string | null): boolean => {
  const { provider } = codexModel(model);
  if (!provider || unreadLayer()) return false;
  const files = CODEX_LAYERS();
  const stamps: string[] = [];
  for (const file of files) {
    try { const { mtimeMs, size } = fs.statSync(file); stamps.push(`${file}:${mtimeMs}:${size}`); } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') return false;
      stamps.push(`${file}:-`);
    }
  }
  const stamp = stamps.join('|');
  if (providersRead?.stamp !== stamp) {
    let ids: Set<string> | null = new Set();
    for (const file of files) {
      if (!ids) break;
      let raw: string;
      try { raw = fs.readFileSync(file, 'utf8'); } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') ids = null;
        continue;
      }
      try {
        const parsed = parseToml(raw) as { model_providers?: Record<string, unknown> };
        for (const id of Object.keys(parsed.model_providers && typeof parsed.model_providers === 'object' ? parsed.model_providers : {})) ids.add(id);
      } catch { ids = null; /* Not TOML: not known, so nothing is called gone. */ }
    }
    providersRead = { stamp, ids };
  }
  return providersRead.ids !== null && !providersRead.ids.has(provider);
};
/** The provider a process starts on, as one string to compare (`give`), and the same with Codex's key left out,
 *  each with the count of Saves that changed Codex's table (`codexSaved`). */
export const providerKeys = (config: Pick<WorkerConfig, 'modelProvider' | 'provider'> & { claudeChrome?: boolean }): [string, string] => {
  const head = [config.provider === 'claude' ? claudeProviderKey() : null, config.modelProvider ?? null, config.provider === 'claude' ? config.claudeChrome === true : false];
  const stamps = config.modelProvider ? codexProviderStamps(config.modelProvider) : [null, null];
  return [JSON.stringify([...head, stamps[0]]), JSON.stringify([...head, stamps[1]])];
};
export const providerKey = (config: Pick<WorkerConfig, 'modelProvider' | 'provider'> & { claudeChrome?: boolean }): string => providerKeys(config)[0];

/**
 * The provider a turn of this selection runs on, as its `turn` record keeps it (`ranOn`): Codex's, the maker's provider id
 * its model carries (`codexModel`); Claude Code's, its kind and address as its settings name them now
 * (`claudeTurnProvider`); null for the CLI's own account or default provider, and for every other agent.
 */
export const providerOf = (selection: Pick<Selection, 'agent' | 'model'>): string | null =>
  (selection.agent === 'codex' ? codexModel(selection.model).provider : selection.agent === 'claude' ? claudeTurnProvider() : null);
/** Whether a turn of this selection runs on a maker of the catalogue by name: Codex on a model carrying a maker's provider,
 *  Claude Code on settings whose address is a maker's. */
const onMaker = (selection: Pick<Selection, 'agent' | 'model'>): boolean =>
  (selection.agent === 'codex' ? codexModel(selection.model).provider !== null : selection.agent === 'claude' && claudeProvider().named !== null);
/**
 * Whether the agent's next turn runs on another provider than its last (`sessionFor`). Where the last turn's record names
 * its provider (`ranOn`, null included), a change is any difference. A record written before the field existed (`main`'s)
 * is a change only where the next turn runs on a maker by name: none existed then, so such a session ran on what the CLI
 * itself was on, and Codex refuses to resume a thread onto another provider; anything else resumes as it did on `main`.
 */
export const providerChanged = (last: Pick<Of<'turn'>, 'ranOn'> | undefined, selection: Pick<Selection, 'agent' | 'model'>): boolean =>
  Boolean(last) && (Object.hasOwn(last!, 'ranOn') ? (last!.ranOn ?? null) !== providerOf(selection) : onMaker(selection));

export const scopeMatches = (scope: string | null | undefined, model: string | null): boolean =>
  !scope || Boolean(model && scope.toLowerCase().split(',').some(token => token && model.toLowerCase().includes(token)));

export function inPlace(from: Selection, to: Selection): boolean {
  if (to.agent === 'antigravity') {
    const mode = (selection: Selection) => (selection.access === 'read' || selection.plan === true ? 'plan' : selection.approval);
    const [was, next] = [mode(from), mode(to)];
    return (was === 'full') === (next === 'full');
  }
  if (to.agent !== 'claude') return true;
  if (to.effort === null && from.effort !== null) return false;
  const mode = (selection: Selection) => (selection.access === 'read' || selection.plan === true ? 'plan' : selection.approval);
  const [was, next] = [mode(from), mode(to)];
  if (was === next) return true;
  if (next === 'cli') return false;
  if (next === 'full') return false;
  return was !== 'cli' || next === 'plan';
}

export interface TurnInfo {
  rec: Of<'turn'>;
  end: Of<'turn-end'> | null;
  text: string | null;
  images?: string[];
  rewound?: boolean;
  added?: boolean;
}

export interface Derived {
  selection: Selection | null;
  agents: Record<Agent, AgentState>;
  options: Record<Agent, Record<string, string> | undefined>;
  lastTurn: Partial<Record<Agent, Of<'turn'>>>;
  held: Partial<Record<Agent, NonNullable<WorkerConfig['held']>>>;
  own: Partial<Record<Agent, OwnSettings>>;
  plan: PlanStep[] | null;
  turns: TurnInfo[];
  used: Set<Agent>;
  withdrawn: Set<string>;
  rewind: Partial<Record<Agent, { keep: string; drop: string }>>;
  notes: string;
  edits: Partial<Record<Agent, string>>;
  restore: Of<'restore'> | null;
}

type Fresh = Pick<AgentState, 'session' | 'cache' | 'context' | 'totals' | 'spend'>;
const fresh = (): Fresh => ({ session: null, cache: null, context: null, totals: null, spend: null });

export const stateOf = (d: Pick<Derived, 'agents'>, agent: Agent): AgentState =>
  (d.agents[agent] ??= { model: null, effort: null, mode: null, ...fresh() });

export function withdrawnOf(records: LogRecord[], also: string | null = null): Set<string> {
  const undone = new Set(records.flatMap(record => (record.type === 'rewind-undo' ? [record.rewind] : [])));
  const turns = new Set<string>(also === null ? [] : [also]);
  for (const record of records) if (record.type === 'rewind' && !(record.by && undone.has(record.by))) turns.add(record.turn);
  return turns;
}

export const hidden = (record: LogRecord, withdrawn: Set<string>): boolean =>
  withdrawn.size > 0 && record.type !== 'rewind' && record.type !== 'restore' && 'turn' in record && typeof record.turn === 'string' && withdrawn.has(record.turn);

export const shown = (records: LogRecord[], withdrawn: Set<string>): LogRecord[] =>
  (withdrawn.size ? records.filter(record => !hidden(record, withdrawn)) : records);

/** A queued message another chat sent: its sender, its words, the sender's chat and class where known. */
const copyFrom = (from: FollowUpFrom): FollowUpFrom => ({
  name: from.name, text: from.text, ...(typeof from.chat === 'string' ? { chat: from.chat } : {}),
  ...(from.mode === 'bypass' || from.mode === 'prompting' ? { mode: from.mode } : {}),
});

export function copyFollowUp(item: FollowUp): FollowUp {
  const images = Array.isArray(item.images) ? item.images.filter(image => typeof image === 'string') : [];
  return {
    id: item.id, text: item.text,
    ...(images.length ? { images, ...(Array.isArray(item.imageNames) ? { imageNames: [...item.imageNames] } : {}) } : {}),
    ...(item.shell === true ? { shell: true as const } : {}),
    ...(item.from && typeof item.from.name === 'string' && typeof item.from.text === 'string' ? { from: copyFrom(item.from) } : {}),
    ...(item.held === true ? { held: true as const } : {}),
    state: item.state, ...(typeof item.error === 'string' ? { error: item.error } : {}),
  };
}

/**
 * A queued message as the log keeps it (`metaRecord`, written again with each change of the queue): another chat's
 * words once, in `text` after the line naming it, its `from` saying where they begin (`at`), not a second copy.
 */
export function storedFollowUp(item: FollowUp): Record<string, unknown> {
  const copy = copyFollowUp(item);
  const from = copy.from;
  if (!from || !copy.text.endsWith(from.text)) return copy as unknown as Record<string, unknown>;
  const { text: _words, ...rest } = from;
  return { ...copy, from: { ...rest, at: copy.text.length - from.text.length } };
}

/**
 * The queue as a meta record holds it: a message of another chat's whole again from `text` (`storedFollowUp`), or as a
 * log written before kept it, its words in `from.text`.
 */
export const followUpsOf = (value: unknown): FollowUp[] => (Array.isArray(value) ? value : [])
  .filter(item => item && typeof item === 'object' && typeof item.id === 'string' && typeof item.text === 'string' && (item.state === 'queued' || item.state === 'failed'))
  .map(item => {
    const from = item.from as (Partial<FollowUpFrom> & { at?: unknown }) | undefined;
    const at = from && typeof from.text !== 'string' && Number.isInteger(from.at) && (from.at as number) >= 0 && (from.at as number) <= item.text.length ? from.at as number : null;
    return copyFollowUp(at === null ? item : { ...item, from: { ...from, text: item.text.slice(at) } });
  });

export function derive(records: LogRecord[], withdraw: string | null = null): Derived {
  const d: Derived = {
    selection: null, agents: {}, options: {}, lastTurn: {}, held: {}, own: {}, plan: null, turns: [], used: new Set(),
    withdrawn: withdrawnOf(records, withdraw), rewind: {}, notes: '', edits: {}, restore: null,
  };
  const decided = new Map<Agent, string>();
  for (const agent of AGENTS) stateOf(d, agent);
  const byId = new Map<string, TurnInfo>();
  const goneTurns = new Map<string, { rec: Of<'turn'>; anchor: string | null; refused?: boolean }>();
  const choose = (record: Of<'selection'> | Of<'turn'>) => {
    const { agent, model, effort, access, approval, options, speed, plan } = record;
    d.selection = { agent, model, effort, access, approval, ...(options ? { options } : {}), ...(speed ? { speed } : {}), ...(plan === true ? { plan } : {}) };
    Object.assign(stateOf(d, agent), { model, effort });
    d.options[agent] = options;
  };
  const leave = (agent: Agent) => {
    Object.assign(stateOf(d, agent), fresh());
    d.held[agent] = undefined;
    d.own[agent] = undefined;
  };
  const withdrawTurn = (id: string, by?: string) => {
    const was = goneTurns.get(id);
    if (!was) return;
    if (by) {
      if (decided.get(was.rec.agent) === by) return;
      decided.set(was.rec.agent, by);
    }
    if (was.rec.session !== 'resume' || was.refused) return;
    const agent = was.rec.agent;
    const kept = d.lastTurn[agent];
    const keep = kept ? byId.get(kept.turn)?.end?.anchor ?? null : null;
    if (keep && was.anchor) d.rewind[agent] = { keep, drop: was.anchor };
    else {
      delete d.rewind[agent];
      leave(agent);
    }
  };
  for (const record of records) {
    if (hidden(record, d.withdrawn)) {
      if (record.type === 'turn') {
        goneTurns.set(record.turn, { rec: record, anchor: null });
        d.used.add(record.agent);
        if (record.cause !== 'agent' && record.cause !== 'import') choose(record);
      } else if (record.type === 'turn-end') {
        const was = goneTurns.get(record.turn);
        if (was) {
          was.anchor = record.anchor ?? null;
          was.refused = record.status === 'failed' && (record.error?.category === 'session-archived' || record.error?.category === 'session-busy');
        }
      }
      continue;
    }
    switch (record.type) {
      case 'selection':
      case 'turn': {
        const { agent } = record;
        d.used.add(agent);
        if (record.type === 'selection' || (record.cause !== 'agent' && record.cause !== 'import')) choose(record);
        if (record.type === 'selection') break;
        const info: TurnInfo = { rec: record, end: null, text: null };
        if (d.rewind[agent]) {
          if (record.session === 'resume') info.rewound = true;
          delete d.rewind[agent];
        }
        // The point a side chat's fork of its source's session starts from (`forkAt`), which its first turn takes as any
        // turn takes the point a withdrawal left (`rewind`).
        if (record.type === 'turn' && record.cause === 'import' && record.forkAt) d.rewind[agent] = record.forkAt;
        d.plan = null;
        d.restore = null;
        d.turns.push(info);
        byId.set(record.turn, info);
        d.lastTurn[agent] = record;
        if (record.session === 'new') leave(agent);
        break;
      }
      case 'session': {
        stateOf(d, record.agent).session = record.id;
        if (record.own) d.own[record.agent] = record.own;
        break;
      }
      case 'message': {
        const info = record.role === 'user' && record.turn ? byId.get(record.turn) : undefined;
        if (info && !record.steer && info.text === null) {
          info.text = record.text;
          info.images = record.images;
        } else if (info) info.added = true;
        break;
      }
      case 'step':
        if (record.kind === 'plan' && !record.sub) {
          const steps = (record.input as { steps?: PlanStep[] } | null)?.steps ?? [];
          d.plan = steps.some(step => step.status !== 'done') ? steps : null;
        }
        break;
      case 'turn-end': {
        const info = byId.get(record.turn);
        if (!info) break;
        info.end = record;
        const state = stateOf(d, info.rec.agent);
        if (record.status === 'completed') d.plan = null;
        const gave = { mode: info.rec.access, approvalPolicy: info.rec.approval, model: info.rec.model, effort: info.rec.effort };
        const prior = d.held[info.rec.agent];
        d.held[info.rec.agent] = record.status === 'completed' || !prior ? gave : {
          ...(gave.mode === 'read' || gave.approvalPolicy !== 'cli' ? gave : prior), model: gave.model ?? prior.model, effort: gave.effort ?? prior.effort,
        };
        if (record.status === 'failed' && record.error?.category === 'session-gone') {
          leave(info.rec.agent);
          delete d.rewind[info.rec.agent];
        } else {
          state.totals = record.totals;
          if (record.context) state.context = record.context;
          if (record.cache) state.cache = record.cache;
          if (record.spend) state.spend = record.spend;
        }
        if (info.rewound && record.status !== 'completed') leave(info.rec.agent);
        break;
      }
      case 'rewind':
        if (d.withdrawn.has(record.turn)) withdrawTurn(record.turn, record.by);
        break;
      case 'notes':
        d.notes = record.text;
        break;
      case 'note-edit':
        if (typeof record.text === 'string') d.edits[record.agent] = record.text;
        else delete d.edits[record.agent];
        break;
      case 'brief': {
        const info = byId.get(record.turn);
        if (info) delete d.edits[info.rec.agent];
        break;
      }
      case 'restore':
        d.restore = record;
        break;
      case 'rewind-undo':
        if (d.restore?.rewind === record.rewind) d.restore = null;
        break;
      case 'checkout':
        for (const agent of Object.keys(d.agents)) if (agent !== 'codex' || (record.project && !record.moved)) leave(agent);
        break;
      case 'sessions-deleted':
        for (const agent of Object.keys(d.agents)) leave(agent);
        d.rewind = {};
        break;
    }
  }
  if (withdraw !== null) withdrawTurn(withdraw);
  return d;
}

export function sessionFor(d: Derived, selection: Selection): { session: SessionMode; why: string; brief: BriefKind; sessionId: string | null } {
  const state = stateOf(d, selection.agent);
  if (isTranscript(state.session)) return { session: 'resume', why: 'same-agent', brief: 'none', sessionId: state.session };
  if (!state.session) return { session: 'new', why: 'no-session', brief: d.turns.length ? 'full' : 'none', sessionId: null };
  // A change of provider starts a fresh session (like giving back a CLI's own settings): where the agent's last turn
  // ran on another provider than its next would (`providerChanged`), a new session starts with the full switch note.
  const last = d.lastTurn[selection.agent];
  if (providerChanged(last, selection)) return { session: 'new', why: 'provider', brief: 'full', sessionId: null };
  if (d.turns.at(-1)?.rec.agent === selection.agent) {
    if (selection.agent === 'codex' && !d.own.codex && Object.values(toGiveBack(
      { mode: selection.access, approvalPolicy: selection.approval, model: selection.model, effort: selection.effort }, d.held.codex ?? null,
    )).some(Boolean)) {
      return { session: 'new', why: 'own-settings', brief: 'full', sessionId: null };
    }
    const last = d.turns.at(-1)!;
    const settled = last.end?.status === 'completed' && !last.added && ['send', 'continue', 'limit', 'import'].includes(last.rec.cause);
    return { session: 'resume', why: 'same-agent', brief: isNative(selection.agent) && !settled ? 'delta' : 'none', sessionId: state.session };
  }
  const cache = state.cache;
  if (selection.agent === 'claude' && last && last.model === selection.model && last.effort === selection.effort
    && cache && Date.now() - Date.parse(cache.readAt) < cache.ttlMs) {
    return { session: 'resume', why: 'warm-cache', brief: 'delta', sessionId: state.session };
  }
  return { session: 'new', why: 'other-agent', brief: 'full', sessionId: null };
}

export const carriedRecord = (record: LogRecord): boolean =>
  (record.type === 'message' && !record.displayOnly && (!record.autoReview || record.autoReview.approved === true))
  || (record.type === 'step' && record.kind !== 'plan' && record.kind !== 'reasoning' && !record.sub) || record.type === 'answer';

export function lackedBy(records: LogRecord[], record: OwnRecord): Set<number> {
  const own = record.messages;
  const shells = new Set(own.filter(item => item.shell).map(item => item.text));
  const ranHeld = new Set<string>();
  const inputs = own.filter(item => item.role === 'user' && !item.shell).map(item => ({ text: item.text.trim(), images: item.images ?? 0 })).filter(item => item.text || item.images);
  const used = new Set<number>();
  const sent = (text: string | undefined, at: 'whole' | 'start' = 'whole', images?: number): boolean => {
    const words = text?.trim() ?? '';
    if (!words && !images) return false;
    const found = inputs.findIndex((input, index) => !used.has(index) && (images === undefined || input.images === images)
      && (words ? input.text === words || (at === 'start' ? input.text.startsWith(`${words}\n\n`) : input.text.endsWith(`\n\n${words}`)) : !input.text));
    if (found >= 0) used.add(found);
    return found >= 0;
  };
  const replies = new Map<string, number>();
  for (const item of own) if (item.role === 'assistant' && item.text.trim()) replies.set(item.text.trim(), (replies.get(item.text.trim()) ?? 0) + 1);
  const replied = (text: string): boolean => {
    const left = replies.get(text.trim()) ?? 0;
    if (left > 0) replies.set(text.trim(), left - 1);
    return left > 0;
  };
  const byTurn = new Map<string, LogRecord[]>();
  for (const item of records) {
    const turn = (item as { turn?: unknown }).turn;
    if (item.type === 'turn' || typeof turn !== 'string') continue;
    if (!byTurn.has(turn)) byTurn.set(turn, []);
    byTurn.get(turn)!.push(item);
  }
  const held = new Set<string>();
  const openers = new Set<number>();
  let before = 0;
  const compacted = record.compactedAt === null ? NaN : Date.parse(record.compactedAt);
  const times = (turn: Of<'turn'>) => [turn, ...(byTurn.get(turn.turn) ?? [])].map(item => Date.parse(item.at) <= compacted);
  for (const turn of records.filter((item): item is Of<'turn'> => item.type === 'turn')) {
    const ownItems = byTurn.get(turn.turn) ?? [];
    const sides = Number.isNaN(compacted) ? [] : times(turn);
    if (sides.length && sides.every(Boolean)) continue;
    const spans = sides.some(Boolean);
    const note = ownItems.find((item): item is Of<'brief'> => item.type === 'brief');
    const opener = ownItems.find((item): item is Of<'message'> => item.type === 'message' && item.role === 'user' && !item.steer);
    const ran = ownItems.filter((item): item is Of<'step'> => item.type === 'step' && (item.input as { user?: unknown } | null)?.user === true);
    if (ran.length >= ownItems.filter(item => item.type === 'message' && item.shell).length && ran.length && ran.every(step => shells.has(step.id))) ranHeld.add(turn.turn);
    const input = spans || sent(note?.text, 'start')
      || (opener?.shell ? ranHeld.has(turn.turn) : opener?.text.trim() ? sent(opener.text) : sent('', 'whole', opener?.images?.length ?? 0)) || sent(turn.words);
    const reply = ownItems.filter((item): item is Of<'message'> => item.type === 'message' && item.role === 'assistant').map(item => replied(item.text)).some(Boolean);
    if (!input && !reply) continue;
    held.add(turn.turn);
    if (opener) openers.add(opener.seq);
    if (note) before = turn.seq;
  }
  if (!Number.isNaN(compacted)) for (const item of records) if (Date.parse(item.at) <= compacted) before = Math.max(before, item.seq + 1);
  const lacked = new Set<number>();
  for (const item of records) {
    // A side chat's parent's record (`earlier`; `src/engine.ts`, `sideBefore`) is never one its session lacks: the session
    // took the parent's conversation by its fork or in its first note.
    if (!carriedRecord(item) || item.seq < before || (item as { earlier?: number }).earlier !== undefined) continue;
    const turn = (item as { turn?: unknown }).turn;
    const added = item.type === 'message' && item.role === 'user' && !openers.has(item.seq) && Boolean(item.text.trim() || item.images?.length);
    if (added && item.shell ? !ranHeld.has(String(turn)) : added ? !sent(item.text, 'whole', item.images?.length ?? 0) : typeof turn === 'string' && !held.has(turn)) lacked.add(item.seq);
  }
  return lacked;
}

export function splitTurnPatch(patch: string): { inside: string; skipped: string[] } {
  const sections = patch.split(/^(?=diff --git )/m).filter(Boolean);
  const kept: string[] = [];
  const skipped: string[] = [];
  for (const section of sections) {
    const head = section.slice(0, (section.indexOf('\n') + 1 || section.length + 1) - 1);
    const quotedMatch = /^diff --git ("(?:[^"\\]|\\.)*")/.exec(head);
    let left = /^diff --git (a\/.*?) b\//.exec(head)?.[1] ?? null;
    if (quotedMatch) { try { left = JSON.parse(quotedMatch[1]) as string; } catch { left = null; } }
    const name = left?.startsWith('a/') ? left.slice(2) : null;
    if (name && path.isAbsolute(name)) { if (!skipped.includes(name)) skipped.push(name); } else kept.push(section);
  }
  return { inside: kept.join(''), skipped };
}

export const keptRecord = (record: LogRecord): LogRecord => (record.type === 'step' && record.output !== null && record.output.length > KEPT_OUTPUT
  ? { ...record, output: cutOutput(record.output, KEPT_OUTPUT), outputLength: record.output.length } : record);

export type Choice = { session: SessionMode; why: string; brief: BriefKind; sessionId: string | null; lacked?: Set<number>; unreadable?: string };

export function decide(d: Derived, records: LogRecord[], selection: Selection, own: OwnRead | undefined): Choice {
  const found = sessionFor(d, selection);
  if (found.brief !== 'delta' || !found.sessionId || own === undefined) return found;
  if ('unreadable' in own) return { session: 'new', why: 'unreadable', brief: 'full', sessionId: null, unreadable: own.unreadable };
  const lacked = lackedBy(records, own);
  return { ...found, brief: lacked.size ? 'delta' : 'none', lacked };
}

const REQUEST_KINDS: Record<string, string> = {
  'item/commandExecution/requestApproval': 'Run a command',
  'item/fileChange/requestApproval': 'Change files',
  'item/permissions/requestApproval': 'More access',
};

export function asked(ask: Record<string, unknown>): string {
  const input = ask.input && typeof ask.input === 'object' ? ask.input as Record<string, unknown> : {};
  const kind = String(ask.kind ?? '');
  const what = REQUEST_KINDS[kind] ?? (typeof ask.connector === 'string' ? `Use ${ask.connector}` : `Use ${kind || 'a tool'}`);
  const detail = [ask.command, input.command, input.file_path, input.notebook_path, input.url, input.pattern, ask.title, ask.reason]
    .find(value => typeof value === 'string' && value.trim());
  return `${what}${detail ? `: ${String(detail)}` : ''}`.slice(0, 1000);
}

export function checkSelection(selection: Selection, known: (agent: Agent) => boolean): void {
  if (typeof selection.agent !== 'string' || !known(selection.agent)) throw invalid('Choose one of the agents Poly can run.');
  if (selection.model !== null && (typeof selection.model !== 'string' || !selection.model.trim() || selection.model.length > 200)) {
    throw invalid('A model is a name of at most 200 characters, or null for the CLI\'s own default.');
  }
  if (selection.effort !== null && !EFFORTS.includes(selection.effort as string)) throw invalid('Choose a supported effort, or null for the CLI\'s own default.');
  if (selection.access !== 'read' && selection.access !== 'edit') throw invalid('Choose read or edit access.');
  if (!['cli', 'ask', 'auto', 'full'].includes(selection.approval)) throw invalid('Choose cli, ask, auto or full approval.');
  const options = selection.options;
  if (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options) || Object.keys(options).length > 50
    || !Object.entries(options).every(([id, value]) => id.length <= 200 && typeof value === 'string' && value.length <= 1000))) {
    throw invalid('An agent\'s options are its selectors\' ids, each with the value chosen.');
  }
  const { speed, plan } = selection;
  if (speed !== undefined && speed !== null && (typeof speed !== 'string' || !speed.trim() || speed.length > 200)) {
    throw invalid('A speed is a name of at most 200 characters, or null for the CLI\'s own.');
  }
  if (plan !== undefined && typeof plan !== 'boolean') throw invalid('Plan mode is on or off.');
}

export function ownWords(title: string): string {
  const end = title.startsWith('<poly-note>') ? '</poly-note>'
    : /^A note (?:compiled by|from) Poly\b/.test(title) ? 'The message for this turn follows.' : null;
  if (end === null) return title;
  const at = title.lastIndexOf(end);
  return at < 0 ? '' : title.slice(at + end.length).trim();
}
