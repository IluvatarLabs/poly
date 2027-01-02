// Providers by name: makers whose own documentation explains setting up Claude Code or Codex, and what that
// documentation specifies, kept in one data file (`provider-catalogue.json`, each option naming its page, the day it was
// read and, in `notes`, what of the page it leaves out and why). Settings › Agents offers them by name
// (`public/final-settings/provider-catalogue.js`). A provider is added beside what the person has, as OpenCode and Kilo add
// one to a list: Codex keeps any number of `model_providers` tables and runs a thread on one by `modelProvider`, so a
// maker's table is written (`importer.ts` `nativeConfig`) and its models join the model menu under its name
// (`makerModels`), nothing of the user's replaced; Claude Code runs on one provider at a time
// (`permissions.ts` `writeClaudeProvider`). Nothing is recorded and nothing is put back.
import fs from 'node:fs';
import path from 'node:path';
import { PolyError } from '../contract.ts';
import { codexHome } from '../../server/explorer.ts';

export type Cli = 'claude' | 'codex';
/** A choice the maker's page leaves to the person, filled into the address where the page writes `{id}`. */
export interface AskField { id: string; label: string }
interface OptionBase { id: string; label: string; page: string; read: string; keyPage: string; ask?: AskField[]; notes?: string[] }
/** Claude Code: its user settings' `env`, as the page writes it, and the variable its key goes in. */
export interface ClaudeOption extends OptionBase { keyIn: 'ANTHROPIC_AUTH_TOKEN' | 'ANTHROPIC_API_KEY'; env: Record<string, string> }
/** Codex: its `model_providers.<id>` table as the page writes it (`wire_api` only where the page sets one: Codex's own
 *  default, `responses`, holds where it does not, codex-rs `model-provider-info` `WireApi`), the top-level keys the page
 *  sets as Codex's defaults (none written; `model` alone read: the maker's first model), and the model catalogue it gives,
 *  or, for a gateway that gives Codex one of its own (OpenRouter), where Codex asks for it (`modelCatalogFrom`, `fetchedLists`). */
export interface CodexOption extends OptionBase {
  provider: { id: string; name: string; base_url: string; wire_api?: string } & Record<string, string | boolean>;
  config: Record<string, string | number>;
  modelCatalog?: { models: CatalogueModel[] };
  modelCatalogFrom?: string;
}
/** A model as Codex's catalogue format gives it (`codex-rs` `ModelInfo`), the fields read here. */
interface CatalogueModel { slug: string; display_name?: string; description?: string; default_reasoning_level?: string; supported_reasoning_levels?: { effort: string; description?: string }[] }
/** `earns`: optional maker featured first and offered at a usage limit. `true`
 *  marks it alone; an object marks it and may carry Poly's referral link (`link`, which "Get a key" opens for it) and what
 *  that link gives the user (`gives`, "10% off your first GLM Coding Plan subscription"), shown in one line under the key
 *  field (following cc-switch's `providerForm.partnerPromotion`),
 *  with the programme's page, the day it was read and its terms (`page`, `read`, `notes`).
 *  `agents`: each agent that carries providers of its own (Poly's id) whose setup the maker's own page documents, with that
 *  page and the day read, and `keyPage` where that page links a key page other than the maker's first option's;
 *  Settings names the maker where it runs that agent's own connect command (`AgentInfo.connect`). */
export interface Maker { id: string; name: string; earns?: boolean | { link?: string; gives?: string; page?: string; read?: string; notes?: string[] }; claude?: ClaudeOption[]; codex?: CodexOption[]; agents?: { id: string; page: string; read: string; keyPage?: string; notes?: string[] }[]; agentNotes?: string[] }
type OptionOf<C extends Cli> = C extends 'claude' ? ClaudeOption : CodexOption;

