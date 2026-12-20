// Providers by name in Settings › Agents: the providers whose own pages document Claude Code or Codex
// (`GET /api/provider-catalogue`, `src/final-machines/provider-catalogue.ts`), each chosen by name in its CLI's
// provider dialog, which then asks only for its key and any provider-specific fields (a plan, a Workspace ID), with a
// plain link to the provider's key page. The engine writes the documented configuration; the key typed goes to it once
// and never comes back to the page.
import { poly, shell } from '../core.js';

const { el, icon } = poly.ui;
let reading = null;
let known = { claude: [], codex: [], agents: {} };

// A finite choice in Settings, drawn through Poly's own menu so the trigger and opened list match its other menus.
// The button exposes `value` and `disabled` like a select, letting an async save restore the previous choice directly.
export function menuSelect(options, value, onChange, label) {
  let chosen = value;
  let typed = '';
  let typedAt = 0;
  const word = el('span', { class: 'settings-choice-word' });
  const trigger = el('button', { type: 'button', class: 'settings-choice-trigger', 'aria-label': label,
    'aria-haspopup': 'menu', 'aria-expanded': 'false' }, word, icon('chevron-down'));
  const box = el('span', { class: 'select-box settings-choice-box' }, trigger);
  box.control = trigger;
  const option = next => options.find(([id]) => id === next) || null;
  const draw = () => {
    const text = option(chosen)?.[1] || String(chosen || '');
    word.textContent = text;
    word.title = text;
  };
  const set = next => { chosen = next; draw(); };
  Object.defineProperty(trigger, 'value', { configurable: true, get: () => chosen, set });
  const pick = next => {
    if (next === chosen || trigger.disabled) return;
    const before = chosen;
    set(next);
    let result;
    try { result = onChange?.(next, trigger); }
    catch (error) { set(before); shell.fail(error); return; }
    Promise.resolve(result).then(answer => {
      if (answer === false) set(before);
    }, error => {
      set(before);
      shell.fail(error);
    });
  };
  trigger.addEventListener('click', () => poly.ui.menu(trigger, options.map(([id, text]) => ({
    label: text, checked: id === chosen, run: () => pick(id),
  }))));
  // A focused native select picks by typing. Keep that behavior without forcing a menu open.
  trigger.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      trigger.click();
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey || event.key.length !== 1 || /\s/.test(event.key)) return;
    const now = Date.now();
    const key = event.key.toLocaleLowerCase();
    typed = now - typedAt < 700 ? typed + key : key;
    typedAt = now;
    const labels = options.map(([, text]) => String(text).toLocaleLowerCase());
    let at = labels.findIndex(text => text.startsWith(typed));
    if (at < 0 && typed.split('').every(letter => letter === key)) {
      typed = key;
      const start = Math.max(0, options.findIndex(([id]) => id === chosen) + 1);
      at = [...labels.slice(start), ...labels.slice(0, start)].findIndex(text => text.startsWith(key));
      if (at >= 0) at = (at + start) % labels.length;
    }
    if (at >= 0) { event.preventDefault(); pick(options[at][0]); }
  });
  draw();
  return box;
}
/** The providers for each CLI, read once while the page runs, and again after a failed read. `connection`: read from
 *  that machine's engine, whose dialogs Settings shows; remote machines run this Mac's engine version (`src/remote.ts`),
 *  so its catalogue matches and one read serves both. */
export function readCatalogue(connection = null) {
  if (connection) return poly.get(`/api/provider-catalogue?connection=${encodeURIComponent(connection)}`).then(list => (known = list));
  reading ||= poly.get('/api/provider-catalogue').then(list => (known = list), error => { reading = null; throw error; });
  return reading;
}
readCatalogue().catch(() => {});
/** The makers for one CLI, the one that earns first (`provider-catalogue.ts` `publicCatalogue`). */
export const makersOf = agent => known[agent] || [];
/** The makers whose own page documents an agent that carries providers of its own (OpenCode, Hermes Agent, Kilo, Pi), each
 *  `{ id, name, keyPage }`, the one that earns first: named where Settings runs that agent's connect command. */
export const agentMakers = agentId => known.agents?.[agentId] || [];

