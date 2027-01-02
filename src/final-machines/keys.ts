// Multiple API keys per provider with ordered fallback:
// - Poly keeps a provider's keys in one file of its data folder, `provider-keys.json`, mode 0600, written whole through a
//   new file made 0600 and renamed over the old, as OpenCode, cc-switch and claude-code-router keep theirs in a database
//   of their own set to 0600. A connected machine's are its own engine's, in its own data folder. A file that is not
//   wholly the shape Poly writes, or cannot be read, is never written over and shows nothing of itself.
// - The CLI's own setting still holds the one key in use, where its Save put it (Claude Code's credential variables,
//   Codex's table's `experimental_bearer_token`): the list here, the one in use there, as cc-switch's database keeps every
//   card's key and puts the selected one's into the CLI's file. Which key is in use is read from the CLI's file; it
//   is kept nowhere else.
// - A key belongs to a maker by its catalogue id and key page (`provider-catalogue.ts` `keyGroup`), shared by Claude
//   Code's and Codex's entries where both pages link the same key page, and by its filled address too where the plan's
//   address holds fields the user fills; or to Claude Code's custom gateway, by its address
//   (`gatewayGroup`): the address is part of whose keys they are, as cc-switch, claude-code-router and LiteLLM keep a key
//   with its address.
// - A new key adds and never replaces (matching OpenCode, T3 Code, cc-switch, claude-code-router, OpenRouter, LiteLLM): "Key 1",
//   "Key 2"…, renamed at will (OpenCode's "{Provider} 2", "Account name"), in the user's order (OpenRouter and cc-switch
//   order by drag). A key typed in a provider's dialog is the one its CLI is given, as OpenCode's added key "becomes the
//   integration's selection" (`credential.ts` `create`); the key it takes over from stays in the list.
// - A key the CLI holds that this file does not is shown as the next key, in use, and
//   copied here only on an action on the list, from the CLI's own file, never from `auth.json`, a keychain or a `.env`.
// - When a turn is refused for the key in use (`src/engine.ts` `keyRefused`, `keyFault` here), the provider's next key in
//   the order that its chain of turns has not tried is put where the CLI holds its key, and the same turn goes on by the
//   engine's Continue. A key refused as invalid (a 401, or a 403 its provider says is an authentication failure) is out
//   until the user uses or adds it again; one that ran out is out
//   until a turn goes through on it, the user uses it, or a later chain's fallback tries it. The key in use stays in use
//   until it is refused or the user chooses another (OpenCode: the chat "then stays on" the new one). No timer runs,
//   nothing is probed, nothing is retried in the background.
// - No method writes a copy of the file it read before an `await`: each reads it again after the wait and applies its own
//   change to that; and after a wait, a rotation or a Save looks at the list again, so that no CLI is left holding a key the
//   user has just removed.
// No key ever goes to the page, a log, an event, an error or a chat's record: the page is given a key's id, name and state.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PolyError, type KeyAction, type KeyGroupRows, type KeyRow } from '../contract.ts';
import { writeFileAtomic } from '../log.ts';
import { parse as parseToml } from 'smol-toml';
import { codexHome } from '../../server/explorer.ts';
import { claudeKeyHeld, claudeProvider, swapClaudeKey } from './permissions.ts';
import { chosen, filled, isGatewayGroup, keyGroup, matchAddress } from './provider-catalogue.ts';
import { isKeyAgent, isProviderGroup, providerGroup, type KeyAgent } from './agent-keys.ts';

/** Claude Code and Codex, whose own settings name the key in use; and the agents carrying providers of their own (OpenCode,
 *  Kilo, Pi), whose key in use is the one Poly last gave each through its own login (`agent-keys.json`): their stores are
 *  never read (`agent-keys.ts`). */
export type KeyCli = 'claude' | 'codex' | KeyAgent;
/** A kept key. `out`: refused for it, a limit or an empty balance (`limit`) or the key itself (`refused`, `keyFault`). */
interface Kept { id: string; name: string; key: string; out?: { why: 'limit' | 'refused'; at: string } }
interface KeysFile { groups: Record<string, Kept[]> }
/** A key a CLI's own file holds now, and whose it is; Codex's with its table's id. */
interface Held { cli: KeyCli; group: string; key: string; provider?: string }
/** The key a process started with and its turns run on (`Proc.key`, `Run.key`), by its id: never its value. */
export interface TurnKey { cli: KeyCli; group: string; id: string; provider?: string }

