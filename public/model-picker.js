// Model selector and effort/speed controls for the composer and Settings.
// Trigger button (⌃⇧M) opens a popover with a provider rail, search box, and flat model list per installed/visible
// agent (`poly.agentsOf`, `GET /api/providers/:agent/models`, honoring hidden agents/models from Settings; an ACP agent's
// list is its settings list, `src/acp-settings.ts`, its live session's own models before that is read). Picking another
// agent's model switches the conversation to that agent.
// Beside it sits the effort/speed control ("{Level} effort" or "Effort") using the selected model's (or CLI default
// model's) supported effort levels and service tiers/fast mode; hidden for models without effort/speed options. An ACP
// agent's effort is its own thought level, in its own words ("Medium thinking"), picked into `options` under the
// selector's id (its values are not Poly's effort names).
// Also provides `@` model mention completions, `/reasoning` & `/fast` helpers, and `createModelControl` for Settings.
import { poly, settingsForHost, shell } from './core.js';
import { agentMark } from './marks.js';
import { makersOf } from './final-settings/provider-catalogue.js';
import { chosenWord, getCliPermissions, isCliFull, isNativePermissionAgent, modeRow, onCliPermissions, permissionItems } from './final-compose/permissions.js';

// Display labels for reasoning effort levels.
export const EFFORT_WORD = { none: 'None', minimal: 'Minimal', low: 'Light', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Max', ultra: 'Ultra' };
export const effortWord = value => Object.hasOwn(EFFORT_WORD, value) ? EFFORT_WORD[value] : String(value).charAt(0).toUpperCase() + String(value).slice(1);
export const modelEfforts = row => (row?.supportedEffortLevels || row?.supportedReasoningEfforts?.map(item => item.reasoningEffort) || []).filter(Boolean);
// An ACP agent's value by its own name without its selector's name before it (pi-acp names its levels "Thinking:
// medium"), its first letter capitalized ("build" "Build"); the composer's and Settings' word for it.
export const optionName = (name, selector) => {
  const words = String(name ?? '');
  const bare = selector && words.toLowerCase().startsWith(`${String(selector).toLowerCase()}: `) ? words.slice(String(selector).length + 2) : words;
  return bare.charAt(0).toUpperCase() + bare.slice(1);
};

// ---- The lists, one per machine and agent for the whole page ----------------------------------------------------------
// Every picker (the message box's, a side chat's, Settings' controls) reads and draws the same lists: an ACP agent's is its
// machine's (`@acp:<connection>:<agent>`, its own lists hold no project), Claude's and Codex's their project's or control's
// scope (`<scope>:<agent>`, `scopeKey`). A list read again anywhere redraws every picker in place (`watchers`).
const lists = new Map();
// Per list: how to ask for it, when it last answered, the read under way (with when it started and whether it re-reads
// the agent), when one last answered a re-read, and what failed.
const listAsks = new Map();
const listAt = new Map();
const listReads = new Map();
const listStarted = new Map();
const listRefreshed = new Map();
const listFailures = new Map();
const watchers = new Set();
// A list this old is read again (`refresh=1`) when a menu shows it and when the window comes back to the front, as the
// agent's own providers and enabled models may have changed meanwhile.
const STALE_MS = 30_000;
const stale = key => Date.now() - (listAt.get(key) || 0) > STALE_MS;
// A refresh within this of one under way joins it, and one within this of a refresh that answered is read as an `after`:
// a provider connect asks twice, and the second ask must not re-run a reading the first just finished. Two seconds covers
// that burst and stays far under `STALE_MS`, so a later refresh still reads the agent again.
const RECENT_MS = 2_000;

// ---- Makers: one naming for every surface (the model menu, its search, Settings' Manage models) -------------------------
// A maker's slug in a gateway's model ids (OpenRouter's, as OpenCode and Kilo list them without the gateway's
// "Maker: model" names) in the words OpenRouter itself names that maker, aliases as one: "meta-llama" and "meta" as Meta.
export const MAKERS = {
  'ai21': 'AI21', 'aionlabs': 'AionLabs', 'alibaba': 'Alibaba', 'allenai': 'AllenAI', 'amazon': 'Amazon',
  'anthropic': 'Anthropic', 'arcee-ai': 'Arcee AI', 'baidu': 'Baidu', 'bytedance': 'ByteDance',
  'bytedance-seed': 'ByteDance Seed', 'cohere': 'Cohere', 'deepcogito': 'Deep Cogito', 'deepseek': 'DeepSeek',
  'google': 'Google', 'ibm-granite': 'IBM', 'ibm': 'IBM', 'inception': 'Inception', 'kwaipilot': 'Kwaipilot',
  'liquid': 'LiquidAI', 'meituan': 'Meituan', 'meta': 'Meta', 'meta-llama': 'Meta', 'microsoft': 'Microsoft',
  'minimax': 'MiniMax', 'mistral': 'Mistral', 'mistralai': 'Mistral', 'moonshotai': 'MoonshotAI', 'morph': 'Morph',
  'nousresearch': 'Nous', 'nvidia': 'NVIDIA', 'openai': 'OpenAI', 'opengvlab': 'OpenGVLab', 'openrouter': 'OpenRouter',
  'perplexity': 'Perplexity', 'prime-intellect': 'Prime Intellect', 'qwen': 'Qwen', 'stepfun': 'StepFun',
  'stepfun-ai': 'StepFun', 'tencent': 'Tencent', 'thedrummer': 'TheDrummer', 'tngtech': 'TNG', 'x-ai': 'xAI',
  'xiaomi': 'Xiaomi', 'z-ai': 'Z.ai', 'aion-labs': 'AionLabs', 'cognitivecomputations': 'Cognitive Computations',
  'inclusionai': 'inclusionAI', 'kt': 'KT', 'particle-ai': 'Particle AI', 'prism-ml': 'Prism ML', 'radixark': 'RadixArk',
  'rekaai': 'Reka AI', 'ricursiveai': 'Ricursive AI', 'sakana': 'Sakana AI', 'sao10k': 'Sao10K',
  'thinkingmachines': 'Thinking Machines', 'quiverai': 'QuiverAI', 'paperinstruments': 'Paper Instruments',
};
// An unknown slug title-cased ("foo-labs" as "Foo Labs"), never shown raw.
export const makerName = slug => MAKERS[slug.toLowerCase()] || slug.split(/[-_]/).filter(Boolean).map(word => word[0].toUpperCase() + word.slice(1)).join(' ');
// The maker of a gateway's model: its `family`, else the vendor of a `<gateway>/<vendor>/<model>` id less its alias mark
// ("~"); named as the gateway names it before its model ("Anthropic: Claude Opus 4.5", `name` being the model's name
// without its provider before it), else by its slug through `MAKERS`; null for a model of the gateway's own. The gateway's
// own word wins over the id's slug, so that "meta" and "meta-llama" read as one "Meta", "ibm-granite" as "IBM".
export function modelMaker({ id, family, name }, providerId) {
  const parts = String(id || '').split('/');
  const slug = typeof family === 'string' && family ? family : parts.length >= 3 && parts[0] === providerId ? parts[1].replace(/^~/, '') : null;
  if (!slug) return null;
  const words = String(name || '');
  const cut = words.indexOf(': ');
  return cut > 0 ? words.slice(0, cut) : makerName(slug);
}
// Models by maker (`makerFor`, `modelMaker`'s name or null), one maker under one heading however a gateway spells it
// ("amazon", "Amazon"), by the name it gives in words; a model of the gateway's own under null.
export function byMaker(members, makerFor) {
  const families = new Map();
  const spelled = new Map();
  const bare = text => text.toLowerCase().replace(/[^a-z0-9]/g, '');
  for (const row of members) {
    const said = makerFor(row);
    const known = said ? spelled.get(bare(said)) : null;
    const family = known && (known !== known.toLowerCase() || said === said.toLowerCase()) ? known : said;
    if (said) spelled.set(bare(said), family);
    if (known && family !== known) { families.set(family, families.get(known)); families.delete(known); }
    if (!families.has(family)) families.set(family, []);
    families.get(family).push(row);
  }
  return families;
}
// A gateway's models fold by maker where it holds more than this many from more than one maker.
export const GATEWAY_ROWS = 20;
// An agent's providers in one order, the model menu's and Settings' Manage models': plans, then free, then pay per token,
// then gateways (models of several makers); within each, by name, so that the order holds whatever order the agent's own
// list gives (OpenCode's swapped two providers between two readings of the same configuration).
export const providerRank = ({ plan, free, gateway }) => (plan ? 0 : gateway ? 3 : free ? 1 : 2);
export const byProviderRank = (a, b) => a.rank - b.rank || String(a.name).localeCompare(String(b.name));
// Figure 1's folds, unsearched: a free provider's first `FREE_ROWS` models, then "N more free models"; a gateway's first
// `MAKER_ROWS` makers, then "N more makers…", the makers figure 1 shows above its fold first (`LEADING_MAKERS`), then
// those with the most models. A fold that would hide one row alone does not fold.
const FREE_ROWS = 5;
// The agents whose providers Poly's key window sets up (`pages.js` `KEY_AGENTS`): the only ACP agents whose menu says
// "Add a provider…". Another ACP agent's own setup is its sign-in (`AgentInfo.signIn`), offered while it reports no model.
const KEY_AGENTS = new Set(['opencode', 'kilo', 'pi-acp']);
// The agent whose models Manage models turns on and off in its own configuration even while none is listed (`pages.js`
// `OWN_SWITCH`); another's sheet needs its list.
const OWN_SWITCH = new Set(['opencode']);
const MAKER_ROWS = 10;
const LEADING_MAKERS = new Set(['anthropic', 'deepseek', 'google', 'meta', 'mistral', 'moonshotai', 'openai', 'qwen', 'xai', 'zai']);
const bareWord = text => String(text || '').toLowerCase().replace(/[^a-z0-9]/g, '');
// Reads a list (`ask`: `{ agent, address, own, connection, machine }`), showing what it held meanwhile; with `refresh`, the engine
// reads it again from the agent itself, unless one answered it a moment ago (then that answer); with `force` (explicit
// user Refresh click), bypasses `RECENT_MS` deduplication both here and on the engine (`force=1`). Asks made while one is
// under way wait on it, but for a refresh or one `after` a change the engine told of, which follow it (a non-forced
// refresh joins one started a moment ago instead).
function readList(key, ask, { refresh = false, after = false, force = false } = {}) {
  listAsks.set(key, ask);
  const running = listReads.get(key);
  const started = listStarted.get(key);
  const wantRefresh = refresh || force;
  // The same connect's second refresh joins the first: one under way that itself re-reads and started just now, or one
  // that answered just now (then as an `after`, taking the answer the engine just computed, no new reading of the agent).
  const joining = !force && wantRefresh && Boolean(started?.refresh) && Date.now() - started.at < RECENT_MS;
  const settled = !force && wantRefresh && !joining && Date.now() - (listRefreshed.get(key) || 0) < RECENT_MS;
  if (running && !after && !force && (!wantRefresh || joining)) return running;
  const willRefresh = force || (wantRefresh && !settled) || (ask.own && rereadWanted(ask.agent, ask.connection));
  const read = (async () => {
    if (running) await running.catch(() => {});
    const before = JSON.stringify(lists.get(key) ?? null);
    const hadFailure = listFailures.get(key) || null;
    try {
      // Just connected to a provider: read again (`rereadAfterConnect`); its slow second ask waits on the same reading.
      const again = force || (wantRefresh && !settled) || (ask.own && rereadWanted(ask.agent, ask.connection));
      const join = ask.address.includes('?') ? '&' : '?';
      const params = [];
      if (again) params.push('refresh=1');
      if (force) params.push('force=1');
      let data = await poly.get(params.length ? `${ask.address}${join}${params.join('&')}` : ask.address);
      // An ACP agent's list still read (Kilo's takes 13 s): what is known now, then the list once it is read.
      const keep = answer => {
        lists.set(key, { models: Array.isArray(answer?.models) ? answer.models : [], effort: answer?.effort || null, selectors: Array.isArray(answer?.selectors) ? answer.selectors : [],
          ...(answer?.pending ? { pending: true } : {}), ...(answer?.signedIn === false ? { signedIn: false } : {}),
          ...(Array.isArray(answer?.unread) && answer.unread.length ? { unread: answer.unread } : {}) });
      };
      if (data?.pending) {
        if (!lists.has(key) || !lists.get(key).models.length) { keep(data); tell(key, ask.agent, true); }
        data = await poly.get(`${ask.address}${join}wait=1`);
      }
      keep(data);
      if (data?.pending) {
        // Still reading in the engine past `WAIT_LONG_MS`: leave `listAt` stale so reopening re-checks immediately, and
        // never stamp `listRefreshed`; `agent-lists` SSE arrives when the background read finishes.
        listAt.delete(key);
      } else {
        listAt.set(key, Date.now());
        // A successful refresh that answered: the next automatic one within `RECENT_MS` reads this answer instead.
        if (again && !data?.error) listRefreshed.set(key, Date.now());
      }
      if (ask.own) rereadAnswered(ask.agent, ask.connection, data, again);
      // What failed where an ACP agent's settings list names nothing, as for a list that could not be read.
      if (data?.error && !data.models?.length) listFailures.set(key, data.error);
      else listFailures.delete(key);
    } catch (error) {
      listFailures.set(key, error.message);
    } finally {
      if (listReads.get(key) === read) { listReads.delete(key); listStarted.delete(key); }
      tell(key, ask.agent, JSON.stringify(lists.get(key) ?? null) !== before || (listFailures.get(key) || null) !== hadFailure);
    }
  })();
  listReads.set(key, read);
  listStarted.set(key, { at: Date.now(), refresh: willRefresh });
  tell(key, ask.agent, false);
  return read;
}
// Every picker redraws; listeners elsewhere (headers naming models, Settings' rows) hear `models` once a list changed.
function tell(key, agent, changed) {
  for (const watch of watchers) watch(key);
  // The usage popup's and panel's Refresh turn with the lists (`usage.js` `drawRefresh`).
  shell.emit('lists', key);
  if (changed) shell.emit('models', agent);
}
/**
 * The one refresh (the model menu's, the usage popup's and Settings' per-agent Refresh): every list a picker has read,
 * or those of `agent` and/or the machine `connection` names (null: this Mac), read again from the agents themselves, and
 * every agent's plan usage with them (`poly.usage.refreshEverything`, `usage.js`). Resolves once every list answered.
 */
export function refreshLists({ agent = null, connection, usage = true, force = usage } = {}) {
  const asked = [...listAsks].filter(([, ask]) => (!agent || ask.agent === agent) && (connection === undefined || ask.machine === (connection || null)));
  if (usage) poly.usage?.refreshEverything?.();
  return Promise.all(asked.map(([key, ask]) => readList(key, ask, { refresh: true, force })));
}
// Whether a list of `agent` is being read again; any agent's, without one.
export const listsBusy = (agent = null) => [...listReads.keys()].some(key => !agent || key.endsWith(`:${agent}`));
// The window back to the front: the list each picker shows for its chosen agent, where stale (`STALE_MS`).
const fronts = new Set();
window.addEventListener('focus', () => {
  for (const front of fronts) {
    const wanted = front();
    if (wanted && stale(wanted[0]) && !listReads.has(wanted[0])) readList(wanted[0], wanted[1], { refresh: Boolean(wanted[1].own || wanted[1].agent === 'antigravity') });
  }
});
// A model's provider as its agent's own list names it (`provider`, an id or `{ id, name }`, and `providerName`, the
// engine's one name for it, `agent-keys.ts` `providerName`), with its plan where it is one (`plan`: true, or the plan's
// name); else null. A bare `<slug>/<model>` id names none, so that no slug heads a group.
function rowProvider(row) {
  if (!(row?.id || row?.model || row?.value)) return null;
  const given = row.provider;
  const plan = typeof row.plan === 'string' && row.plan ? row.plan : row.plan === true ? true : null;
  const id = given && typeof given === 'object' ? given.id || null : typeof given === 'string' ? given : null;
  const name = (given && typeof given === 'object' ? given.name : null) || row.providerName || null;
  return id || name ? { id: id || name, name: name || id, plan } : null;
}
// What an ACP agent runs a model on, from its machine's list (`lists`), for the usage rows (`usage.js`): its provider's
// name and, where it is a plan, the plan's name (`plan`); `model` null for the model it runs with none picked. Null where
// the list is not read or names no provider.
function providerFacts(agent, model = null, connection = null) {
  const listed = lists.get(`@acp:${connection || ''}:${agent}`)?.models || [];
  const row = model ? listed.find(item => [item.id, item.model, item.value].includes(model)) : listed.find(item => item.isDefault === true);
  const provider = rowProvider(row);
  return provider ? { id: provider.id, name: provider.name, plan: provider.plan === true ? provider.name : provider.plan, free: row.free === true } : null;
}
// Full access the first time it is picked on this Mac, in any box (the message box, a side chat, Compare): asked once, as
// Codex asks before its own, and never again once turned on (`full-access-confirmed`). True where it may go on.
export async function confirmFull(agentName) {
  if (poly.store.get('full-access-confirmed', false) === true) return true;
  const yes = await poly.ui.confirm({ title: 'Turn on Full access?', body: `${agentName} will run every tool and command without asking you first.`, confirm: 'Turn on' });
  if (yes) poly.store.set('full-access-confirmed', true);
  return Boolean(yes);
}
// The providers an ACP agent's list holds on a machine (`{ id, name, plan }`, in its order), for the limit row's offers
// (`composer.js` `referral`); null where its list is not read, could not be read, or is still being read: unknown.
function providerList(agent, connection = null) {
  const key = `@acp:${connection || ''}:${agent}`;
  const listed = lists.get(key);
  if (!listed || listed.pending || listFailures.has(key) || !listed.models.length) return null;
  return [...new Map(listed.models.map(rowProvider).filter(Boolean).map(provider => [provider.id, provider])).values()];
}
// An agent's list on a machine as Settings › Agents shows it (no project), the same list every picker draws: `list` what is
// known (`{ models, effort, selectors, pending }`, else null), `read` asks for it (with `refresh`, from the agent itself),
// `failure` what a read could not get; every listener hears each answer (`lists`, `models`). `own`: an ACP agent other
// than Antigravity, whose list is its machine's whatever the project.
function machineList(agent, { connection = null, own = false } = {}) {
  const key = own ? `@acp:${connection || ''}:${agent}` : `${connection ? `@${connection}` : '-'}:${agent}`;
  const address = `/api/providers/${encodeURIComponent(agent)}/models${connection ? `?connection=${encodeURIComponent(connection)}` : ''}`;
  return { key, ask: { agent, own, connection: connection || null, machine: connection || null, address } };
}
Object.assign(poly.models, {
  refresh: options => refreshLists(options), busy: listsBusy, provider: providerFacts, providers: providerList,
  list: (agent, where) => lists.get(machineList(agent, where).key) ?? null,
  read: (agent, where = {}) => { const { key, ask } = machineList(agent, where); return readList(key, ask, { refresh: Boolean(where.refresh), force: Boolean(where.force) }); },
  failure: (agent, where) => listFailures.get(machineList(agent, where).key) || null,
});
// A provider saved in Settings › Agents (`final-settings/provider-catalogue.js`), or connected through the agent's own
// login: its lists read again from it, once for the page, showing what they held meanwhile.
poly.on('provider', event => { if (event?.agent) refreshLists({ agent: event.agent, connection: event.connection ?? null, usage: false, force: false }); });
// The engine's word that an agent's lists changed on a machine (`EngineEvent` `agent-lists`: its own sign-in or
// configuration files, a refresh, a session reporting models): each list of it read, as the engine now holds it.
poly.on('agent-lists', event => {
  if (!event?.agent) return;
  for (const [key, ask] of listAsks) if (ask.agent === event.agent && ask.machine === (event.connection || null)) readList(key, ask, { after: true });
});
// Agents a provider was just connected to or removed from: snapshot the previously cached list immediately so the first
// refreshed read clears the entry right away instead of forcing `refresh=1` for minutes. Synchronous key saves/removes
// (`immediate: true`, or default when `watch` is false) clear after one non-pending refreshed read; asynchronous
// terminal/OAuth logins (`watch: true`) keep a bounded 2-minute window that clears on the first change.
const rereads = new Map();
const REREAD_WATCH_MS = 2 * 60_000;
function listSnapshot(agent, connection = null) {
  const current = lists.get(`@acp:${connection || ''}:${agent}`);
  return current && !current.pending ? JSON.stringify(current.models ?? []) : null;
}
export function rereadAfterConnect(agent, connection = null, { immediate = false, watch = false } = {}) {
  const key = `${connection || ''}:${agent}`;
  const seen = listSnapshot(agent, connection);
  rereads.set(key, {
    until: Date.now() + (watch ? REREAD_WATCH_MS : 60_000),
    seen,
    immediate: immediate || !watch,
    watch: Boolean(watch),
  });
}
// Whether an ask of an agent's list reads it again; told each answer, which ends the re-reading once a refreshed read
// completes (for synchronous saves) or once the list changes (for asynchronous terminal/OAuth watches).
export function rereadWanted(agent, connection = null) {
  const key = `${connection || ''}:${agent}`;
  const entry = rereads.get(key);
  if (!entry) return false;
  if (Date.now() > entry.until) { rereads.delete(key); return false; }
  return true;
}
export function rereadAnswered(agent, connection, answer, refreshed = false) {
  const key = `${connection || ''}:${agent}`;
  const entry = rereads.get(key);
  if (!entry || answer?.pending) return;
  const words = JSON.stringify(answer?.models ?? []);
  if (entry.seen !== null && entry.seen !== words) { rereads.delete(key); return; }
  if (entry.immediate) {
    if (refreshed) rereads.delete(key);
    return;
  }
  if (entry.seen === null) entry.seen = words;
}

// Puts `fresh` into `parent` in order, keeping in place each child that reads the same as a fresh one (its markup), so
// that the open menu drawn again as lists answer keeps its unchanged rows' nodes, and with them a press under way
// (WebKit drops a click whose row was replaced between press and release). Only what differs is removed or inserted;
// a kept node never moves. A row's markup names all its click acts on (`data-agent`, `data-model`, `data-key`).
function keepSame(parent, fresh) {
  const old = [...parent.children];
  const spare = new Map();
  old.forEach((node, at) => { const ats = spare.get(node.outerHTML); if (ats) ats.push(at); else spare.set(node.outerHTML, [at]); });
  let from = 0;
  const nodes = fresh.map(node => {
    const ats = spare.get(node.outerHTML);
    while (ats?.length && ats[0] < from) ats.shift();
    if (!ats?.length) return node;
    from = ats.shift() + 1;
    return old[from - 1];
  });
  const kept = new Set(nodes);
  for (const node of old) if (!kept.has(node)) node.remove();
  nodes.forEach((node, at) => { if (parent.children[at] !== node) parent.insertBefore(node, parent.children[at] || null); });
}

// `composer` provides `selection()`, `selectModel`, `setEffort`, `setOption`, `locked()`, `off()` (e.g. disconnected
// host), `focus()`, `node`, and optionally `setSpeed`. `heading` titles both popovers; `project: false` is used outside
// a project (Settings); `only` restricts the picker to a single agent; `compare`, the chat box's alone, opens Compare.
export function createPicker(view, composer, { heading = null, project: inProject = true, only = null, projectId: fixedProjectId = null, compare = null } = {}) {
  const { poly, make, button, svg, enc } = view;
  // The page's lists (`lists`): what this picker reads and draws, by `keyOf`.
  const catalog = lists;
  let scope = null;
  let query = '';
  let highlighted = -1;
  let saving = false;
  let failure = '';
  let purpose = null;
  // Turn signature last rendered into the open popover, so an open picker redraws when a turn starts or finishes.
  let drawnFor = null;
  // The search last drawn (`draw`), by which a new one starts from the top of its results.
  let drawnQuery = '';
  // Suppress re-entrant watcher redraws during `show()`, and avoid replacing `trigger`'s children when unchanged.
  let opening = false;
  let triggerSig = '';

  const popup = make('div', 'picker-popover model-control');
  popup.setAttribute('popover', 'auto');
  popup.setAttribute('role', 'dialog');
  popup.setAttribute('aria-label', 'Select model');
  const title = make('p', 'picker-title');
  const search = make('input', 'picker-search');
  Object.assign(search, { type: 'search', placeholder: 'Search models', autocomplete: 'off', spellcheck: false });
  search.setAttribute('aria-label', 'Search models');
  const status = make('p', 'picker-status');
  status.setAttribute('role', 'status');
  const list = make('div', 'picker-list');
  list.setAttribute('role', 'listbox');
  const custom = make('div', 'picker-custom');
  const customId = make('input', 'picker-custom-id');
  Object.assign(customId, { maxLength: 200, placeholder: 'Model ID' });
  customId.setAttribute('aria-label', 'Model ID');
  // Custom model ID entry: when the active Codex model belongs to a configured third-party provider (`makerOf`) that is
  // still enabled, qualify the typed ID with `@<provider>` (unless already suffixed), matching the engine's `codexModel`
  // last-`@` splitting so IDs containing `@` (e.g. `vendor/model@2025`) work cleanly. Otherwise use the plain model ID.
  function typedOn() {
    const selection = composer.selection();
    if (listedAgent() !== 'codex' || selection.agent !== 'codex' || gone('codex', selection.model)) return null;
    const maker = makerOf('codex', selection.model);
    return maker ? { provider: selection.model.slice(selection.model.lastIndexOf('@') + 1), name: maker.name } : null;
  }
  const labelCustom = () => {
    const on = typedOn();
    const words = on ? `Model ID on ${on.name}` : 'Model ID';
    customId.placeholder = words;
    customId.setAttribute('aria-label', words);
  };
  const useCustom = () => {
    const id = customId.value.trim();
    const on = typedOn();
    if (id) choose({ id: listedAgent(), kind: 'native' }, { id: on && !id.endsWith(`@${on.provider}`) ? `${id}@${on.provider}` : id });
  };
  custom.append(customId, button('btn btn-small', 'Use', useCustom));
  custom.hidden = true;
  const customToggle = button('picker-row picker-foot', 'Use a model ID…', () => { custom.hidden = !custom.hidden; if (!custom.hidden) customId.focus(); });
  // Footer provider-setup entry below "Use a model ID…" (chat menus only; omitted in Settings): opens the relevant
  // provider configuration dialog (`poly.settings.setUpProvider`) for Codex ("Add a provider…"), Claude Code ("Add a
  // provider…" or "Change provider…" depending on active provider kind), or OpenCode, Kilo and Pi (the key window).
  const providerRow = button('picker-row picker-foot picker-foot-next', '', () => setUpFromMenu());
  providerRow.hidden = true;
  const isRemoteClient = () => poly.state.remoteSession?.remote === true;
  // Claude Code's provider on each machine ('' for this Mac) as its settings say (`account` or another kind); undefined
  // while it is read, null where it could not be (no row then; asked again when the menu opens). Read once, and again
  // after a provider is saved there.
  const claudeKinds = new Map();
  function readClaudeKind() {
    if (isRemoteClient()) return;
    const connection = view.connection() || '';
    if (claudeKinds.has(connection)) return;
    claudeKinds.set(connection, undefined);
    poly.get(`/api/integrations?kind=provider&agent=claude${connection ? `&connection=${enc(connection)}` : ''}`)
      .then(answer => { claudeKinds.set(connection, answer?.error ? null : answer?.kind || 'account'); }, () => { claudeKinds.set(connection, null); })
      .finally(() => { if (isOpen()) draw(); });
  }
  function providerWords(agent) {
    if (!inProject || isRemoteClient()) return null;
    if (agent === 'codex') return 'Add a provider…';
    if (agent === 'claude') {
      const kind = claudeKinds.get(view.connection() || '');
      return !kind ? null : kind === 'account' ? 'Add a provider…' : 'Change provider…';
    }
    const info = view.agents().find(item => item.id === agent);
    return KEY_AGENTS.has(agent) && info?.installed && !info.custom ? 'Add a provider…' : null;
  }
  async function setUpFromMenu() {
    const agent = listedAgent();
    const connection = view.connection() || null;
    close();
    try { await poly.settings.setUpProvider(agent, '', connection); } catch (error) { (view.fail || shell.fail)(error.message); }
  }
  // Left agent rail (modeled on T3 Code's `ModelPickerSidebar.tsx`): shows each agent's logo down the left and its models
  // on the right; hides while searching so matches across all agents appear together. ← from an empty search focuses the
  // rail, → returns to search, and ↑/↓ switch agents.
  const rail = make('div', 'picker-rail');
  rail.setAttribute('role', 'toolbar');
  rail.setAttribute('aria-orientation', 'vertical');
  rail.setAttribute('aria-label', 'Agents');
  // Beside the search, the one refresh (`refreshLists`): every agent's providers and models read again from the agents
  // themselves, and every plan's usage with them; it turns while they are read, and every picker redraws in place.
  const refreshButton = button('icon-btn picker-refresh', '', () => { refreshLists({ force: true }).catch(() => {}); draw(); });
  refreshButton.append(svg('refresh'));
  refreshButton.title = 'Refresh models and providers';
  refreshButton.setAttribute('aria-label', 'Refresh models and providers');
  const head = make('div', 'picker-head');
  head.append(search, refreshButton);
  // The agent's models in Settings › Agents (its "Edit models…"; `poly.settings.manageModels` where Settings offers it).
  const manageRow = button('picker-row picker-foot picker-foot-next', 'Manage models…', () => {
    const agent = listedAgent();
    const connection = view.connection() || null;
    close();
    Promise.resolve(poly.settings.manageModels ? poly.settings.manageModels(agent, connection) : poly.settings.open('agents'))
      .catch(error => (view.fail || shell.fail)(error.message));
  });
  manageRow.hidden = true;
  // Compare agents… in the model menu, where Cursor's "Use Multiple Models" and T3 Code's several-model pick sit: the
  // chat box's menu only (`compare`), in a project, as `/compare` is offered.
  const compareRow = button('picker-row picker-foot picker-foot-next', 'Compare agents…', () => { close(); compare(); });
  compareRow.hidden = true;
  // Compare in the menu itself, as VS Code's Compare Models and Cursor's Use Multiple Models: a switch under the search
  // turns the model rows into ticks, 2–3 of any agents' models (`ticks`), and Send starts the comparison (`composer.js`
  // `sendCompare`, `compare.js` `startCompare`). Where `compareRow` is, in a menu opened for nothing else.
  const compareSwitch = make('input', 'toggle');
  compareSwitch.type = 'checkbox';
  compareSwitch.setAttribute('role', 'switch');
  const compareTag = make('span', 'picker-switch-tag');
  const compareBar = make('label', 'picker-switch');
  compareBar.append(make('span', 'picker-switch-name', 'Compare agents'), compareTag, compareSwitch);
  compareBar.hidden = true;
  const body = make('div', 'picker-body');
  body.append(title, head, compareBar, status, list, customToggle, custom, providerRow, manageRow, compareRow);
  popup.append(rail, body);
  // The agent whose models the menu lists while no search is typed.
  let railAgent = null;

  const trigger = button('picker-trigger', '');
  trigger.setAttribute('aria-haspopup', 'dialog');
  trigger.setAttribute('aria-expanded', 'false');
  // Effort/speed control beside the model button ("High effort ⌄", "Effort ⌄"), with a compact rising-bars icon shown
  // only when narrow composer widths collapse the text label.
  const effortWords = make('span', 'effort-word');
  const effortGlyph = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  effortGlyph.setAttribute('viewBox', '0 0 24 24');
  effortGlyph.setAttribute('class', 'icon effort-glyph');
  effortGlyph.setAttribute('aria-hidden', 'true');
  const bars = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  bars.setAttribute('d', 'M6 18v-4M12 18v-8M18 18V6');
  effortGlyph.append(bars);
  const effort = button('composer-chip effort-control', '', () => openEffort());
  effort.setAttribute('aria-haspopup', 'menu');
  effort.append(effortGlyph, effortWords, svg('chevron-down'));

  const isOpen = () => popup.matches(':popover-open');
  const idOf = row => row.id || row.model || row.value || '';
  const nameOf = row => row.displayName || row.name || idOf(row) || 'Default model';
  const scopeKey = () => (inProject ? scope || poly.state.project?.id : fixedProjectId || (view.connection?.() ? `@${view.connection()}` : '-'));
  // An ACP agent's list is its machine's, whatever the project (`lists`).
  const keyOf = agent => (isGeneric(agent) ? `@acp:${view.connection?.() || ''}:${agent}` : `${scopeKey()}:${agent}`);
  const fetching = { has: agent => listReads.has(keyOf(agent)) };
  const failures = { has: agent => listFailures.has(keyOf(agent)), get: agent => listFailures.get(keyOf(agent)) };
  const isAcp = id => view.isAcp(id);
  const hasModelList = id => !isAcp(id) || id === 'antigravity';
  // An ACP agent other than Antigravity (whose controls are Poly's unified ones): its list is its settings list.
  const isGeneric = id => isAcp(id) && id !== 'antigravity';
  // The chat's live session's selector of a category, for the agent the chat is on, while its process runs.
  // The chat's selectors are its saved agent's (else the start's) live process's (`engine.ts` `selectors`): read by that
  // agent's, not by the box's choice, so that a switch not yet saved never reads the last agent's, and asking needs no
  // selection of the box's (adopting one asks this).
  const liveAgent = () => view.chat()?.selection?.agent ?? settingsForHost(view.connection?.() || null)?.start?.agent ?? null;
  const liveOf = (agent, category) => (view.chat() && agent === liveAgent() ? view.chat().selectors?.find(item => item.category === category) || null : null);
  const hiddenAgents = () => settingsForHost(view.connection())?.hidden || [];
  // The agent's list names a model (its settings list, as Settings' Manage models reads it).
  const listsModels = agent => (catalog.get(keyOf(agent))?.models || []).some(row => idOf(row) && row.value !== 'default');
  // It reports a model anywhere: its list, or its live session's own while the list names none (`rowsOf`).
  const reportsModels = agent => listsModels(agent) || Boolean(isGeneric(agent) && liveOf(agent, 'model')?.options?.length);
  // An installed ACP agent with its own sign-in (`AgentInfo.signIn`: its `terminal-auth`, else its connect line) and no key
  // window of Poly's.
  const signsIn = agent => isGeneric(agent.id) && !KEY_AGENTS.has(agent.id) && agent.installed && !agent.custom && Boolean(agent.signIn?.command);
  // "Sign in…": the agent's own sign-in, run as Settings' Account row runs it (`poly.settings.signIn`), on the chat's machine.
  function signInRow(agent) {
    const row = button('picker-row', 'Sign in…', () => {
      const connection = view.connection() || null;
      close();
      Promise.resolve(poly.settings.signIn ? poly.settings.signIn(agent.id, connection) : poly.settings.open('agents'))
        .catch(error => (view.fail || shell.fail)(error.message));
    });
    row.dataset.nav = 'true';
    row.dataset.agent = agent.id;
    return row;
  }
  // Agents offered in the menu: installed on the project's machine and not hidden in Settings (always keeping the currently
  // selected agent visible so a chat on a hidden agent remains readable). With `only`, returns that agent alone.
  function agents() {
    if (only) return [view.agents().find(agent => agent.id === only) || { id: only, name: view.agentName(only), kind: 'native' }];
    const own = composer.selection().agent;
    const shown = agent => agent.id === own || !hiddenAgents().includes(agent.id);
    const known = view.agents().filter(agent => agent.installed && shown(agent));
    return known.length ? known : [{ id: 'claude', name: 'Claude', kind: 'native' }, { id: 'codex', name: 'Codex', kind: 'native' }].filter(shown);
  }
  // Section ordering: active/target agent first, then Settings order, then remaining agents.
  function ordered() {
    const first = purpose?.first || composer.selection().agent;
    const order = settingsForHost(view.connection())?.order || [];
    const rank = id => (id === first ? -1 : order.includes(id) ? order.indexOf(id) : order.length);
    return [...agents()].sort((a, b) => rank(a.id) - rank(b.id));
  }
  // Keep the provider rail in Settings order so icons never jump under the pointer while clicking.
  function railAgents() {
    const order = settingsForHost(view.connection())?.order || [];
    const rank = id => (order.includes(id) ? order.indexOf(id) : order.length);
    return [...agents()].sort((a, b) => rank(a.id) - rank(b.id));
  }
  const railShown = () => !only && !query && agents().length > 1;
  // The agent a typed model ID goes to: the rail's, else the next message's.
  const listedAgent = () => (railShown() && railAgent ? railAgent : composer.selection().agent);
  function drawRail() {
    rail.hidden = !railShown();
    if (rail.hidden) return;
    const focused = rail.contains(document.activeElement);
    keepSame(rail, railAgents().map(agent => {
      // Its list from the top, the row ⏎ takes (its first) in view.
      const pick = button('picker-rail-agent', '', () => { railAgent = agent.id; highlighted = -1; freshen(agent.id); draw(); list.scrollTop = 0; rail.querySelector('[aria-pressed="true"]')?.focus(); });
      pick.dataset.agent = agent.id;
      pick.append(view.mark(agent.id));
      pick.title = agent.name;
      pick.setAttribute('aria-label', agent.name);
      pick.setAttribute('aria-pressed', String(agent.id === railAgent));
      return pick;
    }));
    if (focused) rail.querySelector('[aria-pressed="true"]')?.focus();
  }
  rail.addEventListener('keydown', event => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const picks = [...rail.querySelectorAll('.picker-rail-agent')];
    const at = picks.indexOf(document.activeElement);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      picks[(at + (event.key === 'ArrowDown' ? 1 : -1) + picks.length) % picks.length]?.click();
    } else if (event.key === 'ArrowRight') { event.preventDefault(); search.focus(); }
  });
  // While a project list loads we can use another of this machine's lists for labels and effort.
  // Another machine may have a different account, model catalogue and supported efforts.
  function* otherLists(agent) {
    const current = keyOf(agent);
    const machine = view.connection?.() || null;
    for (const [key, value] of catalog) {
      const ask = listAsks.get(key);
      if (key !== current && ask?.agent === agent && ask.machine === machine) yield value;
    }
  }
  const matchIn = (models, id) => (models || []).find(row => [row.id, row.model, row.value, row.resolvedModel].includes(id))
    || (models || []).find(row => row.resolvedModel && String(id).startsWith(`${row.resolvedModel}-`)) || null;
  function rowFor(agent, id) {
    if (!id) return null;
    const own = matchIn(catalog.get(keyOf(agent))?.models, id);
    if (own) return own;
    if (!catalog.has(keyOf(agent))) for (const value of otherLists(agent)) { const found = matchIn(value.models, id); if (found) return found; }
    // An ACP agent's model its live session lists and its list does not (yet).
    const option = isGeneric(agent) ? liveOf(agent, 'model')?.options.find(item => item.value === id) : null;
    return option ? { id: option.value, displayName: option.name } : null;
  }
  // Generic ACP lists are already keyed by machine.
  const settingsOf = agent => catalog.get(keyOf(agent)) ?? null;
  // An ACP agent's effort for a model (none: its default): its selector's id and name, the model's values and their
  // names, and the value it runs at with none picked: its live session's where that runs the model, else its list's.
  function acpEffort(agent, model) {
    const listed = settingsOf(agent);
    const live = liveOf(agent, 'thought_level');
    const liveModel = liveOf(agent, 'model');
    const running = Boolean(live) && (!model || model === liveModel?.current);
    const row = model ? rowFor(agent, model) : defaultRow(agent);
    const id = running ? live.id : listed?.effort?.id || null;
    const name = running ? live.name : listed?.effort?.name || 'Effort';
    const values = running ? live.options.map(option => option.value) : (row?.supportedEffortLevels || []);
    // An agent's own value named "Default" (OpenCode's `default`: no variant of the model's, so its provider's own effort)
    // is "Model default", never the same word as Poly's "Default", the level it runs with none picked.
    const named = value => optionName((running ? live.options.find(option => option.value === value)?.name : null) || listed?.effort?.labels?.[value] || value, name);
    const label = value => (/^default$/i.test(named(value)) ? 'Model default' : named(value));
    // Its own "default" as the level it runs with none picked is Poly's "Default" alone, never "Default (Model default)".
    const standard = row?.defaultReasoningEffort && !/^default$/i.test(named(row.defaultReasoningEffort)) ? row.defaultReasoningEffort : null;
    return { id, name, values, label, standard };
  }
  const chosenRow = () => rowFor(composer.selection().agent, composer.selection().model);
  // A Codex model of a maker's, `<model>@<provider id>` (the engine's `codexModel`): its model and its maker's name, read by
  // the catalogue's provider ids, so that any other `@` stays part of the model; else null. With no row for it, its maker is
  // no longer added to Codex, or the list is not read yet.
  function makerOf(agent, id) {
    const at = agent === 'codex' && id ? id.lastIndexOf('@') : -1;
    const maker = at > 0 ? makersOf('codex').find(item => item.options.some(option => option.provider === id.slice(at + 1))) : null;
    return maker ? { model: id.slice(0, at), name: maker.name } : null;
  }
  // A model in words: a maker's as OpenCode's control names one, "{provider} / {model}", a model ID typed for a maker still
  // added too (its rows in the agent's list); one whose maker is gone, the agent's list read and lacking that maker's rows,
  // as its "{{model}} (unavailable)" (`dialog.model.unavailable`); else its name, or the id it was given.
  function wordsOf(agent, id) {
    const row = rowFor(agent, id);
    if (row) return withProvider(agent, row);
    const maker = makerOf(agent, id);
    if (!maker) return isGeneric(agent) && acpGone(agent, id) ? `${id} (unavailable)` : String(id);
    return gone(agent, id) ? `${maker.model} (unavailable)` : `${maker.name} · ${maker.model}`;
  }
  // An ACP agent's model it no longer offers: not in its live session's list while one runs, else not in its settings
  // list, read in full (not while a reading is under way).
  function acpGone(agent, id) {
    const live = liveOf(agent, 'model');
    if (live) return !live.options.some(option => option.value === id);
    const listed = settingsOf(agent);
    return Boolean(listed) && !listed.pending && !failures.has(agent) && !matchIn(listed.models, id);
  }
  // A maker's model whose maker is no longer added to the agent: its list, read, has none of that maker's rows.
  function gone(agent, id) {
    if (!makerOf(agent, id)) return false;
    const provider = id.slice(id.lastIndexOf('@') + 1);
    const listed = catalog.get(keyOf(agent))?.models;
    return Boolean(listed) && !listed.some(item => item.provider === provider);
  }
  // Locate the CLI's marked default model (`value === 'default'` for Claude, `isDefault` for Codex) to derive effort
  // options when no explicit model is selected.
  function defaultRow(agent) {
    // Codex marks the catalog default even when config/read names another model with different reasoning levels.
    const configured = agent === 'codex' && rowFor(agent, composer.cliDefaults?.(agent)?.defaultModel);
    if (configured) return configured;
    const isDefault = row => row.value === 'default' || row.isDefault === true;
    const own = (catalog.get(keyOf(agent))?.models || []).find(isDefault);
    if (catalog.has(keyOf(agent))) return own ?? null;
    for (const value of otherLists(agent)) { const found = (value.models || []).find(isDefault); if (found) return found; }
    return null;
  }
  // The row the box runs; while the open menu compares, a row ticked (`ticks`), as VS Code's rows are the attempts then.
  const selected = (agent, row) => {
    if (ticking()) return ticks().some(tick => tick.agent === agent.id && tick.model === idOf(row));
    const selection = composer.selection();
    if (selection.agent !== agent.id) return false;
    return (selection.model || olderPick(selection) || '') === idOf(row);
  };
  // A model an older chat picked into `options` (the menu before this one put an ACP agent's there, under its model
  // selector's id: its live session's, else `model` or `models`), which its next turn still runs while `model` is unset.
  const olderIds = agent => [...new Set([liveOf(agent, 'model')?.id, 'model', 'models'].filter(Boolean))];
  const olderPick = selection => (isGeneric(selection.agent) && !selection.model
    ? olderIds(selection.agent).map(id => selection.options?.[id]).find(Boolean) || null : null);
  // An ACP agent's picks after a model pick (`selectModel`): an older chat's model pick in `options` taken back, so that
  // `model` alone names it; and an effort the model does not offer back to its own default, a default of Settings'
  // (`fallback`, its picks) that the model offers in its place. Null for none.
  function fitOptions(agent, model, options, fallback = null) {
    if (!isGeneric(agent)) return options || null;
    const next = { ...options };
    for (const id of olderIds(agent)) if (next[id]) next[id] = null;
    const key = acpEffort(agent, model).id;
    const allowed = supportedEfforts(agent, model);
    if (key && Array.isArray(allowed)) {
      const usable = fallback?.[key] && allowed.includes(fallback[key]) ? fallback[key] : null;
      if (next[key] ? !allowed.includes(next[key]) : usable) next[key] = usable;
    }
    return Object.keys(next).length ? next : null;
  }
  // ---- Compare: the switch and its ticks ------------------------------------------------------------------------------
  // Each chat's own ticks (a new chat's by its project), in memory only, as VS Code's and T3 Code's picks are: `{ on,
  // ticks: [{ agent, model }] }`, `model` '' for an agent's Default row. 2–3, as Compare takes (`src/compare.ts`).
  const COMPARE_MOST = 3;
  const compares = new Map();
  const compareKey = () => poly.state.chatId || `new:${poly.state.project?.id || ''}`;
  // The menu's key while it is open (`show`), by which closing it settles the chat it was opened on.
  let openKey = null;
  // Compare is offered where Compare agents… is: the chat box's menu, in a project, a chat neither archived nor away.
  const compareOffered = () => Boolean(compare) && !only && Boolean(poly.state.project) && !view.chat()?.archived && !composer.off?.();
  // The switch on for this chat, in a menu opened for nothing else.
  const comparing = () => !purpose && compareOffered() && Boolean(compares.get(compareKey())?.on);
  const ticking = () => isOpen() && comparing();
  // Its ticks, an agent hidden or gone since dropping its own (VS Code's `retainModels`).
  function ticks() {
    const state = compares.get(compareKey());
    if (!state?.on) return [];
    const shown = new Set(agents().map(agent => agent.id));
    state.ticks = state.ticks.filter(tick => shown.has(tick.agent));
    return state.ticks;
  }
  // The box's own pick as a tick: its row (`selected`).
  const ownTick = () => { const selection = composer.selection(); return { agent: selection.agent, model: selection.model || olderPick(selection) || '' }; };
  // Nothing to compare: fewer than two rows in the whole menu (one agent shown with one model).
  function compareBlocked() {
    if (agents().reduce((count, agent) => count + rowsOf(agent).length, 0) >= 2) return '';
    return agents().some(agent => fetching.has(agent.id)) ? 'Loading…' : 'Needs a second model';
  }
  // The switch: on, the box's own pick is the first tick (T3 Code's); off, the ticks go and the box is on its own pick,
  // which ticks never change (VS Code's).
  function setCompare(on) {
    if (on) compares.set(compareKey(), { on: true, ticks: [ownTick()] });
    else compares.delete(compareKey());
    highlighted = -1;
    draw();
    changedCompare();
  }
  function toggleTick(agent, model) {
    const state = compares.get(compareKey());
    if (!state?.on) return;
    const at = ticks().findIndex(tick => tick.agent === agent && tick.model === model);
    if (at >= 0) state.ticks.splice(at, 1);
    else if (state.ticks.length < COMPARE_MOST) state.ticks.push({ agent, model });
    const row = navigable().findIndex(node => node.classList.contains('active'));
    draw();
    highlight(row, false);
    changedCompare();
  }
  // The box redrawn as the ticks change: its chip, Send and placeholder (`composer.js` `update`, which updates this).
  const changedCompare = () => (typeof composer.update === 'function' ? composer.update() : update());
  // The ticks Send compares, each `{ agent, model, own }` (`own`: the box's own pick): 2–3 while the switch is on; else null.
  function comparePicks() {
    if (!comparing()) return null;
    const list = ticks();
    if (list.length < 2) return null;
    const own = ownTick();
    return list.map(tick => ({ agent: tick.agent, model: tick.model, own: tick.agent === own.agent && tick.model === own.model }));
  }
  // The chip's words for the ticks: each agent's name, an agent ticked twice by its models too ("Claude · Opus").
  function pickWords(picks) {
    return picks.map(pick => {
      const name = view.agentName(pick.agent);
      const twice = picks.filter(other => other.agent === pick.agent).length > 1;
      return twice ? `${name} · ${pick.model ? wordsOf(pick.agent, pick.model) : defaultModelLabel(pick.agent)}` : name;
    });
  }
  compareSwitch.addEventListener('change', () => setCompare(compareSwitch.checked));
  // Resolve actual CLI-configured default model/effort so "Default" labels show what will actually run; an ACP agent's,
  // the model its settings list says it starts with.
  function defaultModelLabel(agentId) {
    const raw = composer.cliDefaults?.(agentId)?.defaultModel;
    if (!raw && isGeneric(agentId)) {
      const row = defaultRow(agentId);
      return row ? `Default (${withProvider(agentId, row)})` : 'Default model';
    }
    if (!raw) return 'Default model';
    const direct = rowFor(agentId, raw);
    const matched = direct || (catalog.get(keyOf(agentId))?.models || []).find(item =>
      [item.id, item.model, item.value, item.displayName, item.name].some(v => typeof v === 'string' && v.toLowerCase() === raw.toLowerCase()));
    const shown = matched ? nameOf(matched) : raw;
    return `Default (${shown})`;
  }
  function cliDefaultEffort(agentId, modelId) {
    const info = composer.cliDefaults?.(agentId);
    if (!info) return null;
    const efforts = info.modelEfforts;
    if (efforts && typeof efforts === 'object') {
      if (modelId && efforts[modelId]) return efforts[modelId];
      if (!modelId && info.defaultModel && efforts[info.defaultModel]) return efforts[info.defaultModel];
    }
    return info.defaultEffort || null;
  }
  function rowsOf(agent) {
    // Filter out models hidden in Settings while always keeping "Default model" and the currently selected model.
    const unticked = settingsForHost(view.connection())?.hiddenModels?.[agent.id] || [];
    const hidden = row => unticked.some(id => [row.id, row.model, row.value].includes(id));
    let listed = catalog.get(keyOf(agent.id))?.models || [];
    // An ACP agent's live session's own models, while its settings list names none.
    const live = isGeneric(agent.id) && !listed.length ? liveOf(agent.id, 'model') : null;
    if (live) listed = live.options.map(option => ({ id: option.value, displayName: option.name, description: option.description }));
    const reported = listed.filter(row => row.value !== 'default' && (!hidden(row) || selected(agent, row)));
    return [{ id: '', displayName: defaultModelLabel(agent.id) }, ...reported];
  }
  const modelOf = agent => (agent === composer.selection().agent ? composer.selection().model : view.chat()?.agents?.[agent]?.model);
  // ---- Providers, plans and families (an ACP agent's list: OpenCode's, Kilo's, Pi's) ------------------------------------
  // A model's provider (`rowProvider`); null for Claude's and Codex's lists, which read as they always have.
  const providerOf = (agent, row) => (isGeneric(agent) && row && idOf(row) ? rowProvider(row) : null);
  // A model's name under its provider: its own, without the provider an older list put before it.
  function bareName(row, provider) {
    const name = nameOf(row);
    if (!provider) return name;
    for (const prefix of [`${provider.name}/`, `${provider.id}/`, `${provider.name} · `, `${provider.name} / `]) if (name.startsWith(prefix)) return name.slice(prefix.length);
    const tail = ` (${provider.id})`;
    return name.endsWith(tail) ? name.slice(0, -tail.length) : name;
  }
  // The maker of a gateway's model (OpenRouter's, Kilo's), by the one rule every surface names makers by (`modelMaker`);
  // null for a model of the gateway's own.
  function familyOf(row, provider) { return modelMaker({ id: idOf(row), family: row.family, name: bareName(row, provider) }, provider.id); }
  // A model's name under its maker's heading, without the maker the gateway put before it (in any case: "amazon: " under "Amazon").
  const inFamily = (row, provider, family) => {
    const name = bareName(row, provider);
    return family && name.toLowerCase().startsWith(`${family.toLowerCase()}: `) ? name.slice(family.length + 2) : name;
  };
  // A model in words where more than one is named: "OpenRouter · Claude Sonnet 4.5", one provider name for all agents.
  const withProvider = (agent, row) => { const provider = providerOf(agent, row); return provider ? `${provider.name} · ${bareName(row, provider)}` : row.providerName ? `${row.providerName} · ${nameOf(row)}` : nameOf(row); };
  // The makers opened of a gateway's, each folded until opened or searched (T3 Code's sub-provider headings), where it
  // holds more than `GATEWAY_ROWS` models from more than one maker.
  const openFamilies = new Set();
  // The agent's recent picks (`remember`), newest first, as rows of its list: at most five.
  function recentRows(agent, all) {
    const picks = poly.store.get('recent-models', []).filter(item => item?.agent === agent.id && item.model);
    const rows = [];
    for (const pick of picks) {
      const row = all.find(item => idOf(item) && [item.id, item.model, item.value].includes(pick.model));
      if (row && !rows.includes(row)) rows.push(row);
      if (rows.length === 5) break;
    }
    return rows;
  }

  // ---- Plan usage limit detection ------------------------------------------------------------------------------------
  const exhausted = rows => rows.some(row => row.used >= 100 || row.status === 'rejected');
  const windows = (agent, model) => view.windowsFor(agent, model, view.connection());
  // A model is at its limit when a window that counts for it is used up, or the chat's last turn on it hit its limit. The
  // last turn's limit marks the model chosen now and Default, never one the engine says that limit leaves free
  // (`ChatState.limit.models`, `src/engine.ts` `limitOf`): Antigravity's Claude & GPT models when its Gemini pool ran out,
  // or the other way round, whose own windows then decide. Default is the model the agent's list marks its default, if any.
  function reached(agent, model) {
    const chat = view.chat();
    const last = chat?.last;
    const named = model || (catalog.get(keyOf(agent))?.models || []).find(row => row.isDefault === true)?.id;
    const free = Boolean(named) && chat?.limit?.agent === agent && (chat.limit.models || []).includes(named);
    if (last?.agent === agent && last.error?.category === 'limit' && (!model || model === modelOf(agent)) && !free) return true;
    return exhausted(windows(agent, model));
  }
  // How this picker asks for an agent's list: an ACP agent's from its machine (`?connection=`), whatever the project;
  // Claude's and Codex's for the project's folder or the control's machine. Null where there is nothing to ask yet.
  function askFor(agent) {
    const project = inProject ? scope || poly.state.project?.id : fixedProjectId;
    if (inProject && !project) return null;
    const own = isGeneric(agent);
    const connection = own || !inProject ? view.connection?.() || null : null;
    const params = new URLSearchParams();
    if (!own && project) params.set('projectId', project);
    if (connection) params.set('connection', connection);
    const query = params.toString();
    return { agent, own, connection, machine: view.connection?.() || null, address: `/api/providers/${enc(agent)}/models${query ? `?${query}` : ''}` };
  }
  // Reads an agent's list into the page's (`readList`); every picker redraws as it answers.
  function fetchModels(agent, options = {}) {
    const ask = askFor(agent);
    return ask ? readList(keyOf(agent), ask, options) : Promise.resolve();
  }
  // Fetch each agent's model list once per scope (cached by the engine; retried on menu open after failure).
  // Skip disconnected remote hosts (retrying on `connection`) and wait until remote host agents are listed (`agents`).
  function preload(retry = false) {
    if (inProject && !poly.state.project) return;
    if (view.away?.() || (view.connection?.() && !view.agents().length)) return;
    for (const agent of agents()) {
      if (catalog.has(keyOf(agent.id)) || fetching.has(agent.id) || (failures.has(agent.id) && !retry)) continue;
      fetchModels(agent.id);
    }
    // The foot's row for Claude Code says "Add" or "Change" by what its settings name (`providerWords`).
    if (inProject && agents().some(agent => agent.id === 'claude')) readClaudeKind();
  }
  // A list shown in the menu, read again where it is older than `STALE_MS`, showing what it held meanwhile.
  // Claude and Codex omit `refresh=1` here because `modelListKey` on the engine already invalidates on config changes;
  // Antigravity and generic ACP agents keep `refresh=1` so external sign-ins/changes are picked up.
  function freshen(agent) {
    if (stale(keyOf(agent)) && !fetching.has(agent) && catalog.has(keyOf(agent))) fetchModels(agent, { refresh: isGeneric(agent) || agent === 'antigravity' });
  }

  // ---- Effort levels (Default plus the model's supported levels) -----------------------------------------------------
  // Falls back to the CLI's default model when no explicit model is chosen (except single-agent `only` controls in
  // Settings). Retains any saved effort level not in the current list so the user can clear it. `current` is the level
  // picked, `word` a level's name and `noun` what the control calls it: Poly's for Claude, Codex and Antigravity; an ACP
  // agent's own, its pick in `options` under its selector's id (`acpEffort`), offered where the control can carry it.
  function levels() {
    const selection = composer.selection();
    if (isGeneric(selection.agent)) {
      // The model the chat runs: its pick, else an older chat's pick of it in `options` (`olderPick`).
      const own = acpEffort(selection.agent, selection.model || olderPick(selection));
      const current = own.id ? selection.options?.[own.id] || null : null;
      // Settings' "Efforts in the effort menu" hides an agent's own by `<agent>:<value>`; the one picked stays.
      const hiddenOwn = poly.store.get('hidden-efforts', []);
      const list = own.values.filter(value => value === current || !hiddenOwn.includes(`${selection.agent}:${value}`)).map(value => ({ value, label: own.label(value) }));
      if (current && !own.values.includes(current)) list.push({ value: current, label: own.label(current) });
      // Off where the control cannot carry an ACP agent's own effort (`createModelControl` without `acpOptions`), and, as
      // for Claude's and Codex's, in Settings' one-agent control while its "Default model" is chosen.
      const offered = Boolean(own.id) && list.length > 0 && composer.acpOptions !== false && !(only && !selection.model && !current);
      return { list, standard: own.standard, offered, current, word: own.label, noun: own.name.toLowerCase(), key: own.id };
    }
    const row = selection.model ? chosenRow() : only ? null : defaultRow(selection.agent);
    const supported = modelEfforts(row);
    const hidden = poly.store.get('hidden-efforts', []);
    const shown = supported.filter(value => !hidden.includes(value) || value === selection.effort).map(value => ({ value, label: effortWord(value) }));
    if ((supported.length || !selection.model) && selection.effort && !supported.includes(selection.effort)) shown.push({ value: selection.effort, label: effortWord(selection.effort) });
    // The level the CLI runs at when none is chosen: CLI-configured effort (`cliDefaultEffort`) first, else model default.
    const cliEff = cliDefaultEffort(selection.agent, selection.model);
    const standard = cliEff || (typeof row?.defaultReasoningEffort === 'string' && row.defaultReasoningEffort ? row.defaultReasoningEffort : null);
    return { list: shown, standard, offered: hasModelList(selection.agent) && (supported.length > 0 || Boolean(selection.effort)), current: selection.effort || null, word: effortWord, noun: 'effort', key: null };
  }
  function supportedEfforts(agent, model) {
    if (isGeneric(agent)) {
      const own = acpEffort(agent, model);
      return own.id && (own.values.length || settingsOf(agent)) ? own.values : null;
    }
    if (!hasModelList(agent)) return null;
    const row = model ? rowFor(agent, model) : only ? null : defaultRow(agent);
    if (!row) return null;
    return modelEfforts(row);
  }
  // Speed/service tiers supported by the chosen model: Codex `serviceTiers` or Claude `supportsFastMode`. Retains any
  // saved speed not in the current list so it can be cleared; only a saved speed shows when no model is explicitly chosen.
  const speedWord = value => String(value).charAt(0).toUpperCase() + String(value).slice(1);
  function speeds() {
    const selection = composer.selection();
    if (typeof composer.setSpeed !== 'function' || isAcp(selection.agent)) return { list: [], offered: false };
    const row = chosenRow();
    const tiers = Array.isArray(row?.serviceTiers) ? row.serviceTiers.filter(tier => tier?.id).map(tier => ({ value: tier.id, label: tier.name || tier.id, detail: tier.description || '' }))
      : row?.supportsFastMode ? [{ value: 'fast', label: 'Fast', detail: '' }] : [];
    if (selection.speed && !tiers.some(tier => tier.value === selection.speed)) tiers.push({ value: selection.speed, label: speedWord(selection.speed), detail: '' });
    return { list: tiers, offered: tiers.length > 0 };
  }
  // Resolve the model's Fast speed tier for `/fast` (`fast` or `priority` for Codex, `fast` for Claude, or null if unsupported).
  function fastSpeed() {
    const { list, offered } = speeds();
    if (!offered) return null;
    return list.find(item => ['fast', 'priority'].includes(String(item.value).toLowerCase())) || list.find(item => String(item.label).toLowerCase() === 'fast') || null;
  }
  // A level's name for an agent's model: an ACP agent's own, else Poly's (`effortWord`).
  const effortName = (agent, model, value) => (isGeneric(agent) ? acpEffort(agent, model).label(value) : effortWord(value));
  // Lazy-load the effort menu, recent models picker (⌃⌘M), and `@` model mentions from `final-compose/picker.js` on first use.
  let partsLoad = null, parts = null;
  function load() {
    return (partsLoad ||= import('./final-compose/picker.js')
      .then(module => (parts = module.pickerParts({ view, composer, heading, effort, levels, speeds, poly, agents, show, trigger, ordered, rowsOf, rowFor, nameOf, idOf, choose, wordsOf, effortName })))
      .catch(error => { partsLoad = null; throw error; }));
  }
  function openEffort(...args) { load().then(part => part.openEffort(...args), error => view.fail(error)); }
  // Locked or away, ⌃⌘M is not taken, as before the move.
  function recent() {
    if (composer.locked() || composer.off()) return false;
    load().then(part => part.recent(), error => view.fail(error));
  }

  function remember() {
    if (!inProject) return;
    const { agent, model, speed } = composer.selection();
    const pick = { agent, model: model || null, effort: levels().current, speed: speed || null };
    const old = poly.store.get('recent-models', []);
    poly.store.set('recent-models', [pick, ...old.filter(item => JSON.stringify(item) !== JSON.stringify(pick))].slice(0, 12));
  }
  function stepEffort(direction) {
    if (composer.locked() || composer.off()) return false;
    const { list, offered } = levels();
    if (!offered || !list.length) return false;
    const values = [null, ...list.map(item => item.value)];
    const at = Math.max(0, values.indexOf(levels().current));
    const next = direction === 0 ? (at + 1) % values.length : Math.max(0, Math.min(values.length - 1, at + direction));
    composer.setEffort(values[next]);
  }
  // ⇧Tab where the agent's own app cycles its effort with it (Pi's `app.thinking.cycle`): from the level it runs, the pick
  // else its default, to the next, as its own does. The next level's words, or null where there is no effort to cycle.
  function cycleEffort() {
    if (composer.locked() || composer.off()) return null;
    const { list, offered, current, standard, word } = levels();
    if (!offered || !list.length) return null;
    const values = list.map(item => item.value);
    const next = values[(values.indexOf(current || standard || '') + 1) % values.length];
    composer.setEffort(next);
    return word(next);
  }
  // An ACP agent's mode selector for a message box: its live session's (`live`, the box's chat's while its process runs),
  // else its settings list's; with what it starts with (the list's, else the session's own, so that a session the list is
  // not read for yet never reads as a change of its own), what it runs now, and a value's name, "(unavailable)" after one
  // it no longer offers. Null for none.
  function acpMode(agent, live = []) {
    if (!isGeneric(agent)) return null;
    const listedAll = settingsOf(agent)?.selectors || [];
    const selector = (live.length ? live : listedAll).find(item => item.category === 'mode');
    if (!selector?.options.length) return null;
    const listed = listedAll.find(item => item.id === selector.id);
    const running = live.includes(selector);
    const word = value => {
      const option = selector.options.find(item => item.value === value);
      return option ? optionName(option.name || value, selector.name) : `${optionName(value, selector.name)} (unavailable)`;
    };
    const standard = listed?.current || selector.current || null;
    const now = running ? selector.current : null;
    // The closed control's words: the pick, else "Default (<its own>)"; and, while its session runs another (its own
    // change, as Claude's "· {mode} chosen"), that one.
    const words = picked => {
      const chosen = picked ? word(picked) : standard ? `Default (${word(standard)})` : 'Default';
      return { chosen, now: now && now !== (picked || standard) ? word(now) : '' };
    };
    // Its menu: "Default (<its own>)", each mode it offers, and a pick it no longer offers, as "<mode> (unavailable)".
    const choices = picked => [{ value: null, label: words(null).chosen, detail: `${view.agentName(agent)}'s own` },
      ...selector.options.map(option => ({ value: option.value, label: word(option.value), detail: option.description || '' })),
      ...(picked && !selector.options.some(option => option.value === picked) ? [{ value: picked, label: word(picked), detail: '' }] : [])];
    return { selector, standard, now, word, words, choices };
  }


  // ---- The menu ---------------------------------------------------------------------------------------------------------
  const anchorOf = () => purpose?.anchor || trigger;
  function close() {
    if (isOpen()) popup.hidePopover();
  }
  // Stabilize popover height across agent rail tabs (matching T3 Code's `ModelPickerContent.tsx`): size to at least the
  // tallest agent tab (including footer row space) so switching agents never shifts the rail under the pointer, and lock
  // the height during active search. Dimensions mirror `chat.css` (28 px rows, 360 px max list height, chrome padding).
  const ROW = 28;
  const LIST_MOST = 360;
  const CHROME = 2 + 8 + 28 + 4 + 33;
  let searchHeight = 0;
  function heldHeight() {
    if (only || agents().length < 2) return 0;
    const tallest = Math.max(...agents().map(agent => 1 + rowsOf(agent).length + (rowsOf(agent).some(row => row.providerName) ? 1 : 0)));
    const shown = node => (node.hidden || !node.textContent ? 0 : node.offsetHeight + 8);
    // Reserve space for the optional provider footer row whenever any agent in the menu displays one.
    const next = agents().some(agent => providerWords(agent.id)) ? ROW : 0;
    const switchRow = compareBar.hidden ? 0 : compareBar.offsetHeight + 4;
    return Math.min(LIST_MOST, tallest * ROW) + CHROME + next + switchRow + shown(title) + (status.textContent ? status.offsetHeight : 0);
  }
  // Keep the popover within viewport bounds: open above the trigger when space permits, else below, scrolling internally.
  function position() {
    if (!isOpen()) return;
    const anchor = anchorOf().getBoundingClientRect();
    // Keep a consistent width whether the provider rail is shown or hidden during search.
    const width = Math.min(!only && agents().length > 1 ? 364 : 320, window.innerWidth - 24);
    popup.style.width = `${width}px`;
    popup.style.left = `${Math.max(12, Math.min(anchor.left, window.innerWidth - width - 12))}px`;
    const above = anchor.top - 8 - 12;
    const below = window.innerHeight - anchor.bottom - 8 - 12;
    Object.assign(popup.style, { maxHeight: 'none', minHeight: '', height: '' });
    const held = searchHeight ? 0 : heldHeight();
    const up = (searchHeight || Math.max(popup.scrollHeight, held)) <= above || above >= below;
    const room = Math.max(0, up ? above : below);
    popup.style.maxHeight = `${room}px`;
    if (searchHeight) popup.style.height = `${Math.min(searchHeight, room)}px`;
    else if (held) popup.style.minHeight = `${Math.min(held, room)}px`;
    popup.style.top = up ? 'auto' : `${anchor.bottom + 8}px`;
    popup.style.bottom = up ? `${window.innerHeight - anchor.top + 8}px` : 'auto';
  }
  const matches = (agent, row) => {
    if (!query) return true;
    const provider = providerOf(agent.id, row);
    return [nameOf(row), idOf(row), row.description, agent.name, row.providerName, provider?.name, provider && familyOf(row, provider)].some(text => String(text || '').toLowerCase().includes(query));
  };
  // `label`: its words in a group (the model's name under its provider), else the model in full words (`withProvider`);
  // `where`: its provider at the row's right, while searching. A free model of an agent's own list says "Free".
  function optionRow(agent, row, label = null, where = null) {
    const option = button('picker-row', '', () => choose(agent, row));
    option.setAttribute('role', 'option');
    option.setAttribute('aria-selected', String(selected(agent, row)));
    option.dataset.nav = 'true';
    // What `choose` acts on, in the row's markup (`keepSame`).
    option.dataset.agent = agent.id;
    option.dataset.model = idOf(row);
    option.title = row.description && row.description !== idOf(row) ? row.description : idOf(row) || '';
    // Another agent cannot take over a running turn: the user must stop the turn first. A comparison forks the chat's
    // last completed reply, so any agent's row ticks meanwhile; past three, an unticked row is off (VS Code's at a max).
    const otherWhileRunning = view.chat()?.status === 'running' && agent.id !== composer.selection().agent;
    const full = ticking() && !selected(agent, row) && ticks().length >= COMPARE_MOST;
    option.disabled = saving || (ticking() ? full : otherWhileRunning);
    // Every agent's: an ACP agent reports no plan usage, but its last turn's limit marks its model as any agent's does.
    const limited = reached(agent.id, idOf(row) || null);
    const free = !limited && isGeneric(agent.id) && row.free === true;
    // A maker's model named as the model control and the status bar name it, "Z.ai · glm-5.4" (`wordsOf`).
    option.append(svg('check'), make('span', 'picker-row-name', label ?? (idOf(row) ? withProvider(agent.id, row) : nameOf(row))),
      ...(where ? [make('span', 'picker-row-where', where)] : []),
      make('span', `picker-row-tag${free ? ' picker-row-free' : ''}`, limited ? 'Usage limit reached' : free ? 'Free' : ''));
    if (full) option.title = `Up to ${COMPARE_MOST} agents`;
    return option;
  }
  const navigable = () => [...list.querySelectorAll('.picker-row')].filter(row => row.dataset.nav === 'true' && !row.disabled);
  function highlight(index, scroll = true) {
    const rows = navigable();
    highlighted = rows.length ? (index + rows.length) % rows.length : -1;
    rows.forEach((row, at) => row.classList.toggle('active', at === highlighted));
    if (scroll) rows[highlighted]?.scrollIntoView?.({ block: 'nearest' });
  }
  // What of the chat a drawn menu shows: whether a turn runs (another agent's rows are off meanwhile) and how the last
  // ended (a model at its limit).
  const turnOf = () => { const chat = view.chat(); return chat ? `${chat.status}:${chat.turn?.id || ''}:${chat.last?.turn || ''}:${chat.last?.status || ''}` : ''; };
  // A heading inside an agent's list: "Recent", a provider's name with its plan marked ("Plan" on every plan, its name
  // saying so or not, as figure 1: "Z.AI Coding Plan  Plan", one tag to scan for), or "Pay per token" (`paid`).
  function groupHead(name, plan = null, paid = false) {
    const head = make('div', 'picker-group');
    head.setAttribute('role', 'presentation');
    head.append(make('span', 'picker-group-name', name));
    const tag = typeof plan === 'string' && plan !== name ? plan : plan ? 'Plan' : paid ? 'Pay per token' : '';
    if (tag) head.append(make('span', 'picker-group-tag', tag));
    return head;
  }
  // A maker's models inside a gateway, folded: its name and how many, opened in place by a click or ⏎.
  function familyRow(key, name, count, open) {
    const row = button('picker-row picker-family', '', () => {
      if (openFamilies.has(key)) openFamilies.delete(key); else openFamilies.add(key);
      const at = navigable().indexOf(row);
      draw();
      highlight(at, false);
    });
    row.dataset.nav = 'true';
    row.dataset.key = key;
    row.setAttribute('aria-expanded', String(open));
    row.append(svg('chevron-down'), make('span', 'picker-row-name', name), make('span', 'picker-row-tag', String(count)));
    return row;
  }
  // A gateway's models by maker (`byMaker`); a model of the gateway's own under null.
  function familiesOf(members, provider) { return byMaker(members, row => familyOf(row, provider)); }
  // The providers of `shown` (models of an agent's), in the one order (`providerRank`, `byProviderRank`), each one's kind
  // read from all the agent's models, so that neither a search nor Recent moves a provider; `rows`, its models of `shown`
  // in the agent's order.
  function rankedGroups(agent, shown) {
    const showing = new Set(shown);
    const groups = new Map();
    for (const row of [...rowsOf(agent).filter(item => idOf(item) && !showing.has(item)), ...shown]) {
      const provider = providerOf(agent.id, row) || { id: '', name: agent.name, plan: null };
      if (!groups.has(provider.id)) groups.set(provider.id, { provider, all: [], rows: [] });
      groups.get(provider.id).all.push(row);
    }
    for (const row of shown) groups.get((providerOf(agent.id, row) || { id: '' }).id).rows.push(row);
    return [...groups.values()].filter(group => group.rows.length).map(group => {
      const gateway = [...familiesOf(group.all, group.provider).keys()].filter(Boolean).length > 1;
      const rank = providerRank({ plan: Boolean(group.provider.plan), free: group.all.some(row => row.free === true), gateway });
      return { ...group, families: familiesOf(group.rows, group.provider), gateway, rank, name: group.provider.name };
    }).sort(byProviderRank);
  }
  // A fold of figure 1's ("54 more free models", "11 more makers…"), opened in place by a click or ⏎ until the menu opens
  // again (`unfolded`).
  const unfolded = new Set();
  function moreRow(key, words) {
    const row = button('picker-row picker-more', '', () => {
      unfolded.add(key);
      const at = navigable().indexOf(row);
      draw();
      highlight(at, false);
    });
    row.dataset.nav = 'true';
    row.dataset.key = key;
    row.setAttribute('aria-expanded', 'false');
    row.append(svg('check'), make('span', 'picker-row-name', words));
    return row;
  }
  // A gateway's makers above its fold: those of figure 1's first (`LEADING_MAKERS`), then those with the most models, to
  // `MAKER_ROWS`; one opened or holding the model chosen always.
  function makersShown(agent, provider, named) {
    const key = `${agent.id}:${provider.id}:makers`;
    if (unfolded.has(key)) return { shown: named, hidden: 0, key };
    const top = [...named].sort(([a, x], [b, y]) => Number(!LEADING_MAKERS.has(bareWord(a))) - Number(!LEADING_MAKERS.has(bareWord(b)))
      || y.length - x.length || a.localeCompare(b)).slice(0, MAKER_ROWS).map(([name]) => name);
    const shown = named.filter(([name, items]) => top.includes(name) || openFamilies.has(`${agent.id}:${provider.id}:${name}`) || items.some(row => selected(agent, row)));
    return named.length - shown.length >= 2 ? { shown, hidden: named.length - shown.length, key } : { shown: named, hidden: 0, key };
  }
  // A gateway's makers by name, its own models first.
  const byName = families => [...families].sort(([a], [b]) => (a === null ? -1 : b === null ? 1 : a.localeCompare(b)));
  // A gateway's models folded by maker (figure 1): its own models, then its makers above the fold (`makersShown`), each
  // folded until opened (the one holding the model chosen stands open), then "N more makers…".
  function gatewayRows(agent, provider, families) {
    const rows = (families.get(null) || []).map(row => optionRow(agent, row, bareName(row, provider)));
    const { shown, hidden, key: makersKey } = makersShown(agent, provider, byName(families).filter(([name]) => name));
    for (const [family, items] of shown) {
      const key = `${agent.id}:${provider.id}:${family}`;
      const open = openFamilies.has(key) || items.some(row => selected(agent, row));
      rows.push(familyRow(key, family, items.length, open));
      if (open) rows.push(...items.map(row => { const option = optionRow(agent, row, inFamily(row, provider, family)); option.classList.add('picker-in-family'); return option; }));
    }
    if (hidden) rows.push(moreRow(makersKey, `${hidden} more makers…`));
    return rows;
  }
  // An agent's rows: as they always were for Claude and Codex (a hairline before Codex's makers' models), but for a
  // gateway's among Codex's (more than `GATEWAY_ROWS` models of more than one maker: OpenRouter's), under its name and
  // folded by maker as an ACP agent's gateway is, unless searching; a gateway whose list could not be read says so after
  // them, its words in the tooltip (`unread`). For an agent whose models have providers (OpenCode, Kilo, Pi), as
  // OpenCode's own model dialog lists them (`dialog-model.tsx`): its default; Recent, each "Model · Provider" and not
  // again below; then each provider under its name in the one order (`rankedGroups`: plans "Plan", free, each free model
  // "Free", pay per token, gateways by maker, folded), the agent's own order within each, figure 1's folds after a free
  // provider's first models and a gateway's first makers. Searching lists every match flat in the same order, its
  // provider at its right, makers unfolded, then how many matched.
  function agentRows(agent, all) {
    const rows = [];
    const providered = all.some(row => providerOf(agent.id, row));
    if (!providered) {
      for (let at = 0; at < all.length; at += 1) {
        const row = all[at];
        if (row.providerName && at > 0 && !all[at - 1].providerName) {
          const rule = make('div', 'menu-separator');
          rule.setAttribute('role', 'separator');
          rows.push(rule);
        }
        const provider = !query && row.providerName ? rowProvider(row) : null;
        if (!provider) { rows.push(optionRow(agent, row)); continue; }
        // A maker's models together, as they come.
        let end = at;
        while (end < all.length && rowProvider(all[end])?.id === provider.id) end += 1;
        const families = familiesOf(all.slice(at, end), provider);
        if (end - at > GATEWAY_ROWS && [...families.keys()].filter(Boolean).length > 1) rows.push(groupHead(provider.name), ...gatewayRows(agent, provider, families));
        else rows.push(...all.slice(at, end).map(item => optionRow(agent, item)));
        at = end - 1;
      }
      for (const gap of query ? [] : catalog.get(keyOf(agent.id))?.unread || []) {
        const line = make('p', 'picker-empty', `Couldn’t load ${gap.providerName || gap.provider}’s models`);
        line.title = gap.error || '';
        rows.push(line);
      }
      return rows;
    }
    const models = all.filter(row => idOf(row));
    for (const row of all.filter(item => !idOf(item))) rows.push(optionRow(agent, row));
    if (query) {
      for (const { provider, rows: members, families, gateway } of rankedGroups(agent, models)) {
        const ordered = gateway ? byName(families).flatMap(([, items]) => items) : members;
        for (const row of ordered) {
          const family = providerOf(agent.id, row) ? familyOf(row, provider) : null;
          rows.push(providerOf(agent.id, row) ? optionRow(agent, row, family ? inFamily(row, provider, family) : bareName(row, provider), family ? `${provider.name} · ${family}` : provider.name) : optionRow(agent, row));
        }
      }
      // Figure 2's count, after the matches: "31 matches across OpenCode’s providers".
      if (models.length) rows.push(make('p', 'picker-empty picker-count', `${models.length} ${models.length === 1 ? 'match' : 'matches'} across ${agent.name}’s providers`));
      return rows;
    }
    const recent = models.length > 8 ? recentRows(agent, models) : [];
    if (recent.length) {
      rows.push(groupHead('Recent'), ...recent.map(row => {
        const provider = providerOf(agent.id, row);
        return optionRow(agent, row, provider ? `${inFamily(row, provider, familyOf(row, provider))} · ${provider.name}` : nameOf(row));
      }));
    }
    for (const { provider, rows: members, families, gateway, rank } of rankedGroups(agent, models.filter(row => !recent.includes(row)))) {
      rows.push(groupHead(provider.name, provider.plan, Boolean(provider.id) && rank >= 2));
      if (members.length <= GATEWAY_ROWS || !gateway) {
        // A free provider's first models (the one chosen too), then the rest folded.
        const key = `${agent.id}:${provider.id}:models`;
        const first = rank === 1 && !unfolded.has(key) ? members.filter((row, at) => at < FREE_ROWS || selected(agent, row)) : members;
        const hidden = members.length - first.length >= 2 ? members.filter(row => !first.includes(row)) : [];
        rows.push(...(hidden.length ? first : members).map(row => optionRow(agent, row, bareName(row, provider))));
        if (hidden.length) rows.push(moreRow(key, `${hidden.length} more ${hidden.every(row => row.free === true) ? 'free ' : ''}models`));
        continue;
      }
      rows.push(...gatewayRows(agent, provider, families));
    }
    return rows;
  }
  function draw() {
    drawnFor = turnOf();
    const kids = [];
    status.textContent = failure;
    let shown = 0;
    drawRail();
    customToggle.hidden = isAcp(listedAgent());
    if (customToggle.hidden) custom.hidden = true;
    labelCustom();
    const action = providerWords(listedAgent());
    const machine = view.connection();
    const target = machine ? poly.state.connections.find(item => item.id === machine)?.name || machine : 'This Mac';
    const setUp = action && poly.state.connections.length ? `${action.replace(/…$/, '')} on ${target}…` : action;
    providerRow.hidden = !setUp;
    if (setUp && providerRow.textContent !== setUp) providerRow.textContent = setUp;
    // An agent's own enabled models and providers (OpenCode, Kilo, Pi): Claude's, Codex's and Antigravity's menus as they were.
    // Only where the sheet opens (`pages.js` `manageModels`): the agent's list names a model, or it is OpenCode's own switch.
    // Omitted on paired remote devices where Mac-only agent settings are unavailable.
    manageRow.hidden = isRemoteClient() || !inProject || !poly.state.project || !isGeneric(listedAgent()) || (!OWN_SWITCH.has(listedAgent()) && !listsModels(listedAgent()));
    compareRow.hidden = !compare || !poly.state.project || Boolean(view.chat()?.archived) || Boolean(composer.off?.());
    const compareKeyLabel = poly.commands.keyLabel('chat.compare');
    compareRow.title = compareKeyLabel ? `Run 2–3 agents side by side (${compareKeyLabel})` : 'Run 2–3 agents side by side';
    // The switch: "N of 3" while on; off, with why where there is nothing to compare.
    compareBar.hidden = Boolean(purpose) || !compareOffered();
    if (!compareBar.hidden) {
      const on = comparing();
      const blocked = on ? '' : compareBlocked();
      compareSwitch.checked = on;
      compareSwitch.disabled = Boolean(blocked) || composer.locked();
      compareTag.textContent = on ? `${ticks().length} of ${COMPARE_MOST}` : blocked;
      compareBar.title = blocked || 'Run 2–3 agents side by side';
      compareSwitch.setAttribute('aria-label', 'Compare agents');
    }
    list.setAttribute('aria-multiselectable', String(ticking()));
    // The one refresh turning while any list is read again.
    const busy = listsBusy();
    refreshButton.setAttribute('aria-busy', String(busy));
    for (const agent of rail.hidden ? ordered() : ordered().filter(item => item.id === railAgent)) {
      const section = make('div', 'picker-section');
      const note = make('span', 'picker-section-note');
      // Agent mark before its section name.
      section.append(view.mark(agent.id), make('span', 'picker-section-name', agent.name), note);
      let rows = [];
      const listed = catalog.get(keyOf(agent.id));
      if (fetching.has(agent.id) && (!listed || (listed.pending && !listed.models.length))) note.textContent = 'Loading…';
      else {
        // What failed in its own words in the tooltip.
        if (failures.has(agent.id)) { note.textContent = 'Couldn’t load models'; note.title = failures.get(agent.id); }
        else if (listed?.pending) note.textContent = 'Still loading…';
        if (listed?.signedIn === false) {
          // Not signed in (Antigravity's `agy models`): its own words, and its own sign-in (`poly.settings.signIn`).
          if (query) continue;
          note.textContent = '';
          rows = [make('p', 'picker-empty', failures.get(agent.id) || ''), ...(isRemoteClient() ? [] : [signInRow(agent)])];
          kids.push(section, ...rows);
          continue;
        }
        const all = rowsOf(agent).filter(row => matches(agent, row));
        rows = agentRows(agent, all);
        if (!query && all.length === 1 && !failures.has(agent.id)) {
          // A background probe still running in the engine past `wait=1`: show "Still loading…" with Refresh instead of
          // falsely claiming "No models reported".
          if (listed?.pending) {
            const retry = button('picker-row', 'Refresh', () => { fetchModels(agent.id, { refresh: true, force: true }).catch(() => {}); draw(); });
            retry.dataset.nav = 'true';
            retry.dataset.agent = agent.id;
            rows.push(retry);
          } else if (!isRemoteClient() && signsIn(agent) && !reportsModels(agent.id)) {
            // An agent without Poly's key window that has reported no model yet (each of these refuses a session signed out,
            // so reports its models only once signed in): its own sign-in under its Default, as Antigravity's signed out.
            rows.push(signInRow(agent));
          } else note.textContent = 'No models reported';
        }
      }
      if (query && !rows.length) continue;
      kids.push(section, ...rows);
      shown += rows.filter(row => row.classList?.contains('picker-row')).length;
    }
    if (!shown && query) kids.push(make('p', 'picker-empty', 'No models match'));
    // The page's rows as freshly drawn (their ids and highlight are set again below), then only what differs replaced.
    for (const row of list.children) { row.removeAttribute('id'); row.classList.remove('active'); }
    keepSame(list, kids);
    navigable().forEach((row, index) => { row.id = `picker-row-${index}`; });
    // A search typed or cleared: its results from their top, the row ⏎ takes in view; the list kept where it was otherwise.
    const searched = query !== drawnQuery;
    drawnQuery = query;
    if (searched) list.scrollTop = 0;
    highlight(Math.min(Math.max(highlighted, 0), navigable().length - 1), searched);
    position();
  }
  async function choose(agent, row) {
    if (saving) return;
    // While the open menu compares, a row (a Recent one, a search's, a typed model ID) is ticked or unticked in place.
    if (ticking()) { toggleTick(agent.id, idOf(row) || ''); return; }
    saving = true;
    failure = '';
    draw();
    try {
      await composer.selectModel(agent.id, idOf(row) || null);
      // A model picked alone (⌃⌘M, `@`, another menu) ends a comparison set up here, as VS Code's single pick does.
      if (compares.delete(compareKey())) changedCompare();
      const then = purpose?.onChoose;
      close();
      if (then) await then(agent.id); else composer.focus();
    } catch (error) {
      failure = error.message;
    } finally {
      saving = false;
      update();
      if (isOpen()) draw();
    }
  }
  // Highlight on pointer movement only (not when the popover opens beneath a stationary cursor).
  let pointerAt = null;
  list.addEventListener('pointermove', event => {
    const at = `${event.screenX},${event.screenY}`;
    if (pointerAt === null || at === pointerAt) { pointerAt = at; return; }
    pointerAt = at;
    const index = navigable().indexOf(event.target.closest?.('.picker-row'));
    if (index >= 0 && index !== highlighted) highlight(index, false);
  });
  function show(anchor = trigger, options = {}) {
    if (isOpen()) {
      const same = anchorOf() === anchor;
      close();
      if (same) return;
    }
    if (inProject && !poly.state.project) return;
    // No agent installed (`view.noAgent`) or chat selection still loading (`unsettled`): do not open a stale menu.
    if (view.noAgent?.() || composer.unsettled?.()) return;
    purpose = anchor === trigger ? null : { ...options, anchor };
    openKey = purpose ? null : compareKey();
    scope = inProject ? poly.state.project.id : null;
    query = '';
    highlighted = -1;
    failure = '';
    search.value = '';
    searchHeight = 0;
    custom.hidden = true;
    unfolded.clear();
    railAgent = purpose?.first || composer.selection().agent;
    if (!agents().some(agent => agent.id === railAgent)) railAgent = agents()[0]?.id || null;
    title.textContent = purpose?.title || heading || '';
    title.hidden = !title.textContent;
    if (claudeKinds.get(view.connection() || '') === null) claudeKinds.delete(view.connection() || '');
    opening = true;
    try {
      popup.showPopover();
      anchor.setAttribute('aria-expanded', 'true');
      pointerAt = null;
      preload(true);
      // The agent shown, read again where its list is older than `STALE_MS`, so that a provider or model turned on in it
      // since shows; another agent's as the rail turns to it (`freshen`).
      if (railAgent) freshen(railAgent);
    } finally { opening = false; }
    draw();
    const current = navigable().findIndex(row => row.getAttribute('aria-selected') === 'true');
    highlight(current >= 0 ? current : 0);
    search.focus();
  }
  trigger.addEventListener('click', () => show(trigger));
  search.addEventListener('input', () => {
    const typed = search.value.trim().toLowerCase();
    // T3's `searchHeight`: the box's height as the search begins, kept while it is typed.
    if (!query && typed) searchHeight = popup.offsetHeight;
    else if (!typed) searchHeight = 0;
    query = typed;
    highlighted = 0;
    draw();
  });
  search.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); highlight(highlighted + (event.key === 'ArrowDown' ? 1 : -1)); }
    else if (event.key === 'Enter') { event.preventDefault(); navigable()[highlighted]?.click(); }
    else if (event.key === 'ArrowLeft' && !search.value && !rail.hidden && !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      rail.querySelector('[aria-pressed="true"]')?.focus();
    }
  });
  customId.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); useCustom(); } });
  // Restore focus to the trigger control when the popover closes.
  popup.addEventListener('toggle', () => {
    if (isOpen()) return;
    const anchor = anchorOf();
    anchor.setAttribute('aria-expanded', 'false');
    if (popup.contains(document.activeElement) || document.activeElement === document.body) anchor.focus();
    purpose = null;
    // Closed (Esc, a click away, the chat changing) with fewer than two ticks: the switch goes off, the box on its own pick,
    // as VS Code keeps no comparison short of two; two or three stay, as T3 Code's picks apply as made.
    const key = openKey;
    openKey = null;
    const state = key ? compares.get(key) : null;
    if (state?.on && state.ticks.length < 2) {
      compares.delete(key);
      changedCompare();
    }
  });
  // Like core.js's menu, listen on the document: draw() can remove the focused row.
  function onEscape(event) {
    if (event.key !== 'Escape' || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented || event.isComposing || !isOpen()) return;
    event.preventDefault();
    close();
    composer.focus();
  }
  document.addEventListener('keydown', onEscape, true);
  window.addEventListener('resize', position);

  // Render the model trigger ("Claude · Haiku 5.5", collapsing model name on narrow widths) and effort control beside it.
  function update() {
    if (inProject) {
      const nextScope = poly.state.project?.id || null;
      if (!nextScope) {
        if (isOpen()) close();
        scope = null;
      } else if (scope !== nextScope) {
        // Explicit navigation already closes a previously open menu (`composer.route()`). If the menu is open while the
        // project scope updates (e.g. clicking right as a new chat opens in another project), refresh it in place
        // instead of closing the freshly opened popover.
        scope = nextScope;
        if (isOpen()) {
          if (!agents().some(item => item.id === railAgent)) railAgent = agents()[0]?.id || null;
          preload(true);
          draw();
        }
      }
    }
    if (composer.unsettled?.()) {
      if (isOpen()) close();
      trigger.disabled = true;
      effort.disabled = true;
      preload();
      return;
    }
    if (isOpen() && drawnFor !== turnOf()) draw();
    const selection = composer.selection();
    const agent = agents().find(item => item.id === selection.agent) || { id: selection.agent, name: view.agentName(selection.agent), kind: isAcp(selection.agent) ? 'acp' : 'native' };
    // An ACP agent's model: the one picked; else an older chat's pick of it in `options` (`olderPick`), or, while its
    // session runs, the one it runs; else its default's.
    const live = isGeneric(agent.id) && !selection.model ? liveOf(agent.id, 'model') : null;
    const older = olderPick(selection);
    let model = defaultModelLabel(agent.id);
    if (selection.model) model = wordsOf(agent.id, selection.model);
    else if (live) model = live.options.find(option => option.value === (older || live.current))?.name || (older ? wordsOf(agent.id, older) : live.current);
    else if (older) model = wordsOf(agent.id, older);
    // A picked model of an agent's whose models have providers (OpenCode, Kilo, Pi), in a message box: its mark and the
    // model alone, as figure 1 draws the control ("GLM-5.4"); the agent and provider in its tooltip, and in the full
    // words the status bar names it by (`data-words`, `status-bar.js`).
    const pickedRow = inProject && selection.model ? rowFor(agent.id, selection.model) : null;
    const pickedOn = providerOf(agent.id, pickedRow);
    const barePicked = pickedOn ? inFamily(pickedRow, pickedOn, familyOf(pickedRow, pickedOn)) : '';
    // Comparing: each ticked agent's logo and "Claude + Codex", in the words a short row cuts last (`picker-model`, which
    // the status bar reads as the model's).
    const picks = comparePicks();
    const pickedNames = picks ? pickWords(picks) : null;
    const nextTriggerSig = picks ? `c:${picks.map(pick => pick.agent).join()}:${pickedNames.join(' + ')}`
      : pickedOn ? `p:${agent.id}:${barePicked}:${model}` : `n:${agent.id}:${agent.name}:${model}`;
    if (nextTriggerSig !== triggerSig) {
      triggerSig = nextTriggerSig;
      if (picks) {
        const marks = [...new Set(picks.map(pick => pick.agent))].map(id => view.mark(id));
        trigger.replaceChildren(...marks, make('span', 'picker-model picker-compare', pickedNames.join(' + ')), svg('chevron-down'));
      } else if (pickedOn) {
        const alone = make('span', 'picker-model', barePicked);
        alone.dataset.words = model;
        trigger.replaceChildren(view.mark(agent.id), alone, svg('chevron-down'));
      } else {
        // The middle dot is its own, so that a narrow row that drops the agent's name (`composer.js`, `fit`) drops it too.
        trigger.replaceChildren(view.mark(agent.id), make('span', 'picker-agent', agent.name), ...(model ? [make('span', 'picker-dot', '·'), make('span', 'picker-model', model)] : []), svg('chevron-down'));
      }
    }
    // Off too while the new chat shows the panel for a person with no agent (`view.noAgent`, `composer.js`), and marked so,
    // by which the status bar names no agent meanwhile (`status-bar.js` `drawModel`).
    const none = Boolean(view.noAgent?.());
    const off = (inProject && !poly.state.project) || composer.locked() || composer.off() || none;
    trigger.disabled = off;
    trigger.toggleAttribute('data-no-agent', none);
    const words = [agent.name, model].filter(Boolean);
    // Show the active shortcut from Settings › Keyboard shortcuts (omitted for Settings' own controls).
    const key = inProject && poly.state.project ? poly.commands.keyLabel('model.pick') : '';
    // Comparing: every tick in full, "Claude · Sonnet 4.6 + Codex · Default (gpt-5.4)".
    const compared = picks ? picks.map(pick => `${view.agentName(pick.agent)} · ${pick.model ? wordsOf(pick.agent, pick.model) : defaultModelLabel(pick.agent)}`) : null;
    trigger.title = `${compared ? `Compare ${compared.join(' + ')}` : words.join(' · ')}${key ? ` ${key}` : ''}`;
    trigger.setAttribute('aria-label', compared ? `Select models. Comparing: ${compared.join(', ')}` : `Select model. Current: ${words.join(', ')}`);
    const { list: shown, offered, standard, current, word: wordOf, noun, key: ownKey } = levels();
    const Noun = noun.charAt(0).toUpperCase() + noun.slice(1);
    const fast = speeds();
    // The box's own effort, for its own pick: hidden while a comparison leaves its agent out (`comparesOwn`).
    effort.hidden = (!offered && !fast.offered) || (Boolean(picks) && !picks.some(pick => pick.agent === selection.agent));
    // What the control calls the effort ("effort", an ACP agent's own "thinking"), for the status bar's words.
    if (effort.dataset.noun !== noun) effort.dataset.noun = noun;
    if (!effort.hidden) {
      // Label the chosen effort ("High effort", an ACP agent's in its own words, "Medium thinking"), or "Default (Extra
      // High)" when using the CLI's configured default; falls back to "Effort" when no CLI default is known.
      const level = offered ? (current ? shown.find(item => item.value === current)?.label || wordOf(current) : standard ? `Default (${wordOf(standard)})` : 'Default') : '';
      const speed = selection.speed ? fast.list.find(item => item.value === selection.speed)?.label || speedWord(selection.speed) : offered ? '' : 'Standard';
      const defaultShown = !current && standard ? `Default (${wordOf(standard)})` : '';
      // An ACP agent's "off" or "none" after its name ("Thinking off"), not before it ("Off thinking").
      const nameFirst = Boolean(ownKey) && /^(off|none)$/i.test(current || '');
      const word = [offered ? (current ? (nameFirst ? `${Noun} ${level.toLowerCase()}` : `${level} ${noun}`) : defaultShown || Noun) : '', speed].filter(Boolean).join(' · ');
      if (effortWords.dataset.word !== word) {
        effortWords.dataset.word = word;
        const parts = offered
          ? (current
            ? (nameFirst ? [make('span', 'effort-suffix', `${Noun} `), make('span', 'effort-level', level.toLowerCase())]
              : [make('span', 'effort-level', level), make('span', 'effort-suffix', ` ${noun}`)])
            : [make('span', 'effort-level', defaultShown || Noun)])
          : [];
        if (speed) parts.push(make('span', 'effort-speed', `${offered ? ' · ' : ''}${speed}`));
        effortWords.replaceChildren(...parts);
      }
      const what = [offered ? Noun : '', fast.offered ? 'speed' : ''].filter(Boolean).join(' and ');
      const label = what.charAt(0).toUpperCase() + what.slice(1);
      // ⇧Tab named where it cycles the effort, as the agent's own app's does (Pi's, `AgentInfo.cycle`).
      const cycles = inProject && offered && agent.cycle === 'thought_level';
      effort.title = `${label}: ${[level, speed].filter(Boolean).join(' · ')}${cycles ? ' · ⇧Tab' : ''}`;
      effort.setAttribute('aria-label', `${label}. Current: ${[level, speed].filter(Boolean).join(', ')}`);
      effort.disabled = off;
    }
    preload();
  }
  // A provider saved in Settings › Agents (`final-settings/provider-catalogue.js`): that agent's models are read again, as
  // its CLI now lists them (the engine reads them again too, `providers.ts` `listModels`).
  const offProvider = poly.on('provider', event => {
    if (event?.agent === 'claude') claudeKinds.delete(event.connection || '');
    preload();
  });
  // Any list read anywhere: drawn again here, in place.
  const watch = () => { if (opening) return; if (isOpen()) draw(); update(); };
  watchers.add(watch);
  // The window back to the front: this picker's chosen agent's list, where stale.
  const front = () => {
    if (inProject && !poly.state.project) return null;
    const agent = composer.selection().agent;
    const ask = agent ? askFor(agent) : null;
    return ask ? [keyOf(agent), ask] : null;
  };
  fronts.add(front);
  function dispose() {
    close();
    offProvider();
    watchers.delete(watch);
    fronts.delete(front);
    document.removeEventListener('keydown', onEscape, true);
    window.removeEventListener('resize', position);
    popup.remove();
  }

  composer.node.append(popup);
  return {
    trigger, effort, update, close, dispose, remember, recent, stepEffort, cycleEffort, acpMode,
    // Compare in this menu: its ticks for Send (`comparePicks`), the chat they belong to (`compareKey`), and their end
    // once a comparison has started (`endCompare`, `compare.js` `createComparison`).
    comparePicks,
    compareKey,
    endCompare: (key = compareKey()) => { if (compares.delete(key)) changedCompare(); },
    open: () => show(trigger),
    openFor: (anchor, options) => show(anchor, options),
    // Display name for a model (with its provider before it, "OpenRouter · Claude Sonnet 4.5", unless `bare` is true, a
    // Codex maker's or an ACP agent's provider), falling back to the raw model ID when the catalog has not loaded.
    modelName: (agent, id, bare = false) => {
      const row = id ? rowFor(agent, id) : null;
      if (!id) return '';
      if (row && !bare) return withProvider(agent, row);
      return row ? bareName(row, providerOf(agent, row)) : nameOf({ id: makerOf(agent, id)?.model ?? id });
    },
    // The maker a model of an agent's runs on, by its name ("Z.ai"), where it is one: Claude Code's, whatever the model, the
    // one its settings point at (`ChatState.claudeMaker`); Codex's, its row's, else, before the list is read or once the
    // maker is gone, the catalogue's maker of the provider id after its last `@` (`codexModel`); else null.
    makerName: (agent, id) => {
      if (agent === 'claude') return view.chat()?.claudeMaker || null;
      const row = id ? rowFor(agent, id) : null;
      if (row) return row.providerName || null;
      return makerOf(agent, id)?.name ?? null;
    },
    // True when a third-party Codex model references a provider that has been removed from Codex config.
    gone: (agent, id) => gone(agent, id),
    // Whether Claude Code's auto mode is available for a model, by its own test of it (`supportsAutoMode` in its model list,
    // the default model's where none is chosen); null before the list is read.
    autoMode: (agent, id) => {
      const row = id ? rowFor(agent, id) : defaultRow(agent);
      return row ? row.supportsAutoMode === true : null;
    },
    supportedEfforts,
    // An ACP agent's settings list as read (`{ models, effort, selectors }`), its effort selector's id for a model, its
    // picks fitted to a model (`fitOptions`), and a value's name as the composer shows it.
    acpSettings: agent => settingsOf(agent),
    // The model an agent runs with none picked, by its bare name ("Opus 5.5", "GLM-5.4"), where its list or its CLI's
    // settings say; else ''. For the limit row's other agents (`composer.js` `drawLimit`).
    defaultName: agent => {
      if (isGeneric(agent)) { const row = defaultRow(agent); return row ? bareName(row, providerOf(agent, row)) : ''; }
      const said = /^Default \((.+)\)$/.exec(defaultModelLabel(agent));
      return said ? said[1] : '';
    },
    effortKey: (agent, model) => (isGeneric(agent) ? acpEffort(agent, model).id : null),
    fitOptions,
    optionName,
    names: () => catalog.size,
    // Helpers for `/reasoning` and `/fast` slash commands.
    openEffort: anchor => openEffort(anchor),
    effortShown: () => !effort.hidden,
    fastSpeed,
    // Models for `@` mention completion once `load()` has resolved.
    mentionModels: typed => parts.mentionModels(typed),
    load,
  };
}