// A provider has one name everywhere (Agent · Provider · Model): a maker's plan or subscription is a provider of its own,
// named "<maker> <plan>" ("Z.AI Coding Plan", "MiniMax M Plan"), never the maker's bare name, so that it reads apart from
// the same maker's pay-as-you-go API wherever both are named, as OpenCode's own list names "Z.AI Coding Plan" apart from
// "Z.AI". A maker's pay-as-you-go option ("API") is the maker's name alone; any other option of a maker with more than
// one follows the maker's name ("Kimi · Open Platform").
const PLAN = /\b(plan|subscription)\b/i;
export const planName = (makerName, label) => (PLAN.test(label || '') ? `${makerName} ${label}` : null);
/** A provider's words in its row: its plan's name, else the maker, and the option where the maker has more than one. */
export function namedWords(agent, named) {
  const maker = makersOf(agent).find(item => item.id === named.maker);
  return planName(named.makerName, named.optionLabel)
    || (maker && maker.options.length > 1 && !/^api$/i.test(named.optionLabel || '') ? `${named.makerName} · ${named.optionLabel}` : named.makerName);
}
/**
 * The provider a key group of Poly's names (`keyGroup`: the maker and its key page): its plan's name where every option of
 * Claude Code's and Codex's at that key page is the same plan ("Z.AI Coding Plan"), else the maker's name. Used where
 * providers are listed first (Settings › Providers), so that a plan's keys never merge with the same maker's
 * pay-as-you-go provider of another agent under one bare name.
 */
export function groupName(makerId, groupId) {
  const page = String(groupId || '').split(' ')[1] || '';
  const maker = makersOf('claude').find(item => item.id === makerId) || makersOf('codex').find(item => item.id === makerId);
  if (!maker) return null;
  const labels = [...new Set([...makersOf('claude'), ...makersOf('codex')].filter(item => item.id === makerId)
    .flatMap(item => item.options).filter(option => option.keyPage === page).map(option => option.label))];
  return (labels.length === 1 && planName(maker.name, labels[0])) || maker.name;
}

/** Settings' search words for a provider row: each maker's name. */
export const makerWords = agent => makersOf(agent).map(maker => maker.name).join(' ');

/** The catalogue maker at a Claude Code address, as the engine reads one (`provider-catalogue.ts` `matchAddress`). */
const bare = text => String(text || '').trim().replace(/\/+$/, '');
const escaped = part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const addressPattern = template => new RegExp(['^', ...bare(template).split(/(\{\w+\})/).map(part => (/^\{\w+\}$/.test(part) ? '[A-Za-z0-9-]+' : escaped(part))), '$'].join(''));
function makerAt(address) {
  return makersOf('claude').find(maker => maker.options.some(option => option.address && addressPattern(option.address).test(bare(address)))) || null;
}
/**
 * Where a turn ran (its record's `ranOn`, `log-derive.ts` `providerOf`) in the words Settings › Agents' provider row uses
 * for that provider, as the engine's notices say it (`provider-catalogue.ts` `providerName`): a maker's name, Amazon Bedrock,
 * Google Vertex AI or a gateway's host. Null for the CLI's own (Claude Code's account, Codex's configured default), which
 * a project's or a managed settings file, or the person's own Codex provider, may send elsewhere, so it is named nowhere;
 * undefined for a record written before the field existed, which does not say.
 */
export function providerWords(agent, ranOn) {
  if (ranOn === undefined) return undefined;
  if (ranOn === null) return null;
  if (agent === 'codex') return makersOf('codex').find(maker => maker.options.some(option => option.provider === ranOn))?.name || ranOn;
  if (agent !== 'claude') return undefined;
  let kind = null;
  let address = null;
  try { [kind, address] = JSON.parse(ranOn); } catch { return undefined; }
  if (kind === 'bedrock') return 'Amazon Bedrock';
  if (kind === 'vertex') return 'Google Vertex AI';
  const maker = makerAt(address);
  if (maker) return maker.name;
  try { return new URL(address).host; } catch { return address || undefined; }
}

/**
 * Told once a provider is saved, added or removed (on `connection`'s machine where one is named), so that the model menu
 * reads that agent's models again
 * (`model-picker.js`: a maker added to Codex lists its models under its name), and each composer's "Default (…)" says
 * the model the CLI now starts with, as Settings tells a new start mode (`cli-permissions`, the answer of
 * `GET /api/integrations?kind=permissions` whole); and the agent's heading says what it runs on now, not the provider it
 * ran on (`poly.usage.refresh`, its `runsOn`).
 */