/** Error message for a refused keys file: its path, and nothing of what is in it. */
export class KeysUnreadable extends PolyError {}
/** A key a fallback may try: any but one refused as invalid, which waits for the person. */
const triable = (key: Kept): boolean => key.out?.why !== 'refused';
/** The first key of the order that is not out, else the first. */
const firstIn = (list: Kept[]): Kept | undefined => list.find(key => !key.out) ?? list[0];
const nameAfter = (names: string[], n = names.length + 1): string => {
  while (names.includes(`Key ${n}`)) n += 1;
  return `Key ${n}`;
};
const newId = (): string => `k${randomBytes(6).toString('hex')}`;
/** Exactly the shape `write` writes: `{ groups: { <group>: [{ id, name, key, out? }] } }`, `out` `{ why, at }`; nothing else. */
const text = (value: unknown): boolean => typeof value === 'string' && value !== '';
const plain = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const only = (value: Record<string, unknown>, names: string[]): boolean => Object.keys(value).every(name => names.includes(name));
function wellFormed(value: unknown): value is KeysFile {
  if (!plain(value) || !only(value, ['groups']) || !plain(value.groups)) return false;
  return Object.values(value.groups).every(list => Array.isArray(list) && list.every(each => plain(each) && only(each, ['id', 'name', 'key', 'out'])
    && text(each.id) && text(each.name) && text(each.key)
    && (each.out === undefined || (plain(each.out) && only(each.out, ['why', 'at']) && (each.out.why === 'limit' || each.out.why === 'refused') && typeof each.out.at === 'string'))));
}
/**
 * Groups kept under a name Poly no longer gives, each with the group its keys belong to now. Until 2026-12-08 OpenRouter's
 * Claude Code entry linked its key page as https://openrouter.ai/settings/keys and its Codex entry as
 * https://openrouter.ai/keys, so its keys were kept in two lists and neither CLI's backed up the other's; both addresses
 * redirect to the same page, and the catalogue names /keys for both (`provider-catalogue.json`).
 */
const MOVED = new Map([['openrouter https://openrouter.ai/settings/keys', 'openrouter https://openrouter.ai/keys']]);
/**
 * A file whose groups include one under a moved name (`MOVED`), with that group's keys put into the group they belong to
 * now, nothing lost: the group that comes first in the file keeps its place, its keys and their names, and its keys come
 * first, then the other's, each in its own order. A key both lists hold (one value) is kept once, as the first holds it,
 * with the out state of the two that has the later `at` where either has one. A key moved in whose name another list's key
 * has already takes the next free one, "Key n" as Poly names keys, else its own with a number ("Work 2"), so that no two
 * rows of a dialog read alike; an id the list has already, a new one. Which key a CLI uses stays where it is, in that CLI's
 * own setting (`claudeHeld`, `codexHeld`), which now names the one group. Null where no group has a moved name.
 */
function merged(data: KeysFile): KeysFile | null {
  const names = Object.keys(data.groups);
  if (!names.some(name => MOVED.has(name))) return null;
  const groups: Record<string, Kept[]> = {};
  const from = new Map<Kept, string>();
  for (const name of names) {
    const list = (groups[MOVED.get(name) ?? name] ??= []);
    const own = data.groups[name].map(each => each.name);
    for (const key of data.groups[name]) {
      const same = list.find(each => each.key === key.key);
      if (same) {
        if (key.out && (!same.out || key.out.at > same.out.at)) same.out = key.out;
        continue;
      }
      const kept: Kept = { ...key };
      if (list.some(each => each.id === kept.id)) kept.id = newId();
      if (list.some(each => each.name === kept.name && from.get(each) !== name)) kept.name = freeName(kept.name, [...list.map(each => each.name), ...own], list.length + 1);
      list.push(kept);
      from.set(kept, name);
    }
  }
  return { groups };
}
/** A name none of `taken` has: for one of Poly's, "Key n" from its place in the list (`place`) on, as `nameAfter` names an
 *  added key; else the name with the first free number, within the 60 characters a name may have. */
function freeName(name: string, taken: string[], place: number): string {
  if (/^Key \d+$/.test(name)) return nameAfter(taken, place);
  for (let n = 2; ; n += 1) {
    const candidate = `${name.slice(0, 60 - ` ${n}`.length).trimEnd()} ${n}`;
    if (!taken.includes(candidate)) return candidate;
  }
}

/**
 * What a turn its key's provider refused says of that key (`src/engine.ts` `keyRefused`): `limit` where it ran out, by the
 * turn's own reading (`category` `limit`); `refused` for a 401, or a CLI's own authentication fault with no status; null for
 * anything else. A 403, which neither CLI tells the cause of (Claude Code reports every 403 as `authentication_failed`,
 * "Failed to authenticate. API Error: 403 <the provider's message>", Codex as `httpConnectionFailed`, "unexpected status 403
 * Forbidden: <the provider's message>, url: …": runs on a stand-in for OpenRouter, 2026-12-08), is read by the provider's
 * words after its status, its address left out: a prompt blocked or flagged (OpenRouter's guardrail and moderation
 * blocks, a content policy, a refusal) moves no key, since every key would meet it; a budget, limit, subscription or
 * membership is `limit`, a key that can come back (OpenRouter's spent key, workspace and guardrail budgets, "$X of $Y
 * used"; OpenCode Go's "subscription required"; Kimi Code's membership and subscription answers), tried again later and
 * cleared by a turn that goes through; any other 403 is `refused`, the key itself (a key's restrictions, its permissions,
 * an address not allowed, a bad key), as every 403 was before.
 */