// Reusable model + effort control rendered outside the composer (exposed as `poly.models.control`) for Settings'
// "New chats start with" and per-agent default model settings. `value` is `{ agent, model, effort, options }` (null means
// CLI default); when `only` is set, restricts to that agent and hides effort while "Default model" is selected. With
// `acpOptions`, an ACP agent's own effort is offered, picked into `options` under its selector's id (Settings, Compare and
// scheduled tasks carry it); without, it is not.
export function createModelControl(view) {
  const { poly, make, svg } = view;
  return function control(host, { value, heading = null, onChange, agent: only = null, cliDefaults = null, connection = null, projectId = null, acpOptions = false, modes = false, nativeModes = false, speed = false, full = false, readOnly = false } = {}) {
    const conn = connection || (projectId ? shell.projectById?.(projectId)?.connection || null : null);
    const hasSpeed = Boolean(speed);
    const hasNativeModes = Boolean(modes && nativeModes);
    let lockedReadOnly = Boolean(readOnly);
    const resolveCli = typeof cliDefaults === 'function'
      ? cliDefaults
      : hasNativeModes
        ? agent => getCliPermissions(poly, agent, { connection: conn, projectId })
        : null;
    const agentsFor = () => {
      if (projectId && typeof poly.agentsOf === 'function') {
        const list = poly.agentsOf(projectId);
        if (Array.isArray(list) && list.length) return list;
      }
      if (conn) return poly.state.remoteAgents?.[conn] || [];
      return poly.state.agents || [];
    };
    const own = {
      ...view,
      chat: () => null,
      connection: () => conn,
      agents: agentsFor,
      away: () => {
        if (!conn) return null;
        const status = (poly.state.connections || []).find(item => item.id === conn) || null;
        return status?.state === 'connected' ? null : { id: conn, name: status?.name || conn, status };
      },
      noAgent: () => false,
    };
    own.agentName = id => view.nameIn(own.agents(), id);
    own.isAcp = id => own.agents().find(agent => agent.id === id)?.kind === 'acp';
    own.mark = id => agentMark(id, own.agentName(id));
    const hostOrder = (conn ? settingsForHost(conn)?.order : poly.state.settings?.order) || [];
    const normal = next => ({
      agent: next?.agent || hostOrder[0] || 'claude',
      model: next?.model ?? null,
      effort: next?.effort ?? null,
      ...(hasSpeed ? { speed: next?.speed ?? null } : {}),
      ...(next?.options ? { options: { ...next.options } } : {}),
      ...(hasNativeModes && next?.approval !== undefined ? { approval: next.approval } : full && next?.approval === 'full' ? { approval: 'full' } : {}),
      ...(hasNativeModes && next?.plan ? { plan: true } : {}),
    });
    const fixed = next => normal(only ? { ...next, agent: only } : next);
    let current = fixed(value);
    const node = make('div', 'model-control');
    // An ACP agent's effort pick, under its selector's id for the chosen model; null where it has none.
    const acpKey = () => (acpOptions && own.isAcp(current.agent) && current.agent !== 'antigravity' ? picker.effortKey(current.agent, current.model) : null);
    const withPick = (key, pick) => {
      const options = { ...current.options };
      if (pick) options[key] = pick; else delete options[key];
      return Object.keys(options).length ? options : undefined;
    };
    const self = {
      node,
      selection: () => current,
      ...(resolveCli ? { cliDefaults: resolveCli } : {}),
      acpOptions,
      locked: () => false,
      off: () => false,
      // Another agent starts on its own model and effort; another model of the same agent keeps the effort, as in a chat.
      selectModel(agent, model) {
        current = agent === current.agent
          ? { ...current, model: model || null, ...(only && !model ? { effort: null } : {}) }
          : { agent, model: model || null, effort: null, ...(hasSpeed ? { speed: null } : {}) };
        const allowed = picker.supportedEfforts(current.agent, current.model);
        if (current.effort && Array.isArray(allowed) && !allowed.includes(current.effort)) current.effort = null;
        const key = acpKey();
        const pick = key ? current.options?.[key] : null;
        if (key && pick && ((only && !model) || (Array.isArray(allowed) && !allowed.includes(pick)))) current = { ...current, options: withPick(key, null) };
        if (!current.options) delete current.options;
        picker.update();
        return Promise.resolve(onChange?.({ ...current }));
      },
      setEffort(effort) {
        const key = acpKey();
        current = key ? { ...current, options: withPick(key, effort || null) } : { ...current, effort: effort ?? null };
        if (!current.options) delete current.options;
        picker.update();
        return Promise.resolve(onChange?.({ ...current }));
      },
      ...(hasSpeed ? {
        setSpeed(nextSpeed) {
          current = { ...current, speed: nextSpeed || null };
          picker.update();
          return Promise.resolve(onChange?.({ ...current }));
        },
      } : {}),
      setOption: () => Promise.resolve(),
      focus: () => picker.trigger.focus(),
    };
    const picker = createPicker(own, self, { heading, project: false, only, projectId });
    // `modes`: permission/mode chip beside effort. Supports generic ACP agents' own modes (plus launch Full access when
    // `full` is set), native agents' CLI permission/Plan modes when `nativeModes` is set, and a locked disabled `Read only`
    // state (`readOnly` / `setReadOnly`) for Shared-folder Compare slots.
    const modeChip = modes ? make('button', 'composer-chip permissions model-control-mode') : null;
    const infoOf = () => own.agents().find(agent => agent.id === current.agent) || null;
    const fullModes = () => infoOf()?.fullModes || [];
    const launchFull = () => full && own.isAcp(current.agent) && current.agent !== 'antigravity' && infoOf()?.fullLaunch === true;
    const launchBarred = () => {
      const kinds = infoOf()?.modes;
      const picked = current.options?.mode ?? current.options?.modes;
      return kinds && picked && (picked === kinds.plan || picked === kinds.read) ? picked : null;
    };
    const launchOn = () => launchFull() && current.approval === 'full' && !launchBarred();
    const modeWord = make('span', 'permission-word');
    let modeChipShape = null;
    function drawModeChip() {
      if (!modeChip) return;
      if (lockedReadOnly) {
        modeChip.hidden = false;
        modeChip.disabled = true;
        modeChip.classList.add('is-locked');
        modeChip.classList.remove('full', 'plan');
        if (modeChipShape !== 'locked') {
          modeChipShape = 'locked';
          modeChip.replaceChildren(svg('lock'), modeWord);
        }
        if (modeWord.textContent !== 'Read only') modeWord.textContent = 'Read only';
        modeChip.title = 'Shared folder locks every agent to its read-only mode';
        modeChip.setAttribute('aria-label', modeChip.title);
        return;
      }
      modeChip.disabled = false;
      modeChip.classList.remove('is-locked');
      if (modeChipShape !== 'normal') {
        modeChipShape = 'normal';
        modeChip.replaceChildren(svg('approval'), modeWord, svg('chevron-down'));
      }
      if (hasNativeModes && isNativePermissionAgent(current.agent)) {
        const cli = resolveCli ? resolveCli(current.agent) : null;
        const selForMode = { approval: current.approval || 'cli', plan: Boolean(current.plan) };
        const chosenRow = modeRow(current.agent, selForMode, cli);
        const word = chosenWord(current.agent, selForMode, cli);
        const label = current.agent === 'codex' && selForMode.plan ? `${word} · Plan` : word;
        const shownFull = chosenRow?.value === 'full' || (!chosenRow && selForMode.approval === 'cli' && isCliFull(cli));
        modeChip.hidden = false;
        if (modeWord.textContent !== label) modeWord.textContent = label;
        modeChip.classList.toggle('full', shownFull);
        modeChip.classList.toggle('plan', chosenRow?.value === 'plan' || (current.agent === 'codex' && Boolean(selForMode.plan)));
        modeChip.title = `Permissions: ${label}`;
        modeChip.setAttribute('aria-label', modeChip.title);
        return;
      }
      const mode = acpOptions ? picker.acpMode(current.agent, []) : null;
      modeChip.hidden = !mode;
      modeChip.classList.remove('plan');
      if (!mode) return;
      const picked = current.options?.[mode.selector.id] || null;
      const words = `${mode.words(picked).chosen}${launchOn() ? ' · Full access' : ''}`;
      if (modeWord.textContent !== words) modeWord.textContent = words;
      modeChip.classList.toggle('full', launchOn() || fullModes().includes(picked || mode.standard));
      modeChip.title = `${mode.selector.name}: ${words}`;
      modeChip.setAttribute('aria-label', modeChip.title);
    }
    const changed = () => { if (!current.options) delete current.options; drawModeChip(); onChange?.({ ...current }); };
    if (modeChip) {
      modeChip.type = 'button';
      modeChip.setAttribute('aria-haspopup', 'menu');
      modeChip.addEventListener('click', () => {
        if (lockedReadOnly) return;
        if (hasNativeModes && isNativePermissionAgent(current.agent)) {
          const agent = current.agent;
          const cli = resolveCli ? resolveCli(agent) : null;
          const selForMode = { approval: current.approval || 'cli', plan: Boolean(current.plan) };
          const autoModel = agent === 'claude' ? picker.autoMode(agent, current.model) : null;
          poly.ui.menu(modeChip, permissionItems(agent, selForMode, {
            cli,
            agentName: own.agentName(agent),
            fullShown: true,
            autoModel,
            pick: async patch => {
              if (patch.approval === 'full' && current.approval !== 'full' && !(await confirmFull(own.agentName(agent)))) return;
              if (current.agent !== agent) return;
              const next = { ...current, ...patch };
              if (!next.plan) delete next.plan;
              current = next;
              changed();
            },
          }));
          return;
        }
        const mode = picker.acpMode(current.agent, []);
        if (!mode) return;
        const picked = current.options?.[mode.selector.id] || null;
        const checked = picked || mode.standard;
        const name = own.agentName(current.agent);
        const items = mode.choices(picked).filter(item => item.value !== null || !mode.standard).map(item => ({
          label: item.label, detail: item.detail, checked: item.value === checked,
          run: async () => {
            if (fullModes().includes(item.value) && item.value !== picked && !(await confirmFull(name))) return;
            current = { ...current, options: withPick(mode.selector.id, item.value) };
            changed();
          },
        }));
        if (launchFull()) {
          const barred = current.approval === 'full' ? launchBarred() : null;
          const back = mode.standard && mode.standard !== barred ? ` · back on when ${mode.word(mode.standard)} is picked` : '';
          items.push('-', { label: 'Full access', detail: barred ? `Off in ${mode.word(barred)} mode${back}` : 'Every tool runs without asking', checked: launchOn(), disabled: Boolean(barred),
            run: async () => {
              if (launchOn()) { current = { ...current }; delete current.approval; changed(); return; }
              if (!(await confirmFull(name))) return;
              current = { ...current, approval: 'full', ...(launchBarred() ? { options: withPick(mode.selector.id, null) } : {}) };
              changed();
            } });
        }
        poly.ui.menu(modeChip, items);
      });
    }
    const update = picker.update;
    picker.update = () => { update(); drawModeChip(); };
    // Its modes arrive with the agent's list (`lists`) or CLI default-permissions read (`onCliPermissions`).
    const offLists = modeChip ? poly.on('lists', drawModeChip) : null;
    const offCli = hasNativeModes ? onCliPermissions(() => picker.update()) : null;
    node.append(picker.trigger, picker.effort, ...(modeChip ? [modeChip] : []));
    host.append(node);
    picker.update();
    return {
      set(next) { current = fixed(next); picker.update(); },
      setReadOnly(next) {
        const flag = Boolean(next);
        if (flag === lockedReadOnly) return;
        lockedReadOnly = flag;
        drawModeChip();
      },
      dispose() { offLists?.(); offCli?.(); picker.dispose(); node.remove(); },
    };
  };
}
