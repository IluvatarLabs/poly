// Customize (skills, commands, sub-agents, hooks and instructions across Claude, Codex, Antigravity, OpenCode, Kilo and Pi):
// mounts both inline inside Settings › Extensions › Customize (`mountCustomizePanel`) and as a quick page (`openCustomize`).
import { poly, shell } from '../core.js';
import { agentMark } from '../marks.js';
import { hooksApproved } from '../cards.js';

const { el, icon } = poly.ui;
const TABS = [
  ['skills', 'Skills', 'skill'],
  ['commands', 'Commands', 'command'],
  ['agents', 'Sub-agents', 'agent'],
  ['hooks', 'Hooks', 'hook'],
  ['instructions', 'Instructions', 'instructions'],
];
const LEVELS = { user: 'User', project: 'Project', local: 'Local', managed: 'Managed', plugin: 'Plugin' };
const AGENT_NAMES = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity', opencode: 'OpenCode', kilo: 'Kilo', 'pi-acp': 'Pi' };
// Claude, Codex and Antigravity always, as before; OpenCode, Kilo and Pi where installed on this Mac, their own folders
// read by the engine (`customize.ts` `ownAgentItems`).
const OWN_CHIPS = [['opencode', 'OpenCode'], ['kilo', 'Kilo'], ['pi-acp', 'Pi']];
const agentChipsShown = () => [['', 'All'], ['claude', 'Claude'], ['codex', 'Codex'], ['antigravity', 'Antigravity'],
  ...OWN_CHIPS.filter(([id]) => (poly.state.agents || []).some(agent => agent.id === id && agent.installed))];
// What each agent keeps a file of, which New makes where it looks (`customize.ts` `placeFor`).
const MAKES = { skill: ['claude', 'codex', 'antigravity', 'opencode', 'kilo', 'pi-acp'], command: ['claude', 'opencode', 'kilo', 'pi-acp'],
  agent: ['claude', 'codex', 'antigravity', 'opencode', 'kilo'], hook: ['claude', 'codex', 'antigravity'], instructions: ['claude', 'codex', 'antigravity', 'opencode', 'kilo', 'pi-acp'] };
const button = (label, run, attrs = {}) => el('button', { type: 'button', class: 'btn', ...attrs, onclick: run }, label);
const boxed = node => el('span', { class: 'select-box' }, node, icon('chevron-down'));

/**
 * Reusable 3-harness Customize panel for Settings › Extensions › Customize (and standalone Customize).
 */