export function keyFault(outcome: { http: number | null; error: { category: string; code?: string; message: string } | null }): 'limit' | 'refused' | null {
  const { http, error } = outcome;
  if (!error) return null;
  if (http === 403) {
    const at = error.message.search(/\b403\b/);
    const words = (at >= 0 ? error.message.slice(at + 3) : error.message.replace(/Failed to authenticate\.?/gi, ''))
      .replace(/,?\s*url:\s*\S+/gi, '').replace(/\bhttps?:\/\/\S+/gi, '');
    if (BLOCKED.test(words)) return null;
    return error.category === 'limit' || SPENT.test(words) ? 'limit' : 'refused';
  }
  if (error.category === 'limit') return 'limit';
  if (http === 401) return 'refused';
  return http === null && (error.code === 'authentication_failed' || error.code === 'unauthorized') ? 'refused' : null;
}
/** A provider's words for a prompt it would not take from any key: OpenRouter's "Request blocked: prompt injection patterns
 *  detected" and "Your input was flagged", Cloudflare's "Prompt blocked due to security configurations", a moderation, a
 *  guardrail, a content policy or filter, a refusal. */
const BLOCKED = new RegExp([
  String.raw`moderation|guardrail|content[ _-]?(?:policy|filter)|\bflagged\b|prompt injection|\bblocked (?:by|due to|for)\b`,
  String.raw`\b(?:request|prompt|input|output|content|message|response)s? (?:was |were |is |has been )?blocked\b`,
  String.raw`\brefusal\b|refused to respond|usage polic(?:y|ies)|\bsafety\b`,
].join('|'), 'i');
/** A provider's words for a key that ran out and can come back: a budget, a limit, a subscription, plan or membership
 *  (Kimi Code's "Your current plan supports only k3 up to 256K context"), OpenRouter's "$52.00 of $50.00 used". */
const SPENT = /\bbudget\b|\blimits?\b|\bquota\b|\bsubscription\b|\bplan\b|\bmembership\b|\$\d[\d,]*(?:\.\d+)? of \$\d[\d,]*(?:\.\d+)? used/i;

/** A key as a person gives it: one line, at most 10,000 characters, its spaces trimmed; null where none was given. */
export function keyText(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || value.length > 10_000 || /[\r\n\0]/.test(value)) throw new PolyError('invalid', 'The API key is one line of text.');
  return value.trim() || null;
}

export class ProviderKeys {
  private readonly root: string;
  private readonly codexWrite: (provider: string, listed: string[], key: string) => Promise<boolean>;
  private readonly agentWrite: (agent: KeyAgent, provider: string, key: string) => Promise<void>;
  /** Log a refused file once per engine run rather than on every turn. */
  private told = false;
  /** Each key-carrying agent's count of changes to the keys Poly gave it this run: a process started before one is started
   *  again at its next turn that holds no work (`src/engine.ts` `give`), as the agent reads its keys as it starts. */
  private readonly revisions = new Map<string, number>();
  constructor(root: string, codexWrite: (provider: string, listed: string[], key: string) => Promise<boolean>,
    agentWrite: (agent: KeyAgent, provider: string, key: string) => Promise<void> = async () => { throw new PolyError('unavailable', 'This agent takes no key from Poly.'); }) {
    this.root = root;
    this.codexWrite = codexWrite;
    this.agentWrite = agentWrite;
    // A write interrupted by process kill could leave a temporary file with keys in it. Built under the data folder's
    // lock (`src/engine.ts`, `lockDataFolder` first), so before anything reads keys, no write of this engine's is under way.
    let names: string[] = [];
    try { names = fs.readdirSync(root); } catch { /* No folder yet: nothing left in it. */ }
    for (const name of names) {
      if (/^provider-keys\.json\.\d+\.[0-9a-f]{8}\.tmp$/.test(name)) {
        try { fs.rmSync(path.join(root, name), { force: true }); } catch (error) { console.error(`Poly could not remove ${path.join(root, name)}:`, (error as Error).message); }
      }
    }
  }

  private get file(): string { return path.join(this.root, 'provider-keys.json'); }
  /** Whether Poly keeps a keys file at all: a user with none pays no I/O cost at turn start. */
  listing(): boolean { return fs.existsSync(this.file); }