export function providerSaved(agent, connection = null) {
  shell.emit('provider', { agent, connection });
  poly.usage.refresh(agent, connection);
  poly.get(`/api/integrations?kind=permissions&agent=${agent}${connection ? `&connection=${encodeURIComponent(connection)}` : ''}`).then(answer => shell.emit('cli-permissions', {
    agent, connection, mode: answer?.mode ?? null, label: answer?.label ?? null, defaultModel: answer?.defaultModel ?? null,
    defaultEffort: answer?.defaultEffort ?? null, modelEfforts: answer?.modelEfforts && typeof answer.modelEfforts === 'object' ? answer.modelEfforts : null,
  }), () => {});
}

/** A provider's several keys as the engine keeps them (`GET /api/provider-keys`, `src/final-machines/keys.ts`), on
 *  `connection`'s machine where one is named: each provider's id, and each key's id, name and state, never a key. */
export const readKeys = (connection = null) => poly.get(`/api/provider-keys${connection ? `?connection=${encodeURIComponent(connection)}` : ''}`);
/** Whose keys a maker's plan takes (`provider-catalogue.ts` `keyGroup`, the same rule): the maker and its key page, so
 *  Claude Code's and Codex's entries for a maker share them where both pages link the same key page; and for a plan whose
 *  address holds fields the person fills (`fields`), that address filled in, as Claude Code's own gateway's are its
 *  address's (`gatewayGroup`). An address trimmed, its trailing slashes cut (`bare`), as the engine compares it. */
const fill = (address, values) => String(address || '').replace(/\{(\w+)\}/g, (_, id) => values[id] ?? '');
export const keyGroup = (makerId, option, fields = {}) => (option.ask?.length ? `${makerId} ${option.keyPage} ${bare(fill(option.address, fields))}` : `${makerId} ${option.keyPage}`);
export const gatewayGroup = address => `claude-gateway ${bare(address)}`;
/** Makers whose keys Poly keeps and no CLI is set to, named as such in the picker list. */
export const keptIdle = (rows, makerId) => (rows || []).some(group => group.maker === makerId && group.keys.some(key => !key.id.startsWith('held:'))
  && group.keys.every(key => !key.inUse.length));
export const makerLabel = (maker, rows) => (keptIdle(rows, maker.id) ? `${maker.name} (keys saved)` : maker.name);

/**
 * Where a provider's dialog asks for its API key. With no key yet, shows a single input field. With one or more keys,
 * shows a "Keys" list: a 32 px row per key with its name, muted state at the right, and a row menu (Rename, Move up,
 * Move down, Use now, Remove). Rename edits in place (saved on Return or blur, Esc restores the previous name); Remove
 * confirms inline ("Remove Key 2?" with Cancel and Remove); "Add key" reveals the input field in place, with a muted
 * hint on key order. Rows can be reordered by dragging or via Move up / Move down. Every action except adding is sent
 * to the engine immediately and redrawn from its response; a newly typed key is added by the dialog's Save button.
 * `keys`: `{ rows, error }`. `input`: the key field; `label` and `link` ("Get a key") sit above the field or list,
 * `under` beneath it; `last(key, group)`: removes the last key used by this CLI, returning whether it succeeded, or
 * null if removing the last key is disallowed (for Claude Code, choose another provider first).
 */
