// Model selector and effort/speed controls for the composer and Settings.
// Trigger button (⌃⇧M) opens a popover with a provider rail, search box, and flat model list per installed/visible
// agent (`poly.agentsOf`, `GET /api/providers/:agent/models`, honoring hidden agents/models from Settings; ACP agents
// expose their session's `model` selector). Picking another agent's model switches the conversation to that agent.
// Beside it sits the effort/speed control ("{Level} effort" or "Effort") using the selected model's (or CLI default
// model's) supported effort levels and service tiers/fast mode; hidden for models without effort/speed options and for
// generic ACP agents (which render their own selector chips).
// Also provides `@` model mention completions, `/reasoning` & `/fast` helpers, and `createModelControl` for Settings.
import { settingsForHost, shell } from './core.js';
import { agentMark } from './marks.js';
import { makersOf } from './final-settings/provider-catalogue.js';

// Display labels for reasoning effort levels.
export const EFFORT_WORD = { none: 'None', minimal: 'Minimal', low: 'Light', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Max', ultra: 'Ultra' };
export const effortWord = value => EFFORT_WORD[value] || String(value).charAt(0).toUpperCase() + String(value).slice(1);

// `composer` provides `selection()`, `selectModel`, `setEffort`, `setOption`, `locked()`, `off()` (e.g. disconnected
// host), `focus()`, `node`, and optionally `setSpeed`. `heading` titles both popovers; `project: false` is used outside
// a project (Settings); `only` restricts the picker to a single agent.
export function createPicker(view, composer, { heading = null, project: inProject = true, only = null, projectId: fixedProjectId = null } = {}) {
  const { poly, make, button, svg, enc } = view;
  const catalog = new Map();
  const fetching = new Set();
  const failures = new Map();
  let scope = null;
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
  const modelSelector = agent => (agent === composer.selection().agent ? view.chat()?.selectors?.find(item => item.category === 'model') || null : null);
  // A model by any of the names the CLI gives it, in any project's list: the lists are the agent's own, read once.
  const matchIn = (models, id) => (models || []).find(row => [row.id, row.model, row.value, row.resolvedModel].includes(id))
    || (models || []).find(row => row.resolvedModel && String(id).startsWith(`${row.resolvedModel}-`)) || null;
  function rowFor(agent, id) {
    if (!id) return null;
    const own = matchIn(catalog.get(keyOf(agent))?.models, id);
    if (own) return own;
    for (const [key, value] of catalog) if (key.endsWith(`:${agent}`)) { const found = matchIn(value.models, id); if (found) return found; }
    return null;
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
    if (!maker) return String(id);
    return gone(agent, id) ? `${maker.model} (unavailable)` : `${maker.name} / ${maker.model}`;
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
    if (row.selector) return (selection.options?.[row.selector] ?? modelSelector(agent.id)?.current) === row.id;
    return (selection.model || '') === idOf(row);
  };
  // Resolve actual CLI-configured default model/effort so "Default" labels show what will actually run.
  function defaultModelLabel(agentId) {
    const raw = composer.cliDefaults?.(agentId)?.defaultModel;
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
    if (!hasModelList(agent.id)) {
      const selector = modelSelector(agent.id);
      if (selector) return selector.options.map(option => ({ id: option.value, displayName: option.name, description: option.description, selector: selector.id }));
      return [{ id: '', displayName: 'Default model' }];
    }
    // Filter out models hidden in Settings while always keeping "Default model" and the currently selected model.
    const unticked = settingsForHost(view.connection())?.hiddenModels?.[agent.id] || [];
    const hidden = row => unticked.some(id => [row.id, row.model, row.value].includes(id));
    const reported = (catalog.get(keyOf(agent.id))?.models || []).filter(row => row.value !== 'default' && (!hidden(row) || selected(agent, row)));
    const defaultLabel = defaultModelLabel(agent.id);
    if (!reported.length && agent.kind === 'acp') {
      const selector = modelSelector(agent.id);
      if (selector) return [{ id: '', displayName: defaultLabel }, ...selector.options.map(option => ({ id: option.value, displayName: option.name, description: option.description }))];
    }
    return [{ id: '', displayName: defaultLabel }, ...reported];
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
    const targetProject = inProject ? scope || poly.state.project?.id : fixedProjectId;
    if (inProject && !targetProject) return;
    const targetConnection = inProject ? null : view.connection?.() || null;
    const key = keyOf(agent);
    fetching.add(agent);
    try {
      const params = new URLSearchParams();
      if (targetProject) params.set('projectId', targetProject);
      if (targetConnection) params.set('connection', targetConnection);
      const query = params.toString();
      const data = await poly.get(`/api/providers/${enc(agent)}/models${query ? `?${query}` : ''}`);
      catalog.set(key, { models: Array.isArray(data?.models) ? data.models : [] });
      failures.delete(agent);
    } catch (error) {
      failures.set(agent, error.message);
    } finally {
      fetching.delete(agent);
      if (isOpen()) draw();
      update();
      // Notify listeners so existing UI using raw model IDs (headers, switch dividers) can redraw with display names.
      shell.emit('models', agent);
    }
  }
  // Fetch each agent's model list once per project scope (cached by the engine; retried on menu open after failure).
  // Skip disconnected remote hosts (retrying on `connection`) and wait until remote host agents are listed (`agents`).
  function preload(retry = false) {
    if (inProject && !poly.state.project) return;
    if (view.away?.() || (view.connection?.() && !view.agents().length)) return;
    for (const agent of agents()) {
      if (!hasModelList(agent.id) || catalog.has(keyOf(agent.id)) || fetching.has(agent.id) || (failures.has(agent.id) && !retry)) continue;
      fetchModels(agent.id);
    }
    // The foot's row for Claude Code says "Add" or "Change" by what its settings name (`providerWords`).
    if (inProject && agents().some(agent => agent.id === 'claude')) readClaudeKind();
  }

  // ---- Effort levels (Default plus the model's supported levels) -----------------------------------------------------
  // Falls back to the CLI's default model when no explicit model is chosen (except single-agent `only` controls in
  // Settings). Retains any saved effort level not in the current list so the user can clear it.
  function levels() {
    const selection = composer.selection();
    const row = selection.model ? chosenRow() : only ? null : defaultRow(selection.agent);
    const supported = (row?.supportedEffortLevels || row?.supportedReasoningEfforts?.map(item => item.reasoningEffort) || []).filter(Boolean);
    const hidden = poly.store.get('hidden-efforts', []);
    const shown = supported.filter(value => !hidden.includes(value) || value === selection.effort).map(value => ({ value, label: effortWord(value) }));
    if ((supported.length || !selection.model) && selection.effort && !supported.includes(selection.effort)) shown.push({ value: selection.effort, label: effortWord(selection.effort) });
    // The level the CLI runs at when none is chosen: CLI-configured effort (`cliDefaultEffort`) first, else model default.
    const cliEff = cliDefaultEffort(selection.agent, selection.model);
    const standard = cliEff || (typeof row?.defaultReasoningEffort === 'string' && row.defaultReasoningEffort ? row.defaultReasoningEffort : null);
    return { list: shown, standard, offered: hasModelList(selection.agent) && (supported.length > 0 || Boolean(selection.effort)) };
  }
  function supportedEfforts(agent, model) {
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
  // Lazy-load the effort menu, recent models picker (⌃⌘M), and `@` model mentions from `final-compose/picker.js` on first use.
  let partsLoad = null, parts = null;
  function load() {
    return (partsLoad ||= import('./final-compose/picker.js')
      .then(module => (parts = module.pickerParts({ view, composer, heading, effort, levels, speeds, poly, agents, show, trigger, ordered, rowsOf, rowFor, nameOf, idOf, choose, wordsOf })))
      .catch(error => { partsLoad = null; throw error; }));
  }
  function openEffort(...args) { load().then(part => part.openEffort(...args), error => view.fail(error)); }
  // Locked or away, ⌃⌘M is not taken, as before the move.
  function recent() {
    if (composer.locked() || composer.off()) return false;
    load().then(part => part.recent(), error => view.fail(error));
  }

  function remember() {
    if (!inProject || !hasModelList(composer.selection().agent)) return;
    const { agent, model, effort, speed } = composer.selection();
    const pick = { agent, model: model || null, effort: effort || null, speed: speed || null };
    const old = poly.store.get('recent-models', []);
    poly.store.set('recent-models', [pick, ...old.filter(item => JSON.stringify(item) !== JSON.stringify(pick))].slice(0, 12));
  }
  function stepEffort(direction) {
    if (composer.locked() || composer.off()) return false;
    const { list, offered } = levels();
    if (!offered || !list.length) return false;
    const values = [null, ...list.map(item => item.value)];
    const at = Math.max(0, values.indexOf(composer.selection().effort || null));
    const next = direction === 0 ? (at + 1) % values.length : Math.max(0, Math.min(values.length - 1, at + direction));
    composer.setEffort(values[next]);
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
      if (fetching.has(agent.id) && !catalog.has(keyOf(agent.id))) note.textContent = 'Loading…';
      else {
        if (failures.has(agent.id)) note.textContent = 'Couldn’t load models';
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
        if (!query && all.length === 1 && hasModelList(agent.id) && !failures.has(agent.id)) note.textContent = 'No models reported';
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
      if (row.selector) await composer.setOption(row.selector, row.id);
      else await composer.selectModel(agent.id, idOf(row) || null);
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
    const selector = !hasModelList(agent.id) ? modelSelector(agent.id) : null;
    // Generic ACP agents without an active session have no known model selector yet; their picks show as composer chips.
    let model = defaultModelLabel(agent.id);
    if (selector) model = selector.options.find(option => option.value === (selection.options?.[selector.id] ?? selector.current))?.name || selector.current;
    else if (!hasModelList(agent.id) && Object.keys(selection.options || {}).length) model = '';
    else if (selection.model) model = wordsOf(agent.id, selection.model);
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
    const { list: shown, offered, standard } = levels();
    const fast = speeds();
    effort.hidden = !offered && !fast.offered;
    if (!effort.hidden) {
      // Label the chosen effort ("High effort"), or "Default (Extra High)" when using the CLI's configured default;
      // falls back to "Effort" when no CLI default is known.
      const level = offered ? (selection.effort ? shown.find(item => item.value === selection.effort)?.label || effortWord(selection.effort) : standard ? `Default (${effortWord(standard)})` : 'Default') : '';
      const speed = selection.speed ? fast.list.find(item => item.value === selection.speed)?.label || speedWord(selection.speed) : offered ? '' : 'Standard';
      const defaultShown = !selection.effort && standard ? `Default (${effortWord(standard)})` : '';
      const word = [offered ? (selection.effort ? `${level} effort` : defaultShown || 'Effort') : '', speed].filter(Boolean).join(' · ');
      if (effortWords.dataset.word !== word) {
        effortWords.dataset.word = word;
        const parts = offered
          ? (selection.effort
            ? [make('span', 'effort-level', level), make('span', 'effort-suffix', ' effort')]
            : [make('span', 'effort-level', defaultShown || 'Effort')])
          : [];
        if (speed) parts.push(make('span', 'effort-speed', `${offered ? ' · ' : ''}${speed}`));
        effortWords.replaceChildren(...parts);
      }
      const what = [offered ? 'Effort' : '', fast.offered ? 'speed' : ''].filter(Boolean).join(' and ');
      const label = what.charAt(0).toUpperCase() + what.slice(1);
      const current = [level, speed].filter(Boolean).join(' · ');
      effort.title = `${label}: ${current}`;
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
    trigger, effort, update, close, dispose, remember, recent, stepEffort,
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
// "New chats start with" and per-agent default model settings. `value` is `{ agent, model, effort }` (null means CLI
// default); when `only` is set, restricts to that agent and hides effort while "Default model" is selected.
export function createModelControl(view) {
  const { poly, make } = view;
  return function control(host, { value, heading = null, onChange, agent: only = null, cliDefaults = null, connection = null, projectId = null } = {}) {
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
    const normal = next => ({ agent: next?.agent || hostOrder[0] || 'claude', model: next?.model ?? null, effort: next?.effort ?? null });
    const fixed = next => normal(only ? { ...next, agent: only } : next);
    let current = fixed(value);
    const node = make('div', 'model-control');
    const self = {
      node,
      selection: () => current,
      ...(typeof cliDefaults === 'function' ? { cliDefaults } : {}),
      locked: () => false,
      off: () => false,
      // Another agent starts on its own model and effort; another model of the same agent keeps the effort, as in a chat.
      selectModel(agent, model) {
        current = agent === current.agent ? { ...current, model: model || null, ...(only && !model ? { effort: null } : {}) } : { agent, model: model || null, effort: null };
        const allowed = picker.supportedEfforts(current.agent, current.model);
        if (current.effort && Array.isArray(allowed) && !allowed.includes(current.effort)) current.effort = null;
        picker.update();
        return Promise.resolve(onChange?.({ ...current }));
      },
      setEffort(effort) {
        current = { ...current, effort: effort ?? null };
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
