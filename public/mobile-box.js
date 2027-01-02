// The phone's message box: the desktop's box with one button for what it sends by, "agent · model
// · effort", and the sheet that button opens, Chat options, which holds the desktop's own controls for the chat: those the
// box draws itself (permissions, an ACP agent's options, where the chat runs, its branch, Remote Control, pins) are the same
// nodes, moved here while the page is a phone's, and the others open the desktop's own menus. A new chat's project, place
// and branch stand over the box instead. A side chat's box (`side.js` `sessionBox`) has the same button and sheet, with the
// controls it has. Laid out by `mobile.css`; `mobile-shell.js` opens and closes it.
import { poly, shell } from './core.js';
import { agentMark } from './marks.js';
import { machineName } from './projects.js';

const { el, icon, menu } = poly.ui;

// `box`: the chat's own, or a side chat's, which has no chat to begin, no Read only and no usage of its own.
export function mountBox({ box = poly.composer.box, back }) {
  const { picker, parts } = box;
  const main = box === poly.composer?.box;
  const bar = parts.form.querySelector('.composer-bar');
  const controls = bar.querySelector('.composer-controls');

  // ---- Chat options ---------------------------------------------------------------------------------------------------
  const row = (name, run, glyph = 'chevron-down') => {
    const value = el('span', { class: 'phone-row-value' });
    const node = el('button', { type: 'button', class: 'phone-row', 'aria-haspopup': glyph === 'chevron-down' ? 'menu' : 'dialog', onclick: () => run(node) }, el('span', { class: 'phone-row-name' }, name), value, icon(glyph));
    return { node, value, name: node.firstChild };
  };
  const turn = (name, set) => {
    const input = el('input', { type: 'checkbox', class: 'toggle', role: 'switch', onchange: () => { void set(input.checked); } });
    const unmet = el('span', { class: 'phone-row-unmet' });
    return { node: el('label', { class: 'phone-row' }, el('span', { class: 'phone-row-name' }, name, unmet), input), input, unmet };
  };
  // On, but not applied, since the agent has no such mode: as the desktop's chip says it, in the warning colour.
  const sayUnmet = (row, chip) => say(row.unmet, chip && !chip.hidden && chip.classList.contains('unmet') ? chip.title.replace(/ · turn off$/, '') : '');
  const agents = el('div', { class: 'phone-rows', role: 'radiogroup', 'aria-label': 'Agent' });
  const model = row('Model', () => picker.open(), 'chevron-right');
  const effort = row('Effort', anchor => picker.openEffort(anchor, 'effort'));
  const speed = row('Speed', anchor => picker.openEffort(anchor, 'speed'));
  const plan = turn('Plan', on => box.setPlan(on));
  const readOnly = turn('Read only', on => box.setReadOnly(on));
  const access = el('div', { class: 'phone-rows phone-access' });
  const where = el('div', { class: 'phone-rows phone-where' });
  const plans = el('button', { type: 'button', class: 'phone-row', onclick: () => box.openUsage(plans) }, el('span', { class: 'phone-row-name' }), el('span', { class: 'phone-row-value' }));
  const context = el('div', { class: 'phone-row' }, el('span', { class: 'phone-row-name' }, 'Context left'), el('span', { class: 'phone-row-value' }));
  const usage = el('div', { class: 'phone-rows' }, plans, context);
  const usageName = el('h2', { class: 'phone-rows-name' }, 'Usage');
  const sheet = el('div', { class: 'phone-options', popover: 'manual', role: 'dialog', 'aria-label': 'Chat options' },
    el('h2', { class: 'phone-rows-name' }, 'Agent'), agents,
    el('div', { class: 'phone-rows' }, model.node, effort.node, speed.node), access, where, usageName, usage);
  // Words only where they changed: the sheet is drawn again with every change of the chat's.
  const say = (node, words) => { if (node.textContent !== words) node.textContent = words; };
  let listed = '';
  function drawAgents() {
    const { agent } = box.selection();
    const busy = box.isRunning();
    const rows = picker.agentRows();
    const now = JSON.stringify([rows.map(item => [item.id, item.name]), agent, busy, box.locked(), box.off()]);
    if (now === listed) return;
    listed = now;
    agents.replaceChildren(...rows.map(item => el('button', {
      type: 'button', class: 'phone-row', role: 'radio', 'aria-checked': String(item.id === agent),
      // As its rows in the model menu: another agent takes over between turns.
      disabled: box.locked() || box.off() || (busy && item.id !== agent),
      onclick: () => { if (item.id !== box.selection().agent) Promise.resolve(box.selectModel(item.id, null)).catch(shell.fail); },
    }, agentMark(item.id, item.name), el('span', { class: 'phone-row-name' }, item.name), item.id === agent ? icon('check') : null)));
  }
  function drawSheet() {
    if (!sheet.matches(':popover-open')) return;
    drawAgents();
    const off = box.locked() || box.off();
    const brief = picker.inBrief();
    const words = picker.trigger.querySelector('.picker-model');
    say(model.value, words ? words.dataset.words || words.textContent : 'Default');
    model.node.disabled = off;
    const levels = picker.levels();
    effort.node.hidden = !brief || !levels.offered;
    say(effort.name, levels.noun.charAt(0).toUpperCase() + levels.noun.slice(1));
    say(effort.value, levels.current ? levels.list.find(item => item.value === levels.current)?.label || levels.word(levels.current) : levels.standard ? `Default (${levels.word(levels.standard)})` : 'Default');
    effort.node.disabled = off;
    const speeds = picker.speeds();
    speed.node.hidden = !brief || !speeds.offered;
    const runsAt = speeds.current || speeds.standard;
    say(speed.value, runsAt ? speeds.list.find(item => item.value === runsAt)?.label || runsAt : 'Standard');
    speed.node.disabled = off;
    const { plan: planned } = box.selection();
    plan.node.hidden = !box.planOffered() && parts.planMode.hidden;
    plan.input.checked = Boolean(planned);
    plan.input.disabled = off;
    sayUnmet(plan, parts.planMode);
    readOnly.node.hidden = parts.readOnly?.hidden ?? true;
    readOnly.input.checked = !readOnly.node.hidden;
    readOnly.input.disabled = off;
    sayUnmet(readOnly, parts.readOnly);
    const line = box.usageLine?.();
    plans.hidden = !line;
    if (line) { say(plans.firstChild, line.name); say(plans.lastChild, line.words); }
    const left = /^(\d+%)/.exec(parts.context.title || '');
    context.hidden = parts.context.hidden || !left;
    if (left) say(context.lastChild, left[1]);
    usage.hidden = plans.hidden && context.hidden;
    usageName.hidden = usage.hidden;
  }
  const open = () => { if (!sheet.matches(':popover-open')) { sheet.scrollTop = 0; sheet.showPopover(); } drawSheet(); };

  // ---- The button ------------------------------------------------------------------------------------------------------
  const face = el('span');
  const pill = el('button', { type: 'button', class: 'phone-pill', 'aria-haspopup': 'dialog', onclick: open }, face);
  let drawn = '';
  function drawPill() {
    const brief = picker.inBrief();
    const words = brief ? [brief.name, brief.model, brief.effort].filter(Boolean).join(' · ') : picker.trigger.textContent;
    const now = `${brief?.agent || 'compare'}:${words}`;
    // While a turn runs a side chat's model is locked, not its permissions: the sheet locks each row by itself.
    pill.disabled = picker.trigger.disabled && !box.isRunning();
    if (now === drawn) return;
    drawn = now;
    const marks = brief ? [agentMark(brief.agent, brief.name)] : [...picker.trigger.querySelectorAll('.agent-mark')].map(node => node.cloneNode(true));
    // Broken between its parts alone; of agents compared, each by its model where that is told, its mark saying whose it is.
    const [parted, joint] = brief ? [words.split(' · '), '·'] : [words.split(' + ').map(one => one.split(' · ').at(-1)), '+'];
    face.replaceChildren(...marks, el('span', { class: 'phone-pill-words' }, ...parted.flatMap((part, at, all) => [at ? ' ' : '', el('span', null, at < all.length - 1 ? `${part} ${joint}` : part)])), icon('chevron-down'));
    pill.setAttribute('aria-label', `Chat options. ${words}`);
  }

  // ---- A new chat's project, place and branch ----------------------------------------------------------------------------
  const projectWords = el('span');
  const project = el('button', { type: 'button', class: 'composer-chip phone-project', 'aria-haspopup': 'dialog', onclick: event => poly.composer.chooseProject(event.currentTarget) }, icon('folder'), projectWords, icon('chevron-down'));
  const places = el('div', { class: 'phone-places' }, project);
  const isNew = () => !poly.state.chatId || shell.chatSummary(poly.state.chatId)?.empty === true;

  // ---- Touch and hold on Send: Tab's choice ------------------------------------------------------------------------------
  parts.action.addEventListener('contextmenu', event => {
    if (!shell.phone) return;
    event.preventDefault();
    const label = box.tabWords();
    if (label) menu(parts.action, [{ label, run: () => { if (box.tabWords() === label) box.tabSend(); } }]);
  });

  function draw() {
    if (!shell.phone) return;
    if (main) {
      const fresh = isNew();
      const home = fresh ? places : where;
      if (parts.footer.parentElement !== home) home.append(parts.footer);
      where.hidden = fresh;
      // Its machine too, where that is another than the Mac (the desktop's status bar and sidebar say it).
      const at = poly.state.project;
      say(projectWords, [at?.name || 'General', at?.connection && machineName(at.connection)].filter(Boolean).join(' · '));
      project.disabled = !box.projectChoosable();
    }
    drawPill();
    drawSheet();
  }
  const attach = controls.querySelector('.icon-btn');
  // The model menu is a page here, over Chat options, with a Back of its own.
  const modelBar = el('header', { class: 'phone-page-bar' }, el('button', { type: 'button', class: 'phone-round phone-back', 'aria-label': 'Back', onclick: back }, icon('chevron-left')), el('h1', null, 'Model'));
  function arrange() {
    if (shell.phone) {
      box.node.append(sheet);
      attach.after(pill);
      picker.popup.prepend(modelBar);
      if (main) parts.form.before(places);
      access.append(parts.permissions, parts.selectors, plan.node, readOnly.node);
      draw();
    } else if (pill.isConnected) {
      if (sheet.matches(':popover-open')) sheet.hidePopover();
      // Each back where the box has it (`composer.js`).
      picker.effort.after(parts.selectors, parts.permissions);
      if (main) parts.form.after(parts.footer);
      for (const node of [sheet, pill, places, modelBar]) node.remove();
    }
  }
  box.drawn = draw;
  const ends = [poly.on('phone', arrange), ...['route', 'usage', 'agents'].map(type => poly.on(type, draw))];
  box.ended = () => { for (const end of ends) end(); };
  arrange();
  return { isNew, draw };
}