export function keysField(agent, { connection = null, input, label = 'API key', link = null, under = null, last = null, keys: read = null }) {
  const node = el('div', { class: 'provider-keys' });
  const title = el('span', { class: 'provider-key-head' });
  // Shown only when there is an order to speak of (two keys or more).
  const lineUnder = el('p', { class: 'setting-hint provider-keys-order' }, 'When the key in use runs out, the next in this order takes over.');
  // The keys as read for the dialog (`read`: `{ rows, error }`), then as each act's answer gives them.
  let rows = read?.rows || [];
  let failed = read?.error || null;
  let group = null;
  let adding = false;
  let renaming = null;
  // The name typed for the key being renamed, kept in its field while the rename is saved.
  let typedName = null;
  let removing = null;
  let busy = false;
  let dragged = null;
  // While the list is drawn again: a rename field taken out of the page then blurs, and that blur saves nothing (a draw
  // inside a draw would leave the list without its heading).
  let drawing = false;
  // The provider whose list was drawn last, whose scroll a draw keeps.
  let drawnFor = null;
  // Every key of the provider, kept or held by either CLI: a Save with nothing typed picks the first usable key, so what
  // it takes stays visible.
  const keys = () => rows.find(item => item.id === group)?.keys || [];
  const listed = () => Boolean(group) && keys().length > 0;
  const other = agent === 'claude' ? 'codex' : 'claude';
  const otherName = agent === 'claude' ? 'Codex' : 'Claude Code';
  const words = key => [key.inUse.includes(agent) ? 'In use' : '', key.out === 'limit' ? 'Ran out' : key.out === 'refused' ? 'Refused' : ''].filter(Boolean).join(' · ');
  // Focus back on the row's ⋯, as a menu sends it back to its button (`hand.js` `menu`); its row gone, on Add key. Only
  // where focus was lost to the page or stayed in the list: never taken from where the person put it.
  function refocus(id) {
    const at = document.activeElement;
    if (at && at !== document.body && at.isConnected && !node.contains(at)) return;
    const row = id ? [...node.querySelectorAll('.provider-key')].find(item => item.dataset.id === id) : null;
    const target = row?.querySelector('.provider-key-more') || node.querySelector('.provider-key-add');
    target?.focus({ preventScroll: true });
    // In a scrollable list, bring the newly focused row into view just as tabbing to it does.
    target?.scrollIntoView({ block: 'nearest' });
  }
  async function act(body, back = true) {
    busy = true;
    draw();
    try {
      rows = await poly.post(`/api/provider-keys${connection ? `?connection=${encodeURIComponent(connection)}` : ''}`, { group, ...body });
      failed = null;
      if ((agent === 'codex' || agent === 'claude') && (body.action === 'use' || body.action === 'remove')) {
        providerSaved(agent, connection);
      }
    } catch (error) { failed = error.message; }
    busy = false;
    renaming = null;
    typedName = null;
    removing = null;
    draw();
    if (back) refocus(body.id);
  }
  function menuFor(key, at, all, button) {
    const mine = all.some(each => each.inUse.includes(agent));
    const lastOne = all.length === 1;
    const end = lastOne && key.inUse.includes(agent) ? last?.(key, group) ?? null : null;
    const removeOff = lastOne && (key.inUse.includes(agent) ? !end : key.inUse.includes(other));
    poly.ui.menu(button, [
      { label: 'Rename', run: () => { renaming = key.id; draw(); } },
      { label: 'Move up', disabled: at === 0, run: () => act({ action: 'move', id: key.id, to: at - 1 }) },
      { label: 'Move down', disabled: at === all.length - 1, run: () => act({ action: 'move', id: key.id, to: at + 1 }) },
      { label: 'Use now', disabled: !mine || key.inUse.includes(agent), title: !mine ? 'Save this provider first' : null, run: () => act({ action: 'use', id: key.id, cli: agent }) },
      '-',
      { label: 'Remove', danger: true, disabled: removeOff,
        title: removeOff ? (key.inUse.includes(agent) ? 'Choose another provider first' : `Used by ${otherName}`) : null,
        // The last key this CLI uses goes with the provider, asked as its Remove asks today (`last`); any other in the row.
        run: () => { if (end) removeLast(end); else { removing = key.id; draw(); } } },
    ]);
  }
  async function removeLast(run) {
    busy = true;
    draw();
    const gone = await run().catch(error => { failed = error.message; return false; });
    busy = false;
    if (!gone) draw();
  }
  function rowOf(key, at, all) {
    if (removing === key.id) {
      const back = () => { removing = null; draw(); refocus(key.id); };
      const cancel = el('button', { type: 'button', class: 'btn btn-small', onclick: back }, 'Cancel');
      queueMicrotask(() => cancel.focus());
      const asking = el('li', { class: 'provider-key provider-key-asking' },
        el('span', { class: 'provider-key-name', role: 'alert', title: `Remove ${key.name}?` }, `Remove ${key.name}?`), cancel,
        el('button', { type: 'button', class: 'btn btn-small btn-danger', disabled: busy, onclick: () => act({ action: 'remove', id: key.id }) }, 'Remove'));
      // Esc cancels the inline confirmation without propagating to close the dialog (`hand.js` `dialog`).
      asking.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); back(); } });
      return asking;
    }
    const name = renaming === key.id
      ? el('input', { class: 'input provider-key-rename', value: typedName ?? key.name, maxlength: '60', 'aria-label': 'Key name', autocomplete: 'off', spellcheck: 'false', disabled: busy })
      : el('span', { class: 'provider-key-name', title: key.name }, key.name);
    if (renaming === key.id) {
      let done = false;
      // Return saves and Esc cancels, focus back on the row's ⋯; leaving the field saves, focus left where it went.
      const save = back => {
        if (done || busy) return;
        done = true;
        const value = name.value.trim();
        if (!value || value === key.name) { renaming = null; draw(); if (back) refocus(key.id); return; }
        typedName = value;
        act({ action: 'rename', id: key.id, name: value }, back);
      };
      name.addEventListener('keydown', event => {
        if (event.key === 'Enter') { event.preventDefault(); save(true); }
        if (event.key === 'Escape') { event.preventDefault(); done = true; renaming = null; draw(); refocus(key.id); }
      });
      name.addEventListener('blur', () => { if (!drawing) save(false); });
      if (!busy) queueMicrotask(() => { name.focus(); name.select(); });
    }
    const more = el('button', { type: 'button', class: 'icon-btn provider-key-more', title: 'More', 'aria-label': `${key.name} options`, 'aria-haspopup': 'menu', disabled: busy,
      onclick: () => menuFor(key, at, all, more) }, icon('more'));
    const row = el('li', { class: 'provider-key', draggable: renaming === key.id || busy ? 'false' : 'true', 'data-id': key.id },
      name, el('span', { class: 'provider-key-state' }, words(key)), more);
    return row;
  }
  // Drop indicator line between rows, matching the sidebar's drag indicator (`sidebar.js`).
  function landing(list, event) {
    const rowsNow = [...list.querySelectorAll('.provider-key')];
    const at = rowsNow.findIndex(row => event.clientY < row.getBoundingClientRect().top + row.getBoundingClientRect().height / 2);
    return at < 0 ? rowsNow.length : at;
  }
  function draw() {
    drawing = true;
    try { paint(); } finally { drawing = false; }
  }
  function paint() {
    const all = keys();
    if (!listed()) {
      title.replaceChildren(el('label', { for: input.id }, label), link || '');
      input.setAttribute('aria-label', label);
      node.replaceChildren(el('div', { class: 'field' }, title, input), ...(failed ? [el('p', { class: 'setting-error' }, failed)] : []), ...(under ? [under] : []));
      return;
    }
    title.replaceChildren(el('span', { id: `provider-keys-${agent}` }, 'Keys'), link || '');
    const list = el('ul', { class: 'provider-key-list', 'aria-labelledby': `provider-keys-${agent}` }, ...all.map((key, at) => rowOf(key, at, all)));
    list.addEventListener('dragstart', event => {
      const row = event.target.closest?.('.provider-key');
      if (!row) return;
      dragged = row.dataset.id;
      event.dataTransfer.setData('text/plain', row.querySelector('.provider-key-name')?.textContent || '');
      event.dataTransfer.effectAllowed = 'move';
      requestAnimationFrame(() => row.classList.add('dragging'));
    });
    let line = null;
    // `dragenter` mirrors `dragover`: WebKit decides drop eligibility from `dragenter` alone (`sidebar.js`).
    for (const type of ['dragenter', 'dragover']) list.addEventListener(type, event => {
      if (!dragged) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      const at = landing(list, event);
      line ||= el('li', { class: 'provider-key-drop', 'aria-hidden': 'true' });
      const before = list.querySelectorAll('.provider-key')[at] || null;
      if (line.nextSibling !== before || !line.isConnected) list.insertBefore(line, before);
    });
    list.addEventListener('dragleave', event => { if (!list.contains(event.relatedTarget)) line?.remove(); });
    list.addEventListener('drop', event => {
      if (!dragged) return;
      event.preventDefault();
      const from = all.findIndex(key => key.id === dragged);
      let to = landing(list, event);
      if (to > from) to -= 1;
      const id = dragged;
      dragged = null;
      line?.remove();
      if (from >= 0 && to !== from) act({ action: 'move', id, to }, false);
      else draw();
    });
    list.addEventListener('dragend', () => { dragged = null; line?.remove(); for (const row of list.querySelectorAll('.dragging')) row.classList.remove('dragging'); });
    input.setAttribute('aria-label', 'New API key');
    input.placeholder = '';
    const add = adding ? input : el('button', { type: 'button', class: 'provider-key-add', onclick: () => { adding = true; draw(); input.focus(); } }, icon('plus'), 'Add key');
    // Preserve scroll position when redrawing the list after an action (`pages.css`).
    const before = node.querySelector('.provider-key-list');
    const top = before && drawnFor === group ? before.scrollTop : 0;
    node.replaceChildren(el('div', { class: 'field' }, title, list, add), ...(failed ? [el('p', { class: 'setting-error' }, failed)] : []), ...(all.length > 1 ? [lineUnder] : []), ...(under ? [under] : []));
    list.scrollTop = top;
    drawnFor = group;
  }
  return {
    node,
    /** The provider whose keys are shown (`id`, its `keyGroup`). */
    show(id) {
      if (id !== group) { renaming = null; removing = null; }
      group = id;
      // A key typed stays in sight: what Save sends is never out of view.
      adding = Boolean(input.value);
      draw();
    },
    listed,
  };
}