let loaded: Maker[] | null = null;
const makers = (): Maker[] => (loaded ??= (JSON.parse(fs.readFileSync(new URL('./provider-catalogue.json', import.meta.url), 'utf8')) as { makers: Maker[] }).makers);
export const catalogueMakers = (): readonly Maker[] => makers();
const marked = (maker: Maker): boolean => maker.earns === true || (Boolean(maker.earns) && typeof maker.earns === 'object');
/** The makers, the one that earns first, as Kilo lists its own gateway "always at the top" and OpenCode its own plan first. */
const ordered = (): Maker[] => [...makers()].sort((a, b) => Number(marked(b)) - Number(marked(a)));
/** Poly's referral link for a maker, and what it gives the person, where the catalogue's `earns` carries an http(s) link. */
const referralOf = (maker: Maker): { link: string; gives: string | null } | null => {
  const earns = maker.earns && typeof maker.earns === 'object' ? maker.earns : null;
  if (!earns || typeof earns.link !== 'string' || !/^https?:\/\/\S+$/.test(earns.link)) return null;
  return { link: earns.link, gives: typeof earns.gives === 'string' && earns.gives.trim() ? earns.gives.trim() : null };
};

/** What the page is sent: each maker and option by name, what it asks, the maker's own key page, and where it runs (its
 *  address, with Codex's provider id), by which the page names the provider a turn ran on (`ranOn`) and whose keys a dialog
 *  lists (`keyGroup`); and Poly's referral link where the catalogue gives one; none of the rest. */
export interface PublicMaker { id: string; name: string; earns: boolean; referral: { link: string; gives: string | null } | null; options: { id: string; label: string; keyPage: string; ask: AskField[]; address?: string; keyIn?: string; provider?: string }[] }
/** A maker an agent's own connect command can take, by name, with the key page that agent's page links, else its first option's. */
export interface AgentMaker { id: string; name: string; keyPage: string }
export function publicCatalogue(): Record<Cli, PublicMaker[]> & { agents: Record<string, AgentMaker[]> } {
  const list = (cli: Cli): PublicMaker[] => ordered().filter(maker => maker[cli]?.length).map(maker => ({
    id: maker.id, name: maker.name, earns: marked(maker), referral: referralOf(maker),
    options: maker[cli]!.map(option => ({ id: option.id, label: option.label, keyPage: option.keyPage, ask: option.ask ?? [],
      ...(cli === 'claude' ? { address: (option as ClaudeOption).env.ANTHROPIC_BASE_URL, keyIn: (option as ClaudeOption).keyIn }
        : { address: (option as CodexOption).provider.base_url, provider: (option as CodexOption).provider.id }) })),
  }));
  // For each agent, the makers whose page documents it, the one that earns first, then the catalogue's order.
  const agents: Record<string, AgentMaker[]> = {};
  for (const maker of ordered()) {
    const first = (maker.claude?.[0] ?? maker.codex?.[0])?.keyPage;
    const seen = new Set<string>();
    for (const item of maker.agents ?? []) {
      const keyPage = item.keyPage ?? first;
      if (!keyPage || seen.has(item.id)) continue;
      seen.add(item.id);
      (agents[item.id] ??= []).push({ id: maker.id, name: maker.name, keyPage });
    }
  }
  return { claude: list('claude'), codex: list('codex'), agents };
}

export function chosen<C extends Cli>(cli: C, makerId: unknown, optionId: unknown): { maker: Maker; option: OptionOf<C> } {
  const maker = makers().find(item => item.id === makerId);
  const option = (maker?.[cli] as OptionOf<C>[] | undefined)?.find(item => item.id === optionId);
  if (!maker || !option) throw new PolyError('invalid', 'Choose a provider from the list.');
  return { maker, option };
}

/**
 * Whose keys a key is (`src/final-machines/keys.ts`): a maker's by its catalogue id and the key page its option links, so
 * that Claude Code's and Codex's entries for a maker share their keys where its pages give both the same key page (DeepSeek,
 * Z.ai) and not where they give two (Alibaba's Token Plan and pay as you go are two accounts' keys); where the option's
 * address holds fields the person fills (Alibaba's workspace, Cloudflare's account and gateway), by that address filled in
 * too, as Claude Code's gateway of the person's own is its address (`gatewayGroup`): a key belongs to the address it was
 * saved for, as cc-switch, claude-code-router and LiteLLM keep a key with its address, so that no key kept for one address
 * is sent to another. An address is compared one way everywhere: trimmed, its trailing slashes cut (`bare`).
 * Never a key; a name the page may be sent (`public/final-settings/provider-catalogue.js` says the same).
 */