  /** The file as it is; none yet is no keys. One Poly cannot read, or not wholly the shape it writes, is refused whole; so
   *  is a symlink at its path, dangling or not (`O_NOFOLLOW`), never followed and so never replaced by a write. One with a
   *  group under a moved name (`merged`) is written merged at once, before anything else reads it; where that write fails,
   *  the merged list is still what is read, and the next write keeps it. */
  private read(): KeysFile {
    let raw: string;
    try {
      const fd = fs.openSync(this.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try { raw = fs.readFileSync(fd, 'utf8'); } finally { fs.closeSync(fd); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { groups: {} };
      return this.unreadable();
    }
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return this.unreadable(); }
    if (!wellFormed(parsed)) return this.unreadable();
    const moved = merged(parsed);
    if (!moved) return parsed;
    try { this.write(moved); } catch (error) { console.error(`Poly could not write ${this.file}:`, (error as Error).message); }
    return moved;
  }
  private unreadable(): never {
    const message = `Poly's keys file can't be read: ${this.file}. Fix or remove it, then try again.`;
    if (!this.told) {
      this.told = true;
      console.error(message);
    }
    throw new KeysUnreadable('unavailable', message);
  }

  /**
   * The file written whole (`writeFileAtomic`): a new file opened 0600 that must not exist (`wx`), so no other account can
   * read it at any moment, its mode set again in case the folder's umask asked for less, synced, then renamed over the old.
   */
  private write(data: KeysFile): void {
    const groups = Object.fromEntries(Object.entries(data.groups).filter(([, keys]) => keys.length));
    writeFileAtomic(this.file, `${JSON.stringify({ groups }, null, 2)}\n`, { mode: 0o600 });
  }

  /** The key Claude Code's settings hold, and whose. */
  private claudeHeld(): Held | null {
    const claude = claudeKeyHeld();
    return claude ? { cli: 'claude', group: claude.group, key: claude.key } : null;
  }
  /** The keys of each of Codex's tables saved by a maker's name. */
  private codexHeld(): Held[] {
    const held: Held[] = [];
    const { tables } = readCodexConfigTables();
    for (const [id, table] of Object.entries(tables)) {
      const key = table?.experimental_bearer_token;
      if (typeof key !== 'string' || !key.trim() || table!.env_key !== undefined || table!.auth !== undefined) continue;
      const found = matchAddress('codex', table!.base_url);
      if (found && found.option.provider.id === id) held.push({ cli: 'codex', group: keyGroup(found.maker.id, found.option, String(table!.base_url)), key: key.trim(), provider: id });
    }
    return held;
  }
  /** The keys each CLI's own file holds now: Claude Code's settings, and each of Codex's tables saved by a maker's name; and
   *  the keys Poly last gave OpenCode, Kilo and Pi, where still in its list. */
  private held(): Held[] {
    const claude = this.claudeHeld();
    return [...(claude ? [claude] : []), ...this.codexHeld(), ...this.agentHeld()];
  }
  private heldBy(cli: KeyCli, provider?: string): Held | null {
    if (isKeyAgent(cli)) return this.agentHeld().find(item => item.cli === cli && item.provider === provider) ?? null;
    return cli === 'claude' ? this.claudeHeld() : this.codexHeld().find(item => item.provider === provider) ?? null;
  }

  /** `agent-keys.json`: for each key-carrying agent, each provider's key Poly last gave it, by its id in the list (never a
   *  key). One not of that shape, or unreadable, is none. */
  private get agentsFile(): string { return path.join(this.root, 'agent-keys.json'); }
  private agentHolds(): Record<string, Record<string, string>> {
    let parsed: unknown;
    try { parsed = JSON.parse(fs.readFileSync(this.agentsFile, 'utf8')); } catch { return {}; }
    if (!plain(parsed)) return {};
    const out: Record<string, Record<string, string>> = {};
    for (const [agent, providers] of Object.entries(parsed)) {
      if (!isKeyAgent(agent) || !plain(providers)) continue;
      out[agent] = Object.fromEntries(Object.entries(providers).filter(([, id]) => text(id))) as Record<string, string>;
    }
    return out;
  }
  private setAgentHold(agent: KeyAgent, provider: string, id: string | null): void {
    const all = this.agentHolds();
    const own = { ...(all[agent] ?? {}) };
    if (id) own[provider] = id; else delete own[provider];
    all[agent] = own;
    writeFileAtomic(this.agentsFile, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
    this.revisions.set(agent, this.revision(agent) + 1);
  }
  private agentHeld(data?: KeysFile): Held[] {
    const holds = this.agentHolds();
    if (!Object.keys(holds).length) return [];
    const groups = (data ?? this.read()).groups;
    const out: Held[] = [];
    for (const [agent, providers] of Object.entries(holds)) {
      for (const [provider, id] of Object.entries(providers)) {
        const group = providerGroup(provider);
        const kept = groups[group]?.find(each => each.id === id);
        if (kept) out.push({ cli: agent as KeyAgent, group, key: kept.key, provider });
      }
    }
    return out;
  }
  /** The providers Poly gave `agent` a key of. */
  agentProviders(agent: KeyAgent): string[] { return Object.keys(this.agentHolds()[agent] ?? {}); }
  /** The changes to the keys Poly gave `agent` this run (`revisions`). */
  revision(agent: string): number { return this.revisions.get(agent) ?? 0; }

  /**
   * A key typed in an agent's key window (OpenCode, Kilo, Pi): given to the agent through its own login first, then kept
   * in the provider's list, last (one kept already is out no more), and held as the one Poly gave it. Every such key is
   * kept from the first, as Poly cannot read the agent's own store to keep it when a second comes. A keys file Poly cannot
   * read refuses it before the agent is given anything.
   */
  async agentSave(agent: KeyAgent, provider: string, typed: string): Promise<void> {
    const group = providerGroup(provider);
    this.read();
    await this.agentWrite(agent, provider, typed);
    const data = this.read();
    const list = (data.groups[group] ??= []);
    let kept = list.find(each => each.key === typed);
    if (kept) delete kept.out;
    else {
      kept = { id: newId(), name: nameAfter(list.map(each => each.name)), key: typed };
      list.push(kept);
    }
    this.write(data);
    this.setAgentHold(agent, provider, kept.id);
  }
  /** The agent no longer holds a key of `provider` from Poly (its own logout ran); the kept keys stay. */
  agentForget(agent: KeyAgent, provider: string): void {
    if (this.agentHolds()[agent]?.[provider]) this.setAgentHold(agent, provider, null);
    else this.revisions.set(agent, this.revision(agent) + 1);
  }

  /** Each held key of `group` that the list lacks is added to it, Claude Code's first, each named as the next key. */
  private adopt(data: KeysFile, group: string, held = this.held()): Map<string, string> {
    const list = (data.groups[group] ??= []);
    const ids = new Map<string, string>();
    for (const one of held.filter(item => item.group === group)) {
      const there = list.find(key => key.key === one.key);
      const id = there?.id ?? newId();
      if (!there) list.push({ id, name: nameAfter(list.map(key => key.name)), key: one.key });
      ids.set(heldId(one), id);
    }
    return ids;
  }

  /** What the page is sent: every provider with keys, kept or held, each key's id, name and state. */
  rows(): KeyGroupRows[] {
    const data = this.read();
    const held = this.held();
    const out: KeyGroupRows[] = [];
    for (const group of new Set([...Object.keys(data.groups), ...held.map(item => item.group)])) {
      const list = data.groups[group] ?? [];
      const keys: KeyRow[] = list.map(key => ({
        id: key.id, name: key.name, inUse: held.filter(item => item.group === group && item.key === key.key).map(item => item.cli), out: key.out?.why ?? null,
      }));
      // A key a CLI holds that the list lacks: the next key, in use, until an act on the list keeps it here.
      const names = list.map(key => key.name);
      for (const one of held.filter(item => item.group === group && !list.some(key => key.key === item.key))) {
        const same = keys.find(row => row.id.startsWith('held:') && held.find(item => heldId(item) === row.id)?.key === one.key);
        if (same) { same.inUse.push(one.cli); continue; }
        const name = nameAfter(names);
        names.push(name);
        keys.push({ id: heldId(one), name, inUse: [one.cli], out: null });
      }
      if (!keys.length) continue;
      // A maker's group: its id, its key page and, for a plan whose address holds fields, that address (`keyGroup`); a
      // provider of the key-carrying agents' own, its id (`agent-keys.ts` `providerGroup`).
      if (isProviderGroup(group)) { out.push({ id: group, maker: null, keyPage: null, provider: group.slice('provider:'.length), keys }); continue; }
      const [maker, keyPage] = isGatewayGroup(group) ? [null, null] : group.split(' ');
      out.push({ id: group, maker, keyPage: keyPage ?? null, ...(maker === 'openrouter' ? { provider: 'openrouter' } : {}), keys });
    }
    return out;
  }

  /** A key's value put in each CLI of `holders`, as its Save put the one in use, where its setting holds one of `listed`. */
  private async put(holders: Held[], listed: string[], key: string): Promise<void> {
    for (const one of holders) {
      if (isKeyAgent(one.cli)) {
        await this.agentWrite(one.cli, one.provider!, key);
        this.setAgentHold(one.cli, one.provider!, (this.read().groups[one.group] ?? []).find(each => each.key === key)?.id ?? null);
        continue;
      }
      const done = one.cli === 'claude' ? swapClaudeKey(listed, key) : await this.codexWrite(one.provider!, listed, key);
      if (!done) throw new PolyError('conflict', `${one.cli === 'claude' ? 'Claude Code' : 'Codex'}’s settings changed since they were read. Open this dialog again.`);
    }
  }
  /**
   * After a wait: each CLI that holds now one of `keys`, each kept when it was chosen, that has left the list meanwhile
   * (the person removed it) is given the first key left that is not out, and again, until no CLI holds a key removed so.
   * What each CLI holds is read from its own file, not assumed from what was put. `holders`: whose entry the CLI holds them
   * in, where that is not `group` (the offer's Codex plan whose key page is not Claude Code's, `keyFor`).
   */
  private async tidy(group: string, keys: string[], holders = group): Promise<void> {
    const chosen = new Set(keys);
    for (;;) {
      const list = (this.read().groups[group] ?? []).map(each => each.key);
      if (!list.length) return;
      const stale = this.held().filter(item => item.group === holders && chosen.has(item.key) && !list.includes(item.key));
      if (!stale.length) return;
      const next = firstIn(this.read().groups[group] ?? [])!.key;
      await this.put(stale, [...list, ...stale.map(item => item.key)], next);
      chosen.add(next);
    }
  }

  /** Rename, Move up and down and drag, Use now, Remove: the person's acts on a provider's list, each at once, as OpenCode's
   *  "Connected accounts" acts (`account-actions.ts`). A held key is kept first, so an act on it keeps it. A held row's id
   *  (`held:<cli>`) names the key that CLI holds only while the list lacks it, as `rows` gives it: once the list has that
   *  key (a Save kept the key typed since the dialog was read), the row is stale, and nothing is done. */
  async act(input: KeyAction): Promise<KeyGroupRows[]> {
    if (!input || typeof input !== 'object' || typeof input.group !== 'string' || typeof input.id !== 'string') throw new PolyError('invalid', 'Choose a key.');
    const data = this.read();
    const held = this.held();
    const named = held.find(item => item.group === input.group && heldId(item) === input.id);
    if (named && (data.groups[input.group] ?? []).some(key => key.key === named.key)) throw new PolyError('not-found', 'That key is no longer here. Open this dialog again.');
    const before = data.groups[input.group]?.length ?? 0;
    const ids = this.adopt(data, input.group, held);
    const list = data.groups[input.group];
    const adopted = list.length !== before;
    const id = ids.get(input.id) ?? input.id;
    const at = list.findIndex(key => key.id === id);
    if (at < 0) throw new PolyError('not-found', 'That key is no longer here. Open this dialog again.');
    const key = list[at];
    const holders = held.filter(item => item.group === input.group && item.key === key.key);
    if (input.action === 'rename') {
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      if (!name || name.length > 60 || /[\r\n\0]/.test(name)) throw new PolyError('invalid', 'A key’s name is one line of up to 60 characters.');
      key.name = name;
    } else if (input.action === 'move') {
      const to = Number(input.to);
      if (!Number.isInteger(to) || to < 0 || to >= list.length) throw new PolyError('invalid', 'Move a key to a place in the list.');
      list.splice(at, 1);
      list.splice(to, 0, key);
    } else if (input.action === 'use') {
      // Use now: the person chooses this key for the CLI whose dialog it is, which holds one of this provider's keys.
      const cli: KeyCli = input.cli === 'codex' ? 'codex' : isKeyAgent(input.cli) ? input.cli : 'claude';
      const there = held.filter(item => item.cli === cli && item.group === input.group);
      if (!there.length) throw new PolyError('unavailable', 'Save this provider first.');
      delete key.out;
      this.write(data);
      await this.put(there, [...list.map(each => each.key), ...there.map(each => each.key)], key.key);
      await this.tidy(input.group, [key.key]);
      return this.rows();
    } else if (input.action === 'remove') {
      const rest = list.filter(each => each !== key);
      // The last key a CLI uses is taken out of its setting with the provider (Codex's Remove), never left without one.
      if (holders.length && !rest.length) throw new PolyError('unavailable', 'Choose another provider first.');
      // The keys a CLI holds kept first, as at any act, so that the removal after the wait applies to the list they are in.
      if (adopted) this.write(data);
      const next = holders.length ? firstIn(rest)!.key : null;
      if (next) await this.put(holders, list.map(each => each.key), next);
      const fresh = this.read();
      fresh.groups[input.group] = (fresh.groups[input.group] ?? []).filter(each => each.id !== key.id);
      this.write(fresh);
      // A CLI a Save or a move gave the removed key meanwhile, or the key put here if it went meanwhile, takes the next.
      await this.tidy(input.group, next ? [key.key, next] : [key.key]);
      return this.rows();
    } else throw new PolyError('invalid', 'Rename, move, use or remove a key.');
    this.write(data);
    return this.rows();
  }

  /**
   * A Save of a provider by name, or of Claude Code's gateway, against the keys of its entry (`group`, the address in it
   * where the address is part of whose keys they are: `keyGroup`, `gatewayGroup`): what the CLI is to hold (`key`, null for
   * the Save as before) and what to do once the CLI's write has gone through (`after`). One rule, wherever the CLI was
   * before, whether its address stayed the same or changed:
   * - A key typed is the key the CLI is given, as the Save before keys wrote it, and as OpenCode's added key "becomes the
   *   integration's selection" (`credential.ts` `create`), the others staying. Once written, it is kept in the entry's list,
   *   at the end of the order (one kept already is that key, out no more), and the key this CLI held of the entry before it,
   *   where another, is kept too, before it: nothing typed is lost. Where that makes the list, every key a CLI holds of the
   *   entry goes in it first, Claude Code's first, as at any act on a list (`adopt`). Where there is no list and this CLI held
   *   no other key of the entry, nothing is kept: the Save as before, byte for byte.
   * - Nothing typed, the entry has kept keys: the CLI keeps the key it holds where that is one of this entry's, else takes the
   *   first of the order that is not out (a maker chosen again, an address gone back to). It has none: the Save as before
   *   (the gateway keeps the key in use and carries that one key; a Codex plan whose fields changed asks for a key), but
   *   where only the other CLI holds one of this entry's, that key is taken.
   * The other CLI is never changed by a Save. Each return that puts a kept key or the other CLI's in the CLI looks at the
   * list again once the CLI's write has gone through (`tidy`), so that no CLI is left holding a key the
   * user removed meanwhile; a key typed is in the list once its Save is done.
   */
  saving(cli: KeyCli, group: string, typed: string | null, { provider }: { provider?: string } = {}): { key: string | null; after: (() => Promise<void>) | null } {
    const data = this.read();
    const list = data.groups[group] ?? [];
    const all = this.held();
    const mine = all.find(item => item.cli === cli && item.group === group && (!provider || item.provider === provider)) ?? null;
    if (typed) {
      const before = mine && mine.key !== typed ? mine : null;
      if (!list.length && !before) return { key: typed, after: null };
      const wasListed = Boolean(before) && list.some(each => each.key === before!.key);
      return {
        key: typed,
        after: async () => {
          const fresh = this.read();
          const kept = (fresh.groups[group] ??= []);
          const has = (key: string) => kept.some(each => each.key === key);
          const keep = (key: string) => { if (!has(key)) kept.push({ id: newId(), name: nameAfter(kept.map(each => each.name)), key }); };
          // The key this CLI held is the person's removed meanwhile where it was in the list then and is not now, or where
          // this Save found no list and one was made meanwhile without it or the key typed: an act keeps first the key a CLI
          // holds (`adopt`), so a list made before this write held it, and one made after holds the key typed.
          const removed = Boolean(before) && !has(before!.key) && (wasListed || (!list.length && kept.length > 0 && !has(typed)));
          const first = [...(before && !removed ? [before] : []), ...(!list.length ? this.held().filter(item => item.group === group && item.key !== typed) : [])];
          for (const one of first.sort((a, b) => Number(b.cli === 'claude') - Number(a.cli === 'claude'))) keep(one.key);
          const there = kept.find(each => each.key === typed);
          // Re-adding a key that is already stored clears its `out` status so it can be used again.
          if (there) delete there.out;
          else keep(typed);
          this.write(fresh);
        },
      };
    }
    if (!list.length) {
      const other = !mine ? all.find(item => item.group === group && item.cli !== cli) : undefined;
      return other ? { key: other.key, after: () => this.tidy(group, [other.key]) } : { key: null, after: null };
    }
    const key = mine?.key ?? firstIn(list)!.key;
    return { key, after: list.some(each => each.key === key) ? () => this.tidy(group, [key]) : null };
  }

  /** Whether this file keeps `key` among any provider's keys so switching providers knows no key is lost. If the file
   *  cannot be read, returns false so the confirmation dialog still names the replaced key. */
  keeps(key: string | null): boolean {
    if (!key) return false;
    try { return Object.values(this.read().groups).some(list => list.some(each => each.key === key)); } catch (error) {
      if (error instanceof KeysUnreadable) return false;
      throw error;
    }
  }

  /**
   * The key for Codex's Save of a maker that the offer after Claude Code's Save made (`keysFrom`, `pages.js` `offerCodex`):
   * only the plan that offer pairs with the one Claude Code is on (the same key page, or where no Codex plan shares it, the
   * one of the same id), the key Claude Code holds, the one just typed where the offer follows its Save (as the offer
   * before keys sent the key in the dialog), where it is one of its entry's kept keys and not out or the entry keeps none;
   * else the first in order that is not marked out. With what to do once Codex's write has gone through (`after`):
   * re-check the list as after any Save. Null for any other pairing.
   */
  keyFor(maker: string, option: string): { key: string; after: () => Promise<void> } | null {
    const claude = claudeKeyHeld();
    if (!claude?.maker || claude.maker !== maker) return null;
    const from = chosen('claude', claude.maker, claude.option);
    const plans = (() => { try { return chosen('codex', maker, option).maker.codex ?? []; } catch { return []; } })();
    const atPage = plans.filter(item => item.keyPage === from.option.keyPage);
    const paired = atPage.length === 1 ? atPage[0] : !atPage.length ? plans.find(item => item.id === from.option.id) : undefined;
    if (!paired || paired.id !== option) return null;
    // What it asks is what Claude Code's address says (Codex's plans that ask fill them from it, `offerCodex`).
    if ((paired.ask ?? []).some(field => !claudeProvider().named?.fields?.[field.id])) return null;
    const list = this.read().groups[claude.group] ?? [];
    const held = list.find(each => each.key === claude.key);
    const key = !list.length || (held && !held.out) ? claude.key : firstIn(list)!.key;
    return { key, after: () => this.tidy(claude.group, [key], keyGroup(maker, paired, filled(paired.provider.base_url, claudeProvider().named?.fields ?? {}))) };
  }

  /**
   * The key a process of `cli` starts with, where Poly keeps a list for its provider and its CLI's setting holds one of
   * them: `src/engine.ts` `spawn` keeps it with the process (`Proc.key`), and its turns are tracked by it. Null otherwise;
   * where Poly's file does not exist, nothing is read.
   */
  forProcess(cli: KeyCli, provider: string | null): TurnKey | null {
    if (!this.listing()) return null;
    const data = this.read();
    const held = this.heldBy(cli, provider ?? undefined);
    if (!held) return null;
    const key = data.groups[held.group]?.find(each => each.key === held.key);
    return key ? { cli, group: held.group, id: key.id, ...(held.provider ? { provider: held.provider } : {}) } : null;
  }

  /**
   * Whether `refused` would find a key for a turn refused on `turn` now: another of its provider's keys, not tried in the
   * chain (`tried`) and not refused as invalid. Reads only; nothing is marked or moved (`src/engine.ts` `keyRetry`).
   */
  hasNext(turn: TurnKey, tried: Set<string>): boolean {
    if (!this.listing()) return false;
    const list = this.read().groups[turn.group];
    return Boolean(list?.some(key => key.id === turn.id)) && list!.some(key => key.id !== turn.id && !tried.has(key.id) && triable(key));
  }

  /**
   * A turn refused for its key (`why`): mark that key out and pick the provider's next key to continue the turn chain:
   * where another chat has already moved the CLI's setting off the refused key, the key it now holds; else the next in the
   * order after it, round to the first; in either case one the chain has not tried (`tried`, the turn, its Continues and
   * the takeovers after them) and not refused as invalid. A key tried by fallback is cleared from out state. Null where none is
   * left (everything as before, the limit's row and the takeover). `move`: whether that key must still be put in the CLI.
   */
  refused(turn: TurnKey, why: 'limit' | 'refused', tried: Set<string>): { from: Kept; to: Kept; move: boolean } | null {
    const data = this.read();
    const list = data.groups[turn.group];
    tried.add(turn.id);
    const from = list?.find(key => key.id === turn.id);
    if (!list || !from) return null;
    from.out = { why, at: new Date().toISOString() };
    const now = this.heldBy(turn.cli, turn.provider)?.key;
    const current = now && now !== from.key ? list.find(key => key.key === now) : undefined;
    const at = list.indexOf(from);
    const fits = (key: Kept) => !tried.has(key.id) && triable(key);
    const to = current && fits(current) ? current : [...list.slice(at + 1), ...list.slice(0, at)].find(fits) ?? null;
    if (to) delete to.out;
    this.write(data);
    return to ? { from, to, move: to !== current } : null;
  }

  /** The next key put where the turn's CLI holds the refused one (`refused`), and, after the wait, the list looked at again
   *  and returns the key the CLI then holds, as kept. */
  async move(turn: TurnKey, to: Kept): Promise<Kept> {
    const holder: Held = { cli: turn.cli, group: turn.group, key: '', ...(turn.provider ? { provider: turn.provider } : {}) };
    await this.put([holder], [...(this.read().groups[turn.group] ?? []).map(key => key.key), to.key], to.key);
    await this.tidy(turn.group, [to.key]);
    const now = this.heldBy(turn.cli, turn.provider)?.key;
    return (this.read().groups[turn.group] ?? []).find(key => key.key === now) ?? to;
  }

  /** A turn that went through on a key marked out: it is out no more, as a success clears claude-code-router's set-aside. */
  succeeded(turn: TurnKey): void {
    const data = this.read();
    const key = data.groups[turn.group]?.find(each => each.id === turn.id);
    if (!key?.out) return;
    delete key.out;
    this.write(data);
  }
}

const heldId = (one: Held): string => `held:${one.cli}${one.provider ? `:${one.provider}` : ''}`;

/** Read-only snapshot of `~/.codex/config.toml`'s default model/provider and `model_providers` tables. */
export function readCodexConfigTables(): {
  defaultProvider: string | null;
  defaultModel: string | null;
  tables: Record<string, Record<string, unknown>>;
} {
  try {
    const parsed = parseToml(fs.readFileSync(path.join(codexHome(), 'config.toml'), 'utf8')) as {
      model?: unknown; model_provider?: unknown; model_providers?: unknown;
    };
    const tables: Record<string, Record<string, unknown>> = {};
    if (plain(parsed.model_providers)) {
      for (const [id, value] of Object.entries(parsed.model_providers)) {
        if (plain(value)) tables[id] = value;
      }
    }
    return {
      defaultProvider: typeof parsed.model_provider === 'string' ? parsed.model_provider.trim() || null : null,
      defaultModel: typeof parsed.model === 'string' ? parsed.model.trim() || null : null,
      tables,
    };
  } catch {
    return { defaultProvider: null, defaultModel: null, tables: {} };
  }
}

/** Read-only snapshot of `provider-keys.json` groups (normalized via `merged`, skipping symlinks/malformed files) with each group's first triable key and refused keys. */
export function readTriableKeyGroups(dataDir: string): { triable: Record<string, string>; refused: Record<string, Set<string>> } {
  const file = path.join(dataDir, 'provider-keys.json');
  let raw: string;
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try { raw = fs.readFileSync(fd, 'utf8'); } finally { fs.closeSync(fd); }
  } catch { return { triable: {}, refused: {} }; }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return { triable: {}, refused: {} }; }
  if (!wellFormed(parsed)) return { triable: {}, refused: {} };
  const data = merged(parsed) ?? parsed;
  const triableMap: Record<string, string> = {};
  const refusedMap: Record<string, Set<string>> = {};
  for (const [group, list] of Object.entries(data.groups)) {
    const picked = firstIn(list.filter(triable));
    if (picked) triableMap[group] = picked.key;
    const bad = list.filter(item => item.out?.why === 'refused').map(item => item.key);
    if (bad.length) refusedMap[group] = new Set(bad);
  }
  return { triable: triableMap, refused: refusedMap };
}