/** The disclosure line under a provider's key field when "Get a key" is a referral link (`provider-catalogue.json`
 *  `earns`), explaining any benefit the link gives the user. */
export function referralLine(maker) {
  const referral = maker?.referral;
  if (!referral?.link) return null;
  const gives = String(referral.gives || '').trim().replace(/[.\s]+$/, '');
  return gives ? `Poly’s referral link: ${gives}. Poly earns when you sign up through it.` : 'Poly’s referral link. Poly earns when you sign up through it.';
}

/**
 * What a maker asks in a provider dialog: its plan where it has more than one, each field its page leaves to the person,
 * and its key with the link to its own key page, or the keys Poly keeps for it (`keysField`). `current`: what is saved, one
 * or a list (`named`, whether a key is saved for it, and for Codex its table's `id`), so that a key left empty keeps it.
 * Where Codex holds another plan of the maker under the provider id the chosen plan saves under (Kimi's plans share one),
 * one line says that Save replaces it. `show(id)` shows the maker's fields, or none; `choice()` is what Save sends;
 * `option()` the plan chosen; `changed` is told at each change of plan. `keys`: the keys as read for the dialog's machine
 * (`connection`), `{ rows, error }`; `last(key)`: Remove of the last key where this CLI uses it (`keysField`).
 */
