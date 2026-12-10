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
import { settingsForHost, shell } from './core.js';
import { agentMark } from './marks.js';
import { makersOf } from './final-settings/provider-catalogue.js';

// Display labels for reasoning effort levels.
export const EFFORT_WORD = { none: 'None', minimal: 'Minimal', low: 'Light', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Max', ultra: 'Ultra' };
export const effortWord = value => EFFORT_WORD[value] || String(value).charAt(0).toUpperCase() + String(value).slice(1);
// An ACP agent's value by its own name without its selector's name before it (pi-acp names its levels "Thinking:
// medium"), its first letter capitalized ("build" "Build"); the composer's and Settings' word for it.
export const optionName = (name, selector) => {
  const words = String(name ?? '');
  const bare = selector && words.toLowerCase().startsWith(`${String(selector).toLowerCase()}: `) ? words.slice(String(selector).length + 2) : words;
  return bare.charAt(0).toUpperCase() + bare.slice(1);
};

// Each machine's ACP agents' settings lists as last read by any picker (`<connection>:<agent>`), with which a picker made
// anew (Settings draws its controls again as each list arrives) starts, reading again once, rather than with nothing.
const acpLists = new Map();
// Agents a provider was just connected to through their own CLI in a terminal tab (Settings' "Set up…"), whose end Poly
// does not see: each ask of their list reads it again (`refresh=1`) until the list changes or ten minutes pass.
const rereads = new Map();
export function rereadAfterConnect(agent, connection = null) {
  rereads.set(`${connection || ''}:${agent}`, { until: Date.now() + 10 * 60_000, seen: null });
}
// Whether an ask of an agent's list reads it again; told each answer, which ends the re-reading once the list changes.
export function rereadWanted(agent, connection = null) {
  const entry = rereads.get(`${connection || ''}:${agent}`);
  if (entry && Date.now() > entry.until) rereads.delete(`${connection || ''}:${agent}`);
  return Boolean(entry) && Date.now() <= entry.until;
}
export function rereadAnswered(agent, connection, answer) {
  const key = `${connection || ''}:${agent}`;
  const entry = rereads.get(key);
  if (!entry || answer?.pending) return;
  const words = JSON.stringify(answer?.models ?? []);
  if (entry.seen === null) entry.seen = words;
  else if (entry.seen !== words) rereads.delete(key);
}

// `composer` provides `selection()`, `selectModel`, `setEffort`, `setOption`, `locked()`, `off()` (e.g. disconnected
// host), `focus()`, `node`, and optionally `setSpeed`. `heading` titles both popovers; `project: false` is used outside
// a project (Settings); `only` restricts the picker to a single agent.
export function createPicker(view, composer, { heading = null, project: inProject = true, only = null, projectId: fixedProjectId = null } = {}) {
  const { poly, make, button, svg, enc } = view;
  const catalog = new Map();
  const fetching = new Set();
  const failures = new Map();
  let scope = null;
  const seeded = new Set();
  let query = '';
  let highlighted = -1;
  let saving = false;
  let failure = '';
  let purpose = null;
  // Turn signature last rendered into the open popover, so an open picker redraws when a turn starts or finishes.
  let drawnFor = null;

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
  // provider…" or "Change provider…" depending on active provider kind), or any agent declaring `AgentInfo.connect`.
  const providerRow = button('picker-row picker-foot picker-foot-next', '', () => setUpFromMenu());
  providerRow.hidden = true;
  // Claude Code's provider on each machine ('' for this Mac) as its settings say (`account` or another kind); undefined
  // while it is read, null where it could not be (no row then; asked again when the menu opens). Read once, and again
  // after a provider is saved there.
  const claudeKinds = new Map();
  function readClaudeKind() {
    const connection = view.connection() || '';
    if (claudeKinds.has(connection)) return;
    claudeKinds.set(connection, undefined);
    poly.get(`/api/integrations?kind=provider&agent=claude${connection ? `&connection=${enc(connection)}` : ''}`)
      .then(answer => { claudeKinds.set(connection, answer?.error ? null : answer?.kind || 'account'); }, () => { claudeKinds.set(connection, null); })
      .finally(() => { if (isOpen()) draw(); });
  }
  function providerWords(agent) {
    if (!inProject) return null;
    if (agent === 'codex') return 'Add a provider…';
    if (agent === 'claude') {
      const kind = claudeKinds.get(view.connection() || '');
      return !kind ? null : kind === 'account' ? 'Add a provider…' : 'Change provider…';
    }
    const info = view.agents().find(item => item.id === agent);
    return info?.connect && info.installed && !info.custom ? 'Add a provider…' : null;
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
  const body = make('div', 'picker-body');
  body.append(title, search, status, list, customToggle, custom, providerRow);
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
  const keyOf = agent => `${scopeKey()}:${agent}`;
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
    rail.replaceChildren(...railAgents().map(agent => {
      const pick = button('picker-rail-agent', '', () => { railAgent = agent.id; highlighted = -1; draw(); rail.querySelector('[aria-pressed="true"]')?.focus(); });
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
  // A model by any of the names the CLI gives it, in any project's list: the lists are the agent's own, read once.
  const matchIn = (models, id) => (models || []).find(row => [row.id, row.model, row.value, row.resolvedModel].includes(id))
    || (models || []).find(row => row.resolvedModel && String(id).startsWith(`${row.resolvedModel}-`)) || null;
  function rowFor(agent, id) {
    if (!id) return null;
    const own = matchIn(catalog.get(keyOf(agent))?.models, id);
    if (own) return own;
    for (const [key, value] of catalog) if (key.endsWith(`:${agent}`)) { const found = matchIn(value.models, id); if (found) return found; }
    // An ACP agent's model its live session lists and its list does not (yet).
    const option = isGeneric(agent) ? liveOf(agent, 'model')?.options.find(item => item.value === id) : null;
    return option ? { id: option.value, displayName: option.name } : null;
  }
  // An ACP agent's settings list as last read for this scope, else for any.
  function settingsOf(agent) {
    const own = catalog.get(keyOf(agent));
    if (own) return own;
    for (const [key, value] of catalog) if (key.endsWith(`:${agent}`)) return value;
    return null;
  }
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
    return { id, name, values, label, standard: row?.defaultReasoningEffort || null };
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
    if (row) return row.providerName ? `${row.providerName} / ${nameOf(row)}` : nameOf(row);
    const maker = makerOf(agent, id);
    if (!maker) return isGeneric(agent) && acpGone(agent, id) ? `${id} (unavailable)` : String(id);
    return gone(agent, id) ? `${maker.model} (unavailable)` : `${maker.name} / ${maker.model}`;
  }
  // An ACP agent's model it no longer offers: not in its live session's list while one runs, else not in its settings
  // list, read in full (not while a reading is under way).
  function acpGone(agent, id) {
    const live = liveOf(agent, 'model');
    if (live) return !live.options.some(option => option.value === id);
    const listed = settingsOf(agent);
    return Boolean(listed?.models?.length) && !listed.pending && !matchIn(listed.models, id);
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
    const isDefault = row => row.value === 'default' || row.isDefault === true;
    const own = (catalog.get(keyOf(agent))?.models || []).find(isDefault);
    if (own) return own;
    for (const [key, value] of catalog) if (key.endsWith(`:${agent}`)) { const found = (value.models || []).find(isDefault); if (found) return found; }
    return null;
  }
  const selected = (agent, row) => {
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
  // Resolve actual CLI-configured default model/effort so "Default" labels show what will actually run; an ACP agent's,
  // the model its settings list says it starts with.
  function defaultModelLabel(agentId) {
    const raw = composer.cliDefaults?.(agentId)?.defaultModel;
    if (!raw && isGeneric(agentId)) {
      const row = defaultRow(agentId);
      return row ? `Default (${nameOf(row)})` : 'Default model';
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
  async function fetchModels(agent) {
    const project = inProject ? scope || poly.state.project?.id : fixedProjectId;
    if (inProject && !project) return;
    // An ACP agent's list is its machine's, the project's or the control's (`?connection=`), whatever its folder.
    const own = isGeneric(agent);
    const targetProject = own ? null : project;
    const targetConnection = own || !inProject ? view.connection?.() || null : null;
    const key = keyOf(agent);
    const before = JSON.stringify(catalog.get(key) ?? null);
    fetching.add(agent);
    try {
      const params = new URLSearchParams();
      if (targetProject) params.set('projectId', targetProject);
      if (targetConnection) params.set('connection', targetConnection);
      // Just connected to a provider: read again (`rereadAfterConnect`); its slow second ask waits on the same reading.
      const reread = own && rereadWanted(agent, targetConnection);
      const query = params.toString();
      const address = `/api/providers/${enc(agent)}/models${query ? `?${query}` : ''}`;
      let data = await poly.get(reread ? `${address}${query ? '&' : '?'}refresh=1` : address);
      // An ACP agent's list still read (Kilo's takes 13 s): what is known now, then the list once it is read.
      const keep = answer => {
        const entry = { models: Array.isArray(answer?.models) ? answer.models : [], effort: answer?.effort || null, selectors: Array.isArray(answer?.selectors) ? answer.selectors : [], ...(answer?.pending ? { pending: true } : {}) };
        catalog.set(key, entry);
        if (own && (entry.models.length || entry.selectors.length || !entry.pending)) acpLists.set(`${targetConnection || ''}:${agent}`, entry);
      };
      if (data?.pending) {
        keep(data);
        if (isOpen()) draw();
        update();
        data = await poly.get(`${address}${query ? '&' : '?'}wait=1`);
      }
      keep(data);
      if (own) rereadAnswered(agent, targetConnection, data);
      // What failed where an ACP agent's settings list names nothing, as for a list that could not be read.
      if (data?.error && !data.models?.length) failures.set(agent, data.error);
      else failures.delete(agent);
    } catch (error) {
      failures.set(agent, error.message);
    } finally {
      fetching.delete(agent);
      // An ACP agent's list asked again at each opening and answered as before redraws nothing.
      const changed = !own || JSON.stringify(catalog.get(key) ?? null) !== before || failures.has(agent);
      if (isOpen()) draw();
      update();
      // Notify listeners so existing UI using raw model IDs (headers, switch dividers) can redraw with display names.
      if (changed) shell.emit('models', agent);
    }
  }
  // Fetch each agent's model list once per project scope (cached by the engine; retried on menu open after failure).
  // Skip disconnected remote hosts (retrying on `connection`) and wait until remote host agents are listed (`agents`).
  function preload(retry = false) {
    if (inProject && !poly.state.project) return;
    if (view.away?.() || (view.connection?.() && !view.agents().length)) return;
    let known = false;
    for (const agent of agents()) {
      // An ACP agent's list another picker read on this machine, at once, then read again.
      const last = isGeneric(agent.id) && !catalog.has(keyOf(agent.id)) ? acpLists.get(`${view.connection?.() || ''}:${agent.id}`) : null;
      if (last) { catalog.set(keyOf(agent.id), last); seeded.add(agent.id); known = true; }
      if (seeded.delete(agent.id) && !fetching.has(agent.id)) { fetchModels(agent.id); continue; }
      if (catalog.has(keyOf(agent.id)) || fetching.has(agent.id) || (failures.has(agent.id) && !retry)) continue;
      fetchModels(agent.id);
    }
    // The foot's row for Claude Code says "Add" or "Change" by what its settings name (`providerWords`).
    if (inProject && agents().some(agent => agent.id === 'claude')) readClaudeKind();
    if (known) update();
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
      const list = own.values.map(value => ({ value, label: own.label(value) }));
      if (current && !own.values.includes(current)) list.push({ value: current, label: own.label(current) });
      // Off where the control cannot carry an ACP agent's own effort (`createModelControl` without `acpOptions`), and, as
      // for Claude's and Codex's, in Settings' one-agent control while its "Default model" is chosen.
      const offered = Boolean(own.id) && list.length > 0 && composer.acpOptions !== false && !(only && !selection.model && !current);
      return { list, standard: own.standard, offered, current, word: own.label, noun: own.name.toLowerCase(), key: own.id };
    }
    const row = selection.model ? chosenRow() : only ? null : defaultRow(selection.agent);
    const supported = (row?.supportedEffortLevels || row?.supportedReasoningEfforts?.map(item => item.reasoningEffort) || []).filter(Boolean);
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
    return (row.supportedEffortLevels || row.supportedReasoningEfforts?.map(item => item.reasoningEffort) || []).filter(Boolean);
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
    return Math.min(LIST_MOST, tallest * ROW) + CHROME + next + shown(title) + (status.textContent ? status.offsetHeight : 0);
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
  const matches = (agent, row) => !query || [nameOf(row), idOf(row), row.description, agent.name, row.providerName].some(text => String(text || '').toLowerCase().includes(query));
  function optionRow(agent, row) {
    const option = button('picker-row', '', () => choose(agent, row));
    option.setAttribute('role', 'option');
    option.setAttribute('aria-selected', String(selected(agent, row)));
    option.dataset.nav = 'true';
    option.title = row.description && row.description !== idOf(row) ? row.description : idOf(row) || '';
    // Another agent cannot take over a running turn: the user must stop the turn first.
    const otherWhileRunning = view.chat()?.status === 'running' && agent.id !== composer.selection().agent;
    option.disabled = saving || otherWhileRunning;
    const limited = hasModelList(agent.id) && reached(agent.id, idOf(row) || null);
    // A maker's model named as the model control and the status bar name it, "Z.ai / glm-5.4" (`wordsOf`).
    option.append(svg('check'), make('span', 'picker-row-name', row.providerName ? `${row.providerName} / ${nameOf(row)}` : nameOf(row)), make('span', 'picker-row-tag', limited ? 'Usage limit reached' : ''));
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
  function draw() {
    drawnFor = turnOf();
    const kids = [];
    status.textContent = failure;
    let shown = 0;
    drawRail();
    customToggle.hidden = isAcp(listedAgent());
    if (customToggle.hidden) custom.hidden = true;
    labelCustom();
    const setUp = providerWords(listedAgent());
    providerRow.hidden = !setUp;
    if (setUp && providerRow.textContent !== setUp) providerRow.textContent = setUp;
    for (const agent of rail.hidden ? ordered() : ordered().filter(item => item.id === railAgent)) {
      const section = make('div', 'picker-section');
      const note = make('span', 'picker-section-note');
      // Agent mark before its section name.
      section.append(view.mark(agent.id), make('span', 'picker-section-name', agent.name), note);
      const rows = [];
      const listed = catalog.get(keyOf(agent.id));
      if (fetching.has(agent.id) && (!listed || (listed.pending && !listed.models.length))) note.textContent = 'Loading…';
      else {
        // What failed in its own words in the tooltip.
        if (failures.has(agent.id)) { note.textContent = 'Couldn’t load models'; note.title = failures.get(agent.id); }
        // Flat model list: native models first, then configured third-party provider models separated by a hairline rule.
        const all = rowsOf(agent).filter(row => matches(agent, row));
        for (const [at, row] of all.entries()) {
          if (row.providerName && at > 0 && !all[at - 1].providerName) {
            const rule = make('div', 'menu-separator');
            rule.setAttribute('role', 'separator');
            rows.push(rule);
          }
          rows.push(optionRow(agent, row));
        }
        if (!query && all.length === 1 && !failures.has(agent.id)) note.textContent = 'No models reported';
      }
      if (query && !rows.length) continue;
      kids.push(section, ...rows);
      shown += rows.length;
    }
    if (!shown && query) kids.push(make('p', 'picker-empty', 'No models match'));
    list.replaceChildren(...kids);
    navigable().forEach((row, index) => { row.id = `picker-row-${index}`; });
    highlight(Math.min(Math.max(highlighted, 0), navigable().length - 1), false);
    position();
  }
  async function choose(agent, row) {
    if (saving) return;
    saving = true;
    failure = '';
    draw();
    try {
      await composer.selectModel(agent.id, idOf(row) || null);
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
    // No agent installed (`view.noAgent`): no menu of agents that are not there, from ⌃⇧M or the status bar either.
    if (view.noAgent?.()) return;
    purpose = anchor === trigger ? null : { ...options, anchor };
    scope = inProject ? poly.state.project.id : null;
    query = '';
    highlighted = -1;
    failure = '';
    search.value = '';
    searchHeight = 0;
    custom.hidden = true;
    railAgent = purpose?.first || composer.selection().agent;
    if (!agents().some(agent => agent.id === railAgent)) railAgent = agents()[0]?.id || null;
    title.textContent = purpose?.title || heading || '';
    title.hidden = !title.textContent;
    if (claudeKinds.get(view.connection() || '') === null) claudeKinds.delete(view.connection() || '');
    popup.showPopover();
    anchor.setAttribute('aria-expanded', 'true');
    pointerAt = null;
    preload(true);
    // An ACP agent's settings list asked again at each opening: the engine answers from its own reading, reading again once
    // it is 5 minutes old (`src/acp-settings.ts`), so that a provider connected since shows.
    for (const agent of agents()) if (isGeneric(agent.id) && catalog.has(keyOf(agent.id)) && !fetching.has(agent.id)) fetchModels(agent.id);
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
      if (isOpen() && scope !== poly.state.project?.id) close();
      if (poly.state.project) scope = poly.state.project.id;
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
    // The middle dot is its own, so that a narrow row that drops the agent's name (`composer.js`, `fit`) drops it too.
    trigger.replaceChildren(view.mark(agent.id), make('span', 'picker-agent', agent.name), ...(model ? [make('span', 'picker-dot', '·'), make('span', 'picker-model', model)] : []), svg('chevron-down'));
    // Off too while the new chat shows the panel for a person with no agent (`view.noAgent`, `composer.js`), and marked so,
    // by which the status bar names no agent meanwhile (`status-bar.js` `drawModel`).
    const none = Boolean(view.noAgent?.());
    const off = (inProject && !poly.state.project) || composer.locked() || composer.off() || none;
    trigger.disabled = off;
    trigger.toggleAttribute('data-no-agent', none);
    const words = [agent.name, model].filter(Boolean);
    // Show the active shortcut from Settings › Keyboard shortcuts (omitted for Settings' own controls).
    const key = inProject && poly.state.project ? poly.commands.keyLabel('model.pick') : '';
    trigger.title = `${words.join(' · ')}${key ? ` ${key}` : ''}`;
    trigger.setAttribute('aria-label', `Select model. Current: ${words.join(', ')}`);
    const { list: shown, offered, standard, current, word: wordOf, noun, key: ownKey } = levels();
    const Noun = noun.charAt(0).toUpperCase() + noun.slice(1);
    const fast = speeds();
    effort.hidden = !offered && !fast.offered;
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
    for (const key of [...catalog.keys()]) if (key.endsWith(`:${event?.agent}`)) catalog.delete(key);
    failures.delete(event?.agent);
    if (event?.agent === 'claude') claudeKinds.delete(event.connection || '');
    preload();
  });
  function dispose() {
    close();
    offProvider();
    document.removeEventListener('keydown', onEscape, true);
    window.removeEventListener('resize', position);
    popup.remove();
  }

  composer.node.append(popup);
  return {
    trigger, effort, update, close, dispose, remember, recent, stepEffort, cycleEffort, acpMode,
    open: () => show(trigger),
    openFor: (anchor, options) => show(anchor, options),
    // Display name for a model (with provider prefix for third-party Codex models unless `bare` is true), falling back
    // to the raw model ID when the catalog has not loaded.
    modelName: (agent, id, bare = false) => {
      const row = id ? rowFor(agent, id) : null;
      return !id ? '' : row?.providerName && !bare ? `${row.providerName} / ${nameOf(row)}` : nameOf(row || { id: makerOf(agent, id)?.model ?? id });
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
    supportedEfforts,
    // An ACP agent's settings list as read (`{ models, effort, selectors }`), its effort selector's id for a model, its
    // picks fitted to a model (`fitOptions`), and a value's name as the composer shows it.
    acpSettings: agent => settingsOf(agent),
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
// `acpOptions`, an ACP agent's own effort is offered, picked into `options` under its selector's id (Settings carries it);
// without, as for Compare and scheduled tasks, which carry no `options`, it is not.
export function createModelControl(view) {
  const { poly, make } = view;
  return function control(host, { value, heading = null, onChange, agent: only = null, cliDefaults = null, connection = null, projectId = null, acpOptions = false } = {}) {
    const conn = connection || (projectId ? shell.projectById?.(projectId)?.connection || null : null);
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
    const normal = next => ({ agent: next?.agent || hostOrder[0] || 'claude', model: next?.model ?? null, effort: next?.effort ?? null, ...(next?.options ? { options: { ...next.options } } : {}) });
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
      ...(typeof cliDefaults === 'function' ? { cliDefaults } : {}),
      acpOptions,
      locked: () => false,
      off: () => false,
      // Another agent starts on its own model and effort; another model of the same agent keeps the effort, as in a chat.
      selectModel(agent, model) {
        current = agent === current.agent ? { ...current, model: model || null, ...(only && !model ? { effort: null } : {}) } : { agent, model: model || null, effort: null };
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
      setOption: () => Promise.resolve(),
      focus: () => picker.trigger.focus(),
    };
    const picker = createPicker(own, self, { heading, project: false, only, projectId });
    node.append(picker.trigger, picker.effort);
    host.append(node);
    picker.update();
    return {
      set(next) { current = fixed(next); picker.update(); },
      dispose() { picker.dispose(); node.remove(); },
    };
  };
}
