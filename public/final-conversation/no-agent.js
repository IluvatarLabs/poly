// Empty-agent onboarding panel for a new local chat when no coding CLI is installed yet: rendered below the composer
// where sending would otherwise fail with CLI-not-found. Offers one-click installation via Settings › Agents
// (`poly.settings.install`, `pages.js` `installAgent`), highlights agents with built-in free models
// (`AgentInfo.freeModels`), and links to Claude Code's provider setup (`poly.settings.setUpProvider`) so users without a
// subscription can configure a provider key directly. Disappears automatically as soon as any agent is installed.
import { poly, shell } from '../core.js';
import { agentMark } from '../marks.js';

const { el } = poly.ui;
// Every agent with an installer: Poly's own three, then OpenCode and Kilo, which carry free models of their own, and
// Grok Build, then the rest in the engine's order.
const FIRST = ['claude', 'codex', 'antigravity', 'opencode', 'kilo', 'grok'];
const listed = agents => [...FIRST.map(id => agents.find(agent => agent.id === id)), ...agents.filter(agent => !FIRST.includes(agent.id))]
  .filter(agent => agent?.install);

export function createNoAgent() {
  const node = el('section', { class: 'no-agent', hidden: true, 'aria-label': 'Install an agent' });
  // The agents whose installer ran from here: their button reads the agents again, as Settings' Check again does.
  const ran = new Set();
  let here = false;
  let drawn = '';
  const button = (label, run, title = '') => el('button', { type: 'button', class: 'btn', title, onclick: run }, label);
  const link = (label, run) => el('button', { type: 'button', class: 'link', onclick: run }, label);
  function draw() {
    const agents = poly.state.agents || [];
    const show = here && agents.length > 0 && !agents.some(agent => agent.installed);
    const key = show ? `${agents.map(agent => `${agent.id}:${agent.install}:${agent.freeModels}`).join()}|${[...ran]}` : '';
    if (key === drawn) return;
    drawn = key;
    node.hidden = !show;
    if (!show) { node.replaceChildren(); return; }
    const row = agent => el('li', { class: 'no-agent-row' }, agentMark(agent.id, agent.name), el('span', { class: 'no-agent-name' }, agent.name),
      agent.freeModels ? el('span', { class: 'no-agent-free' }, 'Free models') : null, el('span', { class: 'spacer' }),
      ran.has(agent.id) ? button('Check again', () => shell.readAgents().catch(shell.fail))
        : button('Install', () => poly.settings.install(agent).then(done => { if (done) { ran.add(agent.id); draw(); } }, shell.fail), `Runs ${agent.install}`));
    node.replaceChildren(
      el('div', { class: 'no-agent-head' }, el('span', null, 'Install an agent to start'), link('Settings › Agents', () => poly.settings.open('agents'))),
      el('ul', { class: 'no-agent-list' }, ...listed(agents).map(row)),
      el('p', { class: 'no-agent-line' }, 'Claude Code can also run on a provider’s key, with no subscription. ',
        link('Choose a provider…', () => chooseProvider().catch(shell.fail))));
  }
  // Open Claude Code's provider dialog preselected to the first catalogue provider (`provider-catalogue.ts`
  // `publicCatalogue`) rather than "Claude account"; after saving, remind the user to install Claude Code.
  async function chooseProvider() {
    const { readCatalogue, makersOf } = await import('../final-settings/provider-catalogue.js');
    await readCatalogue();
    if (await poly.settings.setUpProvider('claude', makersOf('claude')[0]?.id || '')) poly.ui.toast('Install Claude Code to use it.');
  }
  // `value`: the chat is a new one, of a project of this Mac; called at each drawing of the chat and at each read of the
  // agents (`conversation.js`), drawing again only what changed. `shown()`: whether it shows, by which the box above it
  // invites no send while it does (`composer.js`, `noAgent`).
  return { node, update(value) { here = value; draw(); }, shown: () => !node.hidden };
}