export function makerFields(agent, current = null, changed = () => {}, { connection = null, keys = null, last = null } = {}) {
  const saved = [current].flat().filter(item => item?.named);
  const savedFor = (makerId, optionId = null) => saved.find(item => item.named.maker === makerId && (!optionId || item.named.option === optionId)) || null;
  const node = el('div', { class: 'provider-fields', hidden: true });
  let maker = null;
  let plan = null;
  const asked = new Map();
  const keyInput = el('input', { class: 'input', type: 'password', id: `provider-key-${agent}`, autocomplete: 'off', spellcheck: 'false', 'aria-label': 'API key' });
  const link = el('a', { class: 'settings-link', href: '#' }, 'Get a key');
  const referral = el('p', { class: 'setting-hint provider-referral', hidden: true });
  const keyBox = keysField(agent, { connection, input: keyInput, link, under: referral, last, keys });
  // Under the Plan select, inside its field, as a field's hint sits.
  const replaces = el('span', { class: 'setting-hint', hidden: true });
  const option = () => maker?.options.find(item => item.id === plan?.value) || maker?.options[0] || null;
  // An empty key field keeps the saved key where the engine preserves it (`permissions.ts` `planClaudeProvider`): the
  // saved plan, or for Claude Code another plan of the same provider sharing the same endpoint and key variable (such
  // as Kimi Code's 256K and 1M plans), so the field reflects that a key is already saved there too.
  const typed = () => Object.fromEntries([...asked].map(([id, row]) => [id, row.input.value.trim()]));
  const keyKept = chosen => {
    const was = savedFor(maker?.id);
    if (!was?.saved || !chosen) return false;
    if (was.named.option === chosen.id) return true;
    const before = agent === 'claude' ? maker.options.find(item => item.id === was.named.option) : null;
    return Boolean(before?.address) && before.keyIn === chosen.keyIn && fill(before.address, was.named.fields || {}) === fill(chosen.address, typed());
  };
  const hint = () => { keyInput.placeholder = !keyBox.listed() && keyKept(option()) ? 'Saved · type to replace' : ''; };
  // Show the keys for the address currently filled into the plan's fields, matching the gateway dialog.
  const keysAt = () => {
    const chosen = option();
    if (chosen) keyBox.show(keyGroup(maker.id, chosen, typed()));
    hint();
  };
  const draw = () => {
    const chosen = option();
    // Provider's own key page, or referral link when the catalogue provides one (disclosed in the line underneath).
    link.href = maker?.referral?.link || chosen?.keyPage || '#';
    const said = referralLine(maker);
    referral.textContent = said || '';
    referral.hidden = !said;
    keysAt();
    for (const [id, row] of asked) row.hidden = !chosen?.ask.some(field => field.id === id);
    const other = agent === 'codex' && chosen ? saved.find(item => item.named.maker === maker.id && item.id === chosen.provider && item.named.option !== chosen.id) : null;
    const label = other?.named.optionLabel || '';
    replaces.textContent = other ? `Replaces your ${maker.name} ${label}${/\bplan\b/i.test(label) ? '' : ' plan'}` : '';
    replaces.hidden = !other;
    changed();
  };
  function show(id) {
    maker = makersOf(agent).find(item => item.id === id) || null;
    node.hidden = !maker;
    node.replaceChildren();
    asked.clear();
    if (!maker) return;
    plan = null;
    if (maker.options.length > 1) {
      const planBox = menuSelect(maker.options.map(item => [item.id, item.label]), savedFor(maker.id)?.named.option || maker.options[0].id, draw, 'Plan');
      plan = planBox.control;
      node.append(el('label', { class: 'field' }, 'Plan', planBox, replaces));
    }
    for (const field of new Map(maker.options.flatMap(item => item.ask).map(field => [field.id, field])).values()) {
      const input = el('input', { class: 'input', autocomplete: 'off', spellcheck: 'false', 'aria-label': field.label,
        value: savedFor(maker.id)?.named.fields?.[field.id] || '' });
      input.addEventListener('input', keysAt);
      const row = el('label', { class: 'field' }, field.label, input);
      row.input = input;
      asked.set(field.id, row);
      node.append(row);
    }
    keyInput.value = '';
    node.append(keyBox.node);
    draw();
  }
  function choice() {
    const chosen = option();
    const fields = Object.fromEntries(chosen.ask.map(field => [field.id, asked.get(field.id).input.value.trim()]));
    return { maker: maker.id, option: chosen.id, key: keyInput.value, fields };
  }
  return { node, show, choice, option, focus: () => (asked.size ? [...asked.values()].find(row => !row.hidden)?.input : keyInput)?.focus() };
}