export const keyGroup = (makerId: string, option: { keyPage: string; ask?: AskField[] }, address: string): string =>
  (option.ask?.length ? `${makerId} ${option.keyPage} ${bare(address)}` : `${makerId} ${option.keyPage}`);
export const gatewayGroup = (address: string): string => `claude-gateway ${bare(address)}`;
export const isGatewayGroup = (group: string): boolean => group.startsWith('claude-gateway ');

/** The fields an option asks, each one line that can stand in a host name (an Alibaba Cloud Workspace ID). */
export function askedFields(option: OptionBase, given: unknown): Record<string, string> {
  const values = given && typeof given === 'object' && !Array.isArray(given) ? given as Record<string, unknown> : {};
  return Object.fromEntries((option.ask ?? []).map(field => {
    const value = typeof values[field.id] === 'string' ? (values[field.id] as string).trim() : '';
    if (!value) throw new PolyError('invalid', `Enter your ${field.label}.`);
    if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/.test(value)) throw new PolyError('invalid', `The ${field.label} is letters, digits and hyphens.`);
    return [field.id, value];
  }));
}
export const filled = (template: string, fields: Record<string, string>): string => template.replace(/\{(\w+)\}/g, (_, id: string) => fields[id] ?? '');

const bare = (url: string) => url.trim().replace(/\/+$/, '');
/**
 * The option whose address this is, with what it asked read back from the address. Two Claude Code options of one maker
 * may share an address, as Kimi Code's two plans do (the same address, their models and context told apart): `values`,
 * the settings' `env` where it is at hand, picks the one whose values it holds most of, else the first.
 */
export function matchAddress<C extends Cli>(cli: C, url: unknown, values: Record<string, unknown> = {}): { maker: Maker; option: OptionOf<C>; fields: Record<string, string> } | null {
  if (typeof url !== 'string' || !url.trim()) return null;
  const found: { maker: Maker; option: OptionOf<C>; fields: Record<string, string>; held: number }[] = [];
  for (const maker of makers()) {
    for (const option of (maker[cli] ?? []) as OptionOf<C>[]) {
      const template = cli === 'claude' ? (option as ClaudeOption).env.ANTHROPIC_BASE_URL : (option as CodexOption).provider.base_url;
      const names: string[] = [];
      const pattern = bare(template).split(/(\{\w+\})/).map(part => {
        const name = /^\{(\w+)\}$/.exec(part)?.[1];
        if (!name) return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        names.push(name);
        return '([A-Za-z0-9-]+)';
      }).join('');
      const matched = new RegExp(`^${pattern}$`).exec(bare(url));
      if (!matched) continue;
      const fields = Object.fromEntries(names.map((name, at) => [name, matched[at + 1]]));
      const held = cli === 'claude' ? Object.entries((option as ClaudeOption).env).filter(([name, value]) => values[name] === filled(value, fields)).length : 0;
      found.push({ maker, option, fields, held });
    }
  }
  const best = found.reduce<(typeof found)[number] | null>((most, each) => (!most || each.held > most.held ? each : most), null);
  return best && { maker: best.maker, option: best.option, fields: best.fields };
}

/**
 * The provider a turn ran on (`ranOn`, `log-derive.ts` `providerOf`) in the words Settings › Agents' provider row uses for
 * it, as the page names it too (`public/final-settings/provider-catalogue.js` `providerWords`): a Codex maker by its name;
 * Claude Code's Amazon Bedrock, Google Vertex AI, a maker by the name its address is, or another gateway by its host.
 * Null for the CLI's own account or default provider.
 */