export function buildCustomizePanel({ initialTab = 'skills', onClose = null } = {}) {
  let activeTab = TABS.some(([key]) => key === initialTab) ? initialTab : 'skills';
  let selectedAgent = '';
  let data = null;
  let error = null;
  let reading = 0;
  let saving = false;

  const local = poly.state.projects.filter(project => !project.connection);
  const scope = el('select', { 'aria-label': 'Project' }, el('option', { value: '' }, 'No project'),
    ...local.map(project => el('option', { value: project.id }, project.name)));
  scope.value = local.some(project => project.id === poly.state.project?.id) ? poly.state.project.id : '';

  const address = () => `/api/integrations?${new URLSearchParams({ kind: 'customize', ...(scope.value ? { projectId: scope.value } : {}) })}`;

  const kindTabs = el('div', { class: 'segmented settings-customize-kinds', role: 'tablist', 'aria-label': 'Customize category' },
    ...TABS.map(([key, label]) => el('button', {
      type: 'button', role: 'tab', 'aria-selected': String(activeTab === key), 'aria-pressed': String(activeTab === key), dataset: { tab: key },
      onclick: () => { activeTab = key; draw(); },
    }, label, el('span', { class: 'settings-tab-count' }))));

  const agentChips = el('div', { class: 'segmented settings-agent-tabs', role: 'group', 'aria-label': 'Filter by agent' },
    ...agentChipsShown().map(([id, label]) => el('button', {
      type: 'button', 'aria-pressed': String(selectedAgent === id), dataset: { agent: id },
      onclick: () => { selectedAgent = id; draw(); },
    }, id ? agentMark(id, AGENT_NAMES[id]) : null, label)));

  const search = el('input', { class: 'input', type: 'search', placeholder: 'Search customizations', autocomplete: 'off', 'aria-label': 'Search customizations' });
  const refreshBtn = el('button', { type: 'button', class: 'icon-btn', title: 'Refresh', 'aria-label': 'Refresh', onclick: read }, icon('refresh'));
  const newBtn = el('button', { type: 'button', class: 'btn btn-primary', onclick: () => create().catch(shell.fail) }, icon('plus'), 'New');
  const toolbar = el('div', { class: 'settings-customize-bar' },
    el('div', { class: 'settings-customize-row' },
      agentChips,
      local.length ? el('label', { class: 'settings-filter' }, 'Project', boxed(scope)) : null,
      el('div', { class: 'settings-bar-actions' }, refreshBtn, newBtn)),
    el('div', { class: 'settings-customize-search-row' }, search));
  const results = el('div', { class: 'settings-customize-results' });
  const body = el('div', { class: 'settings-customize-body' }, toolbar, results);

  function openFile(item) {
    onClose?.();
    Promise.resolve(poly.workbench?.openFile(item.path)).catch(shell.fail);
  }

  async function read() {
    const ticket = ++reading;
    // The prior project's hooks cannot be approved against a newly selected project while its list loads.
    data = null;
    error = null;
    draw();
    try {
      const answer = await poly.get(address());
      if (ticket !== reading) return;
      data = answer || { items: [], warnings: [] };
    } catch (failure) {
      if (ticket === reading) { data = null; error = failure.message; }
    }
    if (ticket === reading) draw();
  }

  async function act(payload, row) {
    if (saving || !results.contains(row)) return;
    const ticket = ++reading;
    saving = true;
    error = null;
    draw();
    try {
      const answer = await poly.post(address(), { kind: 'customize', ...payload });
      if (payload.action === 'trust') hooksApproved(null, [payload.item]);
      if (ticket === reading) data = answer || data;
    } catch (failure) {
      if (ticket === reading) error = failure.message;
      else poly.ui.toast(failure.message);
    } finally {
      saving = false;
      draw();
    }
  }

  function itemRow(item) {
    const where = item.path.replace(/^\/Users\/[^/]+/, '~');
    const agentLabel = AGENT_NAMES[item.agent] || item.agent;
    const hook = item.kind === 'hook' && item.agent === 'codex';
    const trust = hook && (item.isManaged ? 'Managed' : item.hookEnabled === false ? 'Disabled'
      : { untrusted: 'New', modified: 'Modified', trusted: 'Trusted', managed: 'Managed' }[item.trustStatus]);
    const review = (trust === 'New' || trust === 'Modified') && item.trusted === false && item.key && item.hash;
    const source = item.pluginId || LEVELS[item.level] || item.level;
    const name = el('button', { type: 'button', class: 'settings-customize-name', title: item.path, onclick: () => openFile(item) },
      agentMark(item.agent, agentLabel), el('span', { class: 'setting-name' }, item.name));
    const row = el('div', { class: 'setting', dataset: { keywords: `${item.name} ${item.description || ''} ${item.agent} ${agentLabel} ${item.level} ${source} ${trust || ''} ${where}` } },
      el('div', { class: 'setting-text' }, name,
        el('span', { class: 'setting-hint settings-clamp', title: item.description || null }, [review && trust, source, item.matcher ? `matches ${item.matcher}` : '', item.description || ''].filter(Boolean).join(' · ')),
        el('span', { class: 'setting-hint settings-path', title: item.path }, el('bdi', null, where))),
      el('div', { class: 'setting-control' }));
    const controls = row.querySelector('.setting-control');
    if (review) controls.append(button('Trust', () => act({ action: 'trust', item, trusted: true }, row), { disabled: saving }));
    else if (trust) controls.append(el('span', { class: 'setting-hint' }, trust));
    if (item.enabled !== null && item.enabled !== undefined) {
      const node = el('input', { type: 'checkbox', class: 'toggle', role: 'switch', checked: Boolean(item.enabled), 'aria-label': `${item.name} on` });
      node.disabled = saving;
      node.addEventListener('change', () => act({ action: 'toggle', item, enabled: node.checked }, row));
      controls.append(node);
    }
    const more = el('button', {
      type: 'button', class: 'icon-btn', title: 'More', 'aria-label': `More for ${item.name}`, 'aria-haspopup': 'menu',
      onclick: () => poly.ui.menu(more, [
        { label: 'Open in Poly', run: () => openFile(item) },
        { label: 'Reveal in Finder', run: () => poly.post(address(), { kind: 'customize', action: 'reveal', item }).catch(failure => poly.ui.toast(failure.message)) },
        { label: 'Copy path', run: () => navigator.clipboard.writeText(item.path).then(() => poly.ui.toast('Copied'), failure => poly.ui.toast(failure.message)) },
      ]),
    }, icon('more'));
    controls.append(more);
    return row;
  }

  async function create() {
    const kind = TABS.find(([key]) => key === activeTab)[2];
    const agents = (MAKES[kind] || []).filter(id => agentChipsShown().some(([chip]) => chip === id));
    const name = el('input', { class: 'input', autocomplete: 'off', 'aria-label': 'Name', placeholder: kind === 'command' ? 'review-pr' : 'my-skill', required: true });
    name.spellcheck = false;
    const agent = el('select', { 'aria-label': 'Agent' }, ...agents.map(id => el('option', { value: id }, AGENT_NAMES[id] || id)));
    if (selectedAgent && agents.includes(selectedAgent)) agent.value = selectedAgent;
    const level = el('select', { 'aria-label': 'Where' }, el('option', { value: 'user' }, 'For me (user)'),
      ...(scope.value ? [el('option', { value: 'project' }, 'For this project')] : []));
    const singular = { skill: 'skill', command: 'command', agent: 'sub-agent', instructions: 'instructions' }[kind];
    return shell.dialog({
      title: `New ${singular}`, className: 'settings-dialog', submit: 'Create',
      body: [kind === 'instructions' ? null : el('label', { class: 'field' }, 'Name', name), el('label', { class: 'field' }, 'Agent', boxed(agent)),
        el('label', { class: 'field' }, 'Where', boxed(level))].filter(Boolean),
      onSubmit: async () => {
        const value = name.value.trim();
        if (kind !== 'instructions' && !/^[a-z0-9][a-z0-9-_]{0,63}$/i.test(value)) throw new Error('Use letters, digits, - and _.');
        const answer = await poly.post(address(), { kind: 'customize', action: 'create', item: { kind, agent: agent.value, level: level.value, name: value } });
        if (answer?.path) openFile({ path: answer.path }); else read();
        return true;
      },
    });
  }

  function draw() {
    for (const node of kindTabs.children) {
      const selected = node.dataset.tab === activeTab;
      node.setAttribute('aria-selected', String(selected));
      node.setAttribute('aria-pressed', String(selected));
      const kind = TABS.find(([key]) => key === node.dataset.tab)[2];
      const count = (data?.items || []).filter(item => item.kind === kind && (!selectedAgent || item.agent === selectedAgent)).length;
      node.querySelector('.settings-tab-count').textContent = data ? ` ${count}` : '';
    }
    for (const chip of agentChips.children) chip.setAttribute('aria-pressed', String(chip.dataset.agent === selectedAgent));
    const [, title, kind] = TABS.find(([key]) => key === activeTab);
    const words = search.value.trim().toLowerCase();
    const items = (data?.items || []).filter(item => item.kind === kind && (!selectedAgent || item.agent === selectedAgent));
    const rows = items.map(itemRow).filter(row => !words || row.dataset.keywords.toLowerCase().includes(words));
    const canCreate = kind !== 'hook';
    scope.disabled = refreshBtn.disabled = newBtn.disabled = saving;
    refreshBtn.setAttribute('aria-busy', String(!data && !error));
    newBtn.hidden = !canCreate;
    results.replaceChildren(...[
      error ? el('p', { class: 'setting-error', role: 'alert' }, error, ' ', button('Retry', read)) : null,
      ...(data?.warnings || []).map(line => el('p', { class: 'setting-hint', role: 'status' }, line)),
      !data && !error ? el('p', { class: 'settings-empty' }, 'Reading…') : null,
      data ? (rows.length ? el('div', { class: 'settings-rows' }, ...rows) : el('p', { class: 'settings-empty' }, words ? 'Nothing matches' : `No ${title.toLowerCase()} yet`)) : null,
    ].filter(Boolean));
  }

  scope.addEventListener('change', read);
  search.addEventListener('input', draw);
  const node = el('div', { class: 'settings-integration-panel' }, kindTabs, body);
  draw();
  return {
    node,
    read,
    setTab(next) {
      if (TABS.some(([key]) => key === next)) { activeTab = next; draw(); }
    },
  };
}

// Standalone Customize entry point (e.g. sidebar Customize button) routes directly into Settings › Extensions › Customize.
export function openCustomize(which = 'skills') {
  poly.settings.open('customize', typeof which === 'string' && TABS.some(([k]) => k === which) ? `customize:${which}` : null);
}