// ---- A terminal in a window, for an agent's own interactive sign-in --------------------------------------------------
// A small terminal in a window over Settings, for an agent's own interactive sign-in (its `auth login`, a provider's
// OAuth or device code, its own setup questions): the agent's command runs in one of Poly's shells (`src/terminal.ts`,
// node-pty), drawn with the same xterm.js the terminal tabs use (`terminals.js`), so the whole flow is the agent's own
// and Settings stays where it was, as Zed and the Codex app hand a CLI's login to a terminal. The shell belongs to the
// chat on screen, else to one made for it, which goes with the shell when it was made only for this (`Terminals.close`'s
// `removeChat`). Done ends the shell; the caller then reads the agent's lists again.

const encoded = encodeURIComponent;
let library = null;
// xterm.js and its fit addon, loaded once; its stylesheet as `terminals.js` loads it, and its <style> elements given the
// page's nonce, which `terminals.js` also does where it has loaded first.
function load() {
  if (library) return library;
  const nonce = poly.nonce;
  if (nonce && !document.createElement.polyNonce) {
    const create = document.createElement.bind(document);
    document.createElement = Object.assign((tag, options) => {
      const element = create(tag, options);
      if (String(tag).toLowerCase() === 'style') element.nonce = nonce;
      return element;
    }, { polyNonce: true });
  }
  if (!document.querySelector('link[data-xterm]')) {
    const sheet = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: 'vendor/xterm/xterm.css' });
    sheet.dataset.xterm = '';
    document.head.append(sheet);
  }
  library = Promise.all([import('../vendor/xterm/xterm.mjs'), import('../vendor/xterm/addon-fit.mjs')])
    .then(([xterm, fit]) => ({ Terminal: xterm.Terminal, FitAddon: fit.FitAddon }));
  library.catch(() => { library = null; });
  return library;
}
const colour = token => {
  const probe = el('span', { hidden: true });
  document.body.append(probe);
  probe.style.setProperty('color', `var(${token})`);
  const value = getComputedStyle(probe).color;
  probe.remove();
  return value;
};

/** Whether a host-level terminal can open for Settings now: always locally, or on any connected remote host. */
export const terminalHere = (host = '') => (!host || (poly.state.connections || []).some(item => item.id === host && item.state === 'connected'));

/**
 * Runs `command` in an ephemeral host-level terminal window titled `title`, `words` said above it and `under` below it,
 * on `host` ('' for this Mac, or a connected SSH host id). Resolves once the person closes it (Done), ending the shell.
 */