export function providerName(agent: string, ranOn: string | null | undefined): string | null {
  if (!ranOn) return null;
  if (agent === 'codex') return codexProviders().get(ranOn)?.name ?? ranOn;
  if (agent !== 'claude') return null;
  let kind: unknown = null;
  let address: unknown = null;
  try { [kind, address] = JSON.parse(ranOn) as unknown[]; } catch { return null; }
  if (kind === 'bedrock') return 'Amazon Bedrock';
  if (kind === 'vertex') return 'Google Vertex AI';
  const maker = matchAddress('claude', address);
  if (maker) return maker.maker.name;
  try { return new URL(String(address)).host; } catch { return typeof address === 'string' ? address : null; }
}

/**
 * The catalogue maker and option a turn ran on (`ranOn`, `log-derive.ts` `providerOf`): Codex's by its provider id (Kimi's
 * plans share one id, the first option given), Claude Code's by its address; null for any other provider or agent.
 */
export function makerOptionOf(agent: string, ranOn: string | null | undefined): { maker: string; option: string } | null {
  if (!ranOn) return null;
  if (agent === 'codex') {
    for (const maker of makers()) {
      const option = maker.codex?.find(item => item.provider.id === ranOn);
      if (option) return { maker: maker.id, option: option.id };
    }
    return null;
  }
  if (agent !== 'claude') return null;
  let address: unknown = null;
  try { [, address] = JSON.parse(ranOn) as unknown[]; } catch { return null; }
  const found = matchAddress('claude', address);
  return found && { maker: found.maker.id, option: found.option.id };
}

// ---- Codex: a maker's models in the model menu, and a chat on one ---------------------------------------------------------

/** Each provider id a maker's Codex option uses, and its maker (Kimi's plans share one id). */
let providerIds: Map<string, Maker> | null = null;
function codexProviders(): Map<string, Maker> {
  if (providerIds) return providerIds;
  providerIds = new Map();
  for (const maker of makers()) for (const option of maker.codex ?? []) if (!providerIds.has(option.provider.id)) providerIds.set(option.provider.id, maker);
  return providerIds;
}
/**
 * A Codex model of a maker's, as Poly keeps it wherever it keeps a model (a chat's choice, an agent's default, recent
 * models, a turn's record): one id, the model and the provider's id after its last `@` ("glm-5.4@ZAI"), so that the
 * provider goes wherever the model goes; split here, for the thread's `model` and `modelProvider`. Any other id is the
 * model alone, on Codex's own provider: an `@` before anything but a catalogue maker's provider id (Vertex's
 * `claude-sonnet@20250514`) is part of the model.
 */
export function codexModel(id: string | null): { model: string | null; provider: string | null } {
  const at = id ? id.lastIndexOf('@') : -1;
  if (!id || at <= 0) return { model: id, provider: null };
  const provider = id.slice(at + 1);
  return codexProviders().has(provider) ? { model: id.slice(0, at), provider } : { model: id, provider: null };
}
/** The maker's model list for one provider id: a file of Poly's own in Codex's home, which no configuration names. */
export const makerListFile = (id: string): string => path.join(codexHome(), `models-${id}.json`);
/** Each table in Codex's configuration of a gateway whose catalogue for Codex Poly reads (`modelCatalogFrom`, OpenRouter's),
 *  by its provider id, with the gateway's name and the address Codex asks it at. */
export function fetchedLists(config: Record<string, unknown>): { id: string; name: string; url: string }[] {
  const tables = (config.model_providers && typeof config.model_providers === 'object' ? config.model_providers : {}) as Record<string, Record<string, unknown> | null>;
  return Object.entries(tables).flatMap(([id, table]) => {
    const found = matchAddress('codex', table?.base_url);
    return found?.option.modelCatalogFrom && found.option.provider.id === id ? [{ id, name: found.maker.name, url: found.option.modelCatalogFrom }] : [];
  });
}
/** Whether provider `id`'s list is a gateway's catalogue Poly reads (`modelCatalogFrom`), not a page's. */
export const listFetched = (id: string): boolean => makers().some(maker => maker.codex?.some(option => option.provider.id === id && Boolean(option.modelCatalogFrom)));
/** What that file holds for an option: the page's models, as Codex's `model_catalog_json` reads them; null where the page
 *  gives none. */
