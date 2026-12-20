// Pins for agent switch: the one set of words every surface uses for them (Trace View's menu, floating bar and ⌘K, the
// message box's chip and its list, the toasts, the Brief tab), pinning and unpinning with their toasts, and the chip with
// its list under a chat's message box (`composer.js`; a side chat's footer, `side.js`). Loaded only for a chat that has
// pins, or by Trace View where pins are made; its sheet, `pins.css`, only once a chip or the Brief's pins are drawn.
// Everything shown comes from the chat's own state (`ChatState.briefPins`, `pinState`, `pinsSent`; `BriefPin.fits` from
// the count the note itself makes, `src/brief.ts`): opening the list reads nothing.

export const MAX_PINS = 24;
export const PIN_BYTES = 2000;
const pinsN = k => `${k} ${k === 1 ? 'pin' : 'pins'}`;
const QUIET = 'They go with the next agent switch or new session.';
export const PIN = {
  action: 'Pin for agent switch',
  unpin: 'Unpin',
  limit24: `${MAX_PINS} pinned: unpin one to pin more`,
  over2k: 'Over 2 KB: shorten selection',
  wontFitRow: 'Won’t fit in a switch (16 KB)',
  wontFit: k => `${pinsN(k)} won’t fit in a switch (16 KB)`,
  pinned: 'Pinned for agent switch',
  pinnedOut: k => `Pinned, but ${pinsN(k)} won’t fit in a switch (16 KB)`,
  unpinned: 'Unpinned',
  undo: 'Undo',
  openBrief: 'Open Brief',
  quiet: QUIET,
  count: n => `${n} pinned for agent switch`,
  head: 'Pinned for agent switch',
  of24: n => `${n} of ${MAX_PINS}`,
  limitsTip: 'Up to 2 KB each. A switch carries up to 16 KB of pinned text.',
  // The chip and the list's line, by what the next message carries (`ChatState.pinState`).
  going: (n, agent) => `${n} pinned go to ${agent}`,
  edited: (n, agent) => `${n} pinned · edited note goes to ${agent}`,
  outTail: k => ` · ${k} won’t fit`,
  goingTip: agent => `${agent} gets these with your next message.`,
  editedTip: agent => `${agent} gets your edited note as you wrote it: pins added since aren’t in it, and pins you removed are still in it. Reset it in Brief.`,
  sent: agent => `Last sent to ${agent}. They stay pinned. ${QUIET}`,
  jump: 'Jump to this excerpt in the chat',
};

// Who said it and when, as a row shows it: "You · 7:35 PM", "From <chat> · …" for a peer chat's message, else the agent.
// A pin made before its source was kept with it names its role, as the Brief tab did.
const ROLE = { assistant: 'Reply', step: 'Step' };
export function pinFrom(view, pin) {
  const who = pin.sourceFrom ? `From ${pin.sourceFrom}`
    : pin.role === 'user' ? 'You'
      : pin.sourceAgent ? view.agentName(pin.sourceAgent) : ROLE[pin.role] || 'Excerpt';
  const at = view.poly.ui.time(pin.sourceAt || pin.at);
  return at ? `${who} · ${at}` : who;
}

// How many pins the next note leaves out (16 KB in all).
export const outOf = pins => (Array.isArray(pins) ? pins.filter(pin => pin?.fits === false).length : 0);

// The sheet, once.
export function loadPinsSheet() {
  if (document.getElementById('pins-style')) return;
  document.head.append(Object.assign(document.createElement('link'), { id: 'pins-style', rel: 'stylesheet', href: './final-compose/pins.css' }));
}

const pinsPath = (view, chatId) => view.chatPath(chatId, 'brief-pins');
// The chat's pins as its state holds them when it is the one shown, else as the engine answers.
async function pinsNow(view, chatId) {
  const chat = view.chat?.();
  if (chat?.id === chatId) return Array.isArray(chat.briefPins) ? chat.briefPins : [];
  return view.poly.get(pinsPath(view, chatId));
}