export async function terminalDialog({ title, command, words = '', under = '', host = '' }) {
  if (!terminalHere(host)) throw new Error(host ? 'That remote host is not connected.' : 'Terminal is unavailable.');
  const xterm = await load();
  const container = el('div', { class: 'settings-terminal' });
  const status = el('p', { class: 'setting-hint settings-terminal-state', role: 'status' });
  const term = new xterm.Terminal({
    fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--mono').trim() || 'ui-monospace, "SF Mono", Menlo, monospace',
    fontSize: 13, cursorBlink: true, convertEol: false, scrollback: 2000,
    theme: { background: colour('--bg'), foreground: colour('--syntax-text'), cursor: colour('--syntax-text'), selectionBackground: colour('--selection') },
  });
  const fit = new xterm.FitAddon();
  term.loadAddon(fit);
  let info = null;
  let base = 0;
  let ready = false;
  let closed = false;
  let syncing = false;
  const early = [];
  const offOutput = poly.on('terminal', event => {
    if (closed || typeof event?.data !== 'string') return;
    if (!ready || !info) { early.push(event); return; }
    if (event.id !== info.id) return;
    const skip = base - event.seq;
    if (skip < event.data.length) term.write(skip > 0 ? event.data.slice(skip) : event.data);
  });
  const resync = async () => {
    if (closed || !info || syncing) return;
    syncing = true;
    try {
      const shot = await poly.get(`/api/terminals/${encoded(info.id)}`);
      if (closed) return;
      term.reset();
      term.write(shot.data || '');
      base = shot.seq || 0;
    } catch { /* Handled if user writes or closes. */ }
    finally { syncing = false; }
  };
  const offReset = poly.on('terminal-reset', event => {
    if (!closed && info && event?.id === info.id) void resync();
  });
  const offConn = host ? poly.on('connection', event => {
    if (closed || event?.status?.id !== host) return;
    if (event.status.state !== 'connected') status.textContent = 'Connection lost. Choose Done and try again once reconnected.';
  }) : null;
  // The shell's end said under it: the agent's command finished, its words left above.
  const offList = poly.on('terminals', event => {
    if (closed || !info || event?.chat !== info.chat) return;
    poly.get(`/api/terminals/${encoded(info.id)}`).then(snap => {
      if (closed) return;
      const now = snap?.info;
      if (now && now.exited !== null && now.exited !== undefined) status.textContent = now.exited === 0 ? 'Finished. Choose Done.' : `Ended with status ${now.exited}. Choose Done.`;
    }, () => {});
  });
  let queue = '';
  let sending = false;
  const send = async () => {
    if (closed || sending || !queue || !info) return;
    sending = true;
    const data = queue;
    queue = '';
    try { await poly.post(`/api/terminals/${encoded(info.id)}/write`, { data }); } catch (error) { if (!closed) status.textContent = error.message; }
    finally { sending = false; if (queue && !closed) send(); }
  };
  term.onData(data => { queue += data; send(); });
  term.onResize(({ cols, rows }) => { if (!closed && info) poly.post(`/api/terminals/${encoded(info.id)}/resize`, { cols, rows }).catch(() => {}); });
  const start = async () => {
    if (closed) return;
    term.open(container);
    fit.fit();
    try {
      const target = host ? `/api/terminals?connection=${encoded(host)}` : '/api/terminals';
      const payload = { cols: term.cols, rows: term.rows, command, title, ...(host ? {} : { shell: poly.store.get('terminal-shell', '') }) };
      const opened = await poly.post(target, payload);
      if (closed) {
        if (opened?.id) poly.post(`/api/terminals/${encoded(opened.id)}/close`, {}).catch(() => {});
        return;
      }
      info = opened;
      const shot = await poly.get(`/api/terminals/${encoded(info.id)}`);
      if (closed) return;
      term.write(shot.data || '');
      base = shot.seq || 0;
      ready = true;
      for (const event of early.splice(0)) if (event.id === info.id && event.seq + event.data.length > base) term.write(event.data.slice(Math.max(0, base - event.seq)));
      term.focus();
    } catch (error) { if (!closed) status.textContent = error.message; }
  };
  const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => { if (!closed) try { fit.fit(); } catch { /* Closing. */ } }) : null;
  observer?.observe(container);
  try {
    await shell.dialog({
      title, className: 'dialog-wide settings-dialog settings-terminal-dialog', submit: 'Done', cancel: null,
      body: [words ? el('p', { class: 'setting-hint' }, words) : null, container, status, under ? el('p', { class: 'setting-hint' }, under) : null].filter(Boolean),
      onOpen: () => { requestAnimationFrame(start); },
    });
  } finally {
    closed = true;
    observer?.disconnect();
    offOutput?.();
    offReset?.();
    offConn?.();
    offList?.();
    if (info) await poly.post(`/api/terminals/${encoded(info.id)}/close`, {}).catch(() => {});
    term.dispose();
  }
}