export const makerListText = (option: CodexOption): string | null =>
  (option.modelCatalog ? `${JSON.stringify({ models: option.modelCatalog.models }, null, 2)}\n` : null);
/**
 * The models each maker Codex's configuration defines offers, read from this catalogue by its table's address each time
 * (so an Edit from one plan to another lists the new plan's), under the maker's name, as OpenCode's model list groups a
 * provider's models under its name (`providers/models/select-dialog.tsx`, `groups`): the page's model first, then the
 * rest of its list; the menu's own row shape (`v2/model.rs` `Model`), its id `<model>@<provider id>` (`codexModel`). A
 * gateway's (`fetched`, by provider id: Codex's own rows for the catalogue Poly read, `providers.ts` `readFetchedList`)
 * stand for its page's list, each with its maker (`family`, the vendor its id begins with: "openai" of
 * "~openai/gpt-sol-latest"; none for the gateway's own), by which the menu folds them. A table at a maker's address under
 * an id of the person's own is theirs, chosen by the provider select, and lists none.
 */
export function makerModels(config: Record<string, unknown>, fetched: ReadonlyMap<string, Record<string, unknown>[]> = new Map()): Record<string, unknown>[] {
  const tables = (config.model_providers && typeof config.model_providers === 'object' ? config.model_providers : {}) as Record<string, Record<string, unknown> | null>;
  const rows: Record<string, unknown>[] = [];
  for (const maker of ordered()) {
    for (const [id, table] of Object.entries(tables)) {
      const found = matchAddress('codex', table?.base_url);
      if (found?.maker.id !== maker.id || found.option.provider.id !== id) continue;
      const option = found.option;
      const first = String(option.config.model ?? '');
      const read = fetched.get(id);
      if (read) {
        const listed = [...read.filter(row => row.model === first), ...read.filter(row => row.model !== first)];
        if (first && !listed.some(row => row.model === first)) listed.unshift({ model: first, displayName: first });
        for (const given of listed) {
          // Codex marks one model of the catalogue its default (`isDefault`); Codex's own default is the one its own list marks.
          const row: Record<string, unknown> = { ...given };
          delete row.isDefault;
          const slug = String(row.model);
          const vendor = slug.includes('/') ? slug.slice(0, slug.indexOf('/')).replace(/^~/, '') : '';
          rows.push({ ...row, id: `${slug}@${id}`, model: slug, provider: id, providerName: maker.name, ...(vendor && vendor !== id ? { family: vendor } : {}) });
        }
        continue;
      }
      const listed = option.modelCatalog?.models ?? [];
      const models: CatalogueModel[] = [...listed.filter(model => model.slug === first), ...listed.filter(model => model.slug !== first)];
      if (first && !models.length) models.push({ slug: first });
      for (const model of models) {
        rows.push({
          id: `${model.slug}@${id}`, model: model.slug, displayName: model.display_name || model.slug, description: model.description ?? '',
          provider: id, providerName: maker.name,
          ...(model.supported_reasoning_levels ? { supportedReasoningEfforts: model.supported_reasoning_levels.map(level => ({ reasoningEffort: level.effort, description: level.description ?? '' })) } : {}),
          ...(model.default_reasoning_level ? { defaultReasoningEffort: model.default_reasoning_level } : {}),
        });
      }
    }
  }
  return rows;
}
/** Each catalogue maker's Codex provider id, by the maker's name: what the page needs to read a model id of a maker that is
 *  no longer added (`codexModel`), and to name it. */
export const codexProviderNames = (): Record<string, string> => Object.fromEntries([...codexProviders()].map(([id, maker]) => [id, maker.name]));

/** An error's words with the key taken out, wherever a CLI's own refusal might have quoted it. */
export function withoutKey(error: unknown, key: string | null): Error {
  const message = error instanceof Error ? error.message : String(error);
  const clean = key ? message.split(key).join('[key]') : message;
  if (clean === message && error instanceof Error) return error;
  return error instanceof PolyError ? new PolyError(error.code, clean) : new Error(clean);
}