// Pins an excerpt, then says so: "Pinned for agent switch", or, whenever the pins the next switch leaves out grew (this
// pin, or an earlier one it pushed out of the 16 KB), "Pinned, but N pins won’t fit…"; both with Undo and Open Brief.
// `brief: false` leaves out Open Brief where the Brief tab shows another chat's note (a side chat); `undo: true` (the
// Undo of an Unpin) says nothing unless what fits changed. Answers the pin, or null where it could not be made.
export async function pinWithToast(view, chatId, { recordSeq, quote, role, parent = false }, { brief = true, undo = false } = {}) {
  const { poly } = view;
  let before = null;
  try { before = outOf(await pinsNow(view, chatId)); } catch { before = null; }
  let pin;
  try {
    pin = await poly.post(pinsPath(view, chatId), { recordSeq, quote, role, ...(parent ? { parent: true } : {}) });
  } catch (error) { view.fail(error); return null; }
  let out = 0;
  let unread = null;
  try { out = outOf(await poly.get(pinsPath(view, chatId))); } catch (error) { unread = error; }
  const rose = out > 0 && (before === null || out > before);
  if (!undo || rose) {
    const actions = [{ label: PIN.undo, run: () => poly.post(view.chatPath(chatId, 'brief-unpin'), { id: pin.id }).catch(view.fail) }];
    if (brief) actions.push({ label: PIN.openBrief, run: () => poly.brief.open({ pins: true }) });
    poly.ui.toast(rose ? PIN.pinnedOut(out) : PIN.pinned, { actions });
  }
  if (unread) view.fail(unread);
  return pin;
}

// Unpins at once, with Undo, which pins the same words again at the end (which can change what fits). Answers whether
// it was unpinned.
export async function unpinWithUndo(view, chatId, pin, { brief = true } = {}) {
  try { await view.poly.post(view.chatPath(chatId, 'brief-unpin'), { id: pin.id }); }
  catch (error) { view.fail(error); return false; }
  const again = { recordSeq: pin.recordSeq, quote: pin.quote, role: pin.role, parent: pin.parent === true };
  view.poly.ui.toast(PIN.unpinned, { action: PIN.undo, run: () => pinWithToast(view, chatId, again, { brief, undo: true }) });
  return true;
}

const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
};
const btn = (cls, text) => { const node = el('button', cls, text); node.type = 'button'; return node; };
// A sentence with the agent's name in bold, built as text (a name is never markup).
function bolded(sentence, name) {
  const at = name ? sentence.indexOf(name) : -1;
  if (at < 0) return [sentence];
  const strong = el('b', '', name);
  return [sentence.slice(0, at), strong, sentence.slice(at + name.length)].filter(part => part !== '');
}

// The chip under a message box and its list. `chat()` is the box's chat state; `place(node)` puts the chip where its
// footer wants it (it is inserted only while the chat has pins, and taken out when they are gone, so a chat without
// pins has no node of it); `changed()` is told when it comes or goes; `jump(pin, chatId)` answers how a row reaches its
// excerpt, or null where it cannot; `brief: false` leaves out Open Brief. Its words and attributes change in place: in
// WebKit a button replaced between mousedown and mouseup loses its click.
export function mountPinsChip(view, { chat, place, changed = null, jump = null, brief = true }) {
  const { poly } = view;
  const jumpOf = jump || ((pin, chatId) => (pin.parent || typeof view.revealMessage !== 'function'
    ? null : () => view.revealMessage(chatId, pin.recordSeq, pin.quote.slice(0, 60))));
  let chip = null;
  let words = null;
  let shown = false;
  let pop = null;
  let list = null;
  let openFor = null;
  let drawnKey = '';
  // Unpinned here, until the chat's state says so too.
  const gone = new Set();
  let refocus = null;

  const isOpen = () => Boolean(pop?.matches(':popover-open'));
  function facts() {
    const c = chat();
    const pins = Array.isArray(c?.briefPins) ? c.briefPins.filter(pin => !gone.has(pin.id)) : [];
    const agent = c?.selection?.agent || null;
    const name = agent ? view.agentName(agent) : '';
    const state = name && (c.pinState === 'going' || c.pinState === 'edited') ? c.pinState : 'quiet';
    const sent = state === 'quiet' && c?.pinsSent?.agent ? view.agentName(c.pinsSent.agent) : '';
    return { c, pins, name, state, sent, out: outOf(pins) };
  }

  function build() {
    chip = btn('composer-chip pins-chip');
    words = el('span', 'pins-chip-words');
    chip.append(poly.ui.icon('pin'), words);
    chip.setAttribute('aria-haspopup', 'dialog');
    chip.setAttribute('aria-expanded', 'false');
    chip.addEventListener('click', () => (isOpen() ? close(true) : open()));
  }
  function drawChip({ pins, name, state, out }) {
    const n = pins.length;
    const text = state === 'going' ? `${PIN.going(n, name)}${out ? PIN.outTail(out) : ''}`
      : state === 'edited' ? PIN.edited(n, name)
        : `${PIN.count(n)}${out ? PIN.outTail(out) : ''}`;
    const tip = [state === 'going' ? PIN.goingTip(name) : state === 'edited' ? PIN.editedTip(name) : PIN.quiet,
      out ? `${PIN.wontFit(out)}.` : ''].filter(Boolean).join('\n');
    if (words.textContent !== text) words.textContent = text;
    if (chip.title !== tip) chip.title = tip;
    chip.classList.toggle('is-going', state !== 'quiet');
    chip.classList.toggle('is-warn', state === 'quiet' && out > 0);
  }

  function update() {
    const c = chat();
    if (gone.size) {
      const ids = new Set((Array.isArray(c?.briefPins) ? c.briefPins : []).map(pin => pin.id));
      for (const id of gone) if (!ids.has(id)) gone.delete(id);
    }
    const f = facts();
    if (!c || c.archived || !f.pins.length) {
      const hadFocus = Boolean(pop?.contains(document.activeElement));
      close(false);
      if (shown) { shown = false; chip.remove(); changed?.(); }
      if (hadFocus) view.composer?.focus?.();
      return;
    }
    loadPinsSheet();
    if (!chip) build();
    drawChip(f);
    if (!shown || !chip.isConnected) { shown = true; place(chip); changed?.(); }
    if (!isOpen()) return;
    if (c.id !== openFor || !chip.getClientRects().length) close(false);
    else drawList(f, false);
  }

  // ---- The list ------------------------------------------------------------------------------------------------------
  function open() {
    const f = facts();
    if (!f.pins.length) return;
    if (!pop) {
      pop = el('div', 'picker-popover pins-pop');
      pop.setAttribute('popover', 'manual');
      pop.setAttribute('role', 'dialog');
      pop.setAttribute('aria-label', PIN.head);
      pop.tabIndex = -1;
      // Tab past its last control leaves it, as a menu is left (a toast's Undo keeps it, as a press there does).
      pop.addEventListener('focusout', event => {
        const next = event.relatedTarget;
        if (next && !pop.contains(next) && !chip.contains(next) && !next.closest?.('#toasts')) close(false);
      });
    }
    // Inside the box, so its model menu's look (`picker-popover`, `chat.css`) is its own.
    const home = chip.closest('.composer') || chip.closest('.composer-place') || document.body;
    if (pop.parentNode !== home) home.append(pop);
    openFor = f.c.id;
    drawnKey = '';
    pop.showPopover();
    chip.setAttribute('aria-expanded', 'true');
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onOutside, true);
    window.addEventListener('resize', onResize);
    drawList(f, true);
    (firstShown() || pop).focus({ preventScroll: true });
  }
  function close(back) {
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('pointerdown', onOutside, true);
    window.removeEventListener('resize', onResize);
    openFor = null;
    refocus = null;
    chip?.setAttribute('aria-expanded', 'false');
    if (!isOpen()) return;
    pop.hidePopover();
    if (back && chip.isConnected) chip.focus({ preventScroll: true });
  }
  // Its Esc is its own: never the page's, which denies an approval or stops a turn.
  function onKey(event) {
    // Taken out of the page with its tab while open: let go, and leave the key to the page.
    if (!isOpen()) { close(false); return; }
    if (event.key !== 'Escape' || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey || event.isComposing || event.defaultPrevented) return;
    event.preventDefault();
    event.stopPropagation();
    close(true);
  }
  // A press outside closes it; the toasts' Undo keeps it open, to show the pin back.
  function onOutside(event) {
    const at = event.target;
    if (isOpen() && (pop.contains(at) || chip.contains(at) || at?.closest?.('#toasts'))) return;
    close(false);
  }
  function onResize() { if (isOpen()) position(null); }

  function firstShown() {
    const top = list ? list.getBoundingClientRect().top : 0;
    const rows = list ? [...list.children] : [];
    const row = rows.find(item => item.getBoundingClientRect().bottom > top + 4) || rows[0];
    return row?.querySelector('button');
  }
  // The control in hand, kept across a redraw by its pin and kind.
  function focusSpot() {
    const at = document.activeElement;
    if (!pop?.contains(at) || at === pop) return null;
    const row = at.closest('.pins-row');
    if (row) return { id: row.dataset.pin, unpin: at.classList.contains('pins-unpin'), index: [...list.children].indexOf(row) };
    return { foot: true };
  }
  function restoreFocus(spot) {
    if (!spot) return;
    if (spot.foot) { pop.querySelector('.pins-foot button')?.focus({ preventScroll: true }); return; }
    const rows = [...list.children];
    const row = rows.find(item => item.dataset.pin === spot.id) || rows[Math.min(spot.index, rows.length - 1)];
    const target = row && (spot.unpin ? row.querySelector('.pins-unpin') : row.querySelector('.pins-body')) || row?.querySelector('button');
    (target || pop.querySelector('.pins-foot button') || pop).focus({ preventScroll: true });
  }

  function drawList(f, first) {
    const { c, pins, name, state, sent, out } = f;
    const key = JSON.stringify([c.id, state, name, sent, pins.map(pin => [pin.id, pin.fits, pin.quote, pin.role, pin.at, pin.sourceAgent, pin.sourceAt, pin.sourceFrom, pin.parent])]);
    if (!first && key === drawnKey) { position(null); return; }
    drawnKey = key;
    const spot = refocus || focusSpot();
    refocus = null;
    const scrolled = list && !first ? list.scrollTop : 0;
    const head = el('div', 'pins-head');
    head.append(el('h3', 'pins-title', PIN.head));
    if (pins.length < MAX_PINS) {
      const count = el('span', 'pins-count', PIN.of24(pins.length));
      count.title = PIN.limitsTip;
      head.append(count);
    }
    const line = el('p', 'pins-state');
    line.append(...(state === 'going' ? bolded(PIN.goingTip(name), name)
      : state === 'edited' ? bolded(PIN.editedTip(name), name)
        : sent ? bolded(PIN.sent(sent), sent) : [PIN.quiet]));
    const notices = [];
    if (pins.length >= MAX_PINS) notices.push(el('p', 'pins-limit', PIN.limit24));
    if (out) notices.push(el('p', 'pins-limit', PIN.wontFit(out)));
    list = el('ul', 'pins-list');
    for (const pin of pins) list.append(row(pin, c.id));
    const parts = [head, line, ...notices, list];
    if (brief) {
      const foot = el('div', 'pins-foot');
      const go = btn('link-btn', PIN.openBrief);
      go.addEventListener('click', () => { close(false); poly.brief.open({ pins: true }); });
      foot.append(go);
      parts.push(foot);
    }
    pop.replaceChildren(...parts);
    position(first ? 'open' : scrolled);
    restoreFocus(spot);
  }
  function row(pin, chatId) {
    const item = el('li', `pins-row${pin.fits === false ? ' is-out' : ''}`);
    item.dataset.pin = pin.id;
    const go = jumpOf(pin, chatId);
    const body = go ? btn('pins-body') : el('div', 'pins-body');
    body.title = go ? `${PIN.jump}\n\n${pin.quote}` : pin.quote;
    body.append(el('span', 'pins-badge', pinFrom(view, pin)), el('span', 'pins-quote', pin.quote.replace(/\s+/g, ' ').trim()));
    if (pin.fits === false) body.append(el('span', 'pins-out', PIN.wontFitRow));
    if (go) body.addEventListener('click', () => { close(false); go(); });
    const unpin = btn('icon-btn pins-unpin');
    unpin.append(poly.ui.icon('close'));
    unpin.title = PIN.unpin;
    unpin.setAttribute('aria-label', PIN.unpin);
    let busy = false;
    unpin.addEventListener('click', async () => {
      if (busy) return;
      busy = true;
      const index = [...list.children].indexOf(item);
      const done = await unpinWithUndo(view, chatId, pin, { brief });
      busy = false;
      if (!done) return;
      gone.add(pin.id);
      // Focus stays in the list: on the Unpin of the row that takes this one's place.
      if (pop.contains(document.activeElement) || document.activeElement === document.body) refocus = { id: null, unpin: true, index };
      update();
    });
    item.append(body, unpin);
    return item;
  }
  // Above the chip, at its left, inside the window. A list that scrolls is cut to whole rows: it ends on a row's edge, and
  // it opens on the first row the next switch leaves out (`at`: 'open'; a number keeps the reader's place; null only
  // moves it).
  function position(at) {
    const anchor = chip.getBoundingClientRect();
    const room = Math.max(160, Math.min(480, Math.round(anchor.top - 16)));
    pop.style.maxHeight = `${room}px`;
    if (at !== null && list) cut(room, at);
    pop.style.left = `${Math.round(Math.max(8, Math.min(window.innerWidth - pop.offsetWidth - 8, anchor.left)))}px`;
    pop.style.top = `${Math.round(Math.max(8, anchor.top - pop.offsetHeight - 6))}px`;
  }
  function cut(room, at) {
    list.style.flex = '';
    list.style.height = '';
    const rows = [...list.children];
    const rest = pop.offsetHeight - list.offsetHeight;
    const edges = list.offsetHeight - list.clientHeight;
    const space = room - rest - edges;
    const base = list.getBoundingClientRect().top + list.clientTop - list.scrollTop;
    const tops = rows.map(item => item.getBoundingClientRect().top - base);
    const bottoms = rows.map((item, n) => tops[n] + item.offsetHeight);
    const pad = 4;
    if (!rows.length || bottoms[bottoms.length - 1] + pad <= space) { list.scrollTop = 0; return; }
    const fits = (i, k) => bottoms[k] - tops[i] + 2 * pad <= space;
    const flagged = rows.findIndex(item => item.classList.contains('is-out'));
    let i = at === 'open' ? Math.max(0, flagged) : Math.max(0, tops.findIndex((top, n) => bottoms[n] > at + pad));
    let k = i;
    while (k + 1 < rows.length && fits(i, k + 1)) k++;
    while (i > 0 && fits(i - 1, k)) i--;
    list.style.flex = 'none';
    list.style.height = `${Math.max(bottoms[k] - tops[i] + 2 * pad, 0) + edges}px`;
    list.scrollTop = Math.max(0, tops[i] - pad);
  }

  return {
    update,
    close: () => close(false),
    shown: () => shown,
    get node() { return chip; },
  };
}
