// The phone's pages over a chat: the right panel's tabs (Changes, Files and the rest) and the
// middle's own (a diff, a file, a terminal), each the desktop's component under one bar: Back, its name over where it is,
// and its tools. Here too is what a finger does in them that a pointer does otherwise: a changed file's row swiped to its
// buttons, and the keys a terminal needs that the phone's keyboard has not.
import { poly, shell } from './core.js';

const { el, icon, menu } = poly.ui;
const pathOf = tab => (['file', 'diff'].includes(tab.kind) && tab.id.includes('|') ? tab.id.slice(tab.id.indexOf('|') + 1) : '');
const tool = (name, label, run) => el('button', { type: 'button', class: 'phone-icon', 'aria-label': label, onclick: run }, icon(name));
// A press on a bar takes no focus: the keyboard stays as it is.
const keepFocus = event => event.preventDefault();

export function mountPages({ back, panelHost }) {
  const pageBar = () => {
    const words = el('span', { class: 'phone-page-words' });
    const where = el('span', { class: 'phone-page-where' });
    const name = el('button', { type: 'button', class: 'phone-page-name' }, el('span', null, words, icon('chevron-down')), where);
    const tools = el('div', { class: 'phone-page-tools' });
    const bar = el('header', { class: 'phone-page-bar' }, el('button', { type: 'button', class: 'phone-round phone-back', 'aria-label': 'Back', onclick: back }, icon('chevron-left')), name, tools);
    return { bar, words, where, name, tools, drawn: '' };
  };
  const say = (page, words, where = '') => { page.words.textContent = words; page.where.textContent = where; page.where.hidden = !where; };

  // ---- The right panel -------------------------------------------------------------------------------------------------
  const panelPage = pageBar();
  panelPage.name.disabled = true;
  panelPage.tools.append(tool('refresh', 'Refresh', () => headRefresh()?.click()));
  // The phone's own parts are in the page only while its layout is on.
  function arrange(on) {
    if (on) panelHost.prepend(panelPage.bar);
    else { panelPage.bar.remove(); panelHost.querySelector('.phone-search-in')?.remove(); }
  }
  // Changes and Files have their Refresh in a head of their own, whose place the bar takes.
  const headRefresh = () => panelHost.querySelector('.panel-body:not([hidden]) :is(.wb-changes-head, .wb-files-head, .wb-ports-head) [aria-label="Refresh"]');
  function drawPanel() {
    const id = shell.panelParts.right?.api.active();
    say(panelPage, panelHost.querySelector(`[data-panel-tab="${id}"] .panel-tab-label`)?.textContent || '', id === 'files' ? poly.state.project?.name : '');
    panelPage.tools.hidden = !['changes', 'files', 'ports'].includes(id);
    if (id === 'files') searchButton();
  }
  let filesSoon = null;
  // Names or contents: the desktop's two buttons as the one beside the field that is not on.
  function searchButton() {
    const head = panelHost.querySelector('.wb-files-head');
    // Files draws itself a moment after its page opens.
    if (!head) { filesSoon ||= new MutationObserver(() => { if (!panelHost.querySelector('.wb-files-head')) return; filesSoon.disconnect(); filesSoon = null; searchButton(); }); filesSoon.observe(panelHost, { childList: true, subtree: true }); return; }
    if (head.querySelector('.phone-search-in')) return;
    const other = () => [...head.querySelectorAll('.wb-switch-item')].find(item => item.getAttribute('aria-pressed') !== 'true');
    const button = tool('search', 'Search in files', () => { other()?.click(); draw(); });
    const draw = () => { const contents = head.querySelector('.wb-switch-item:last-child').getAttribute('aria-pressed') === 'true'; button.classList.toggle('on', contents); button.setAttribute('aria-pressed', String(contents)); };
    button.classList.add('phone-search-in');
    head.append(button);
    new MutationObserver(draw).observe(head.querySelector('.wb-switch'), { subtree: true, attributeFilter: ['aria-pressed'] });
    draw();
  }

  // ---- The middle's tabs --------------------------------------------------------------------------------------------------
  const pages = new Map();
  const tabOf = id => poly.tabs.list().find(tab => tab.id === id);
  const terminals = () => poly.tabs.list().filter(tab => tab.kind === 'terminal');
  function drawTab(level) {
    const tab = tabOf(level.tab);
    if (!tab) return;
    let page = pages.get(level.tab);
    if (!page) {
      page = pageBar();
      pages.set(level.tab, page);
      const own = event => shell.tabs.menu(event, level.tab, tab.kind === 'terminal' ? { before: [...terminals().map(each => ({ label: each.title, checked: each.id === level.tab, run: () => poly.tabs.front(each.id) })), '-'] } : {});
      // A file's menu is on its name, as a terminal's list is; any tab's is there by touch and hold.
      const opens = ['file', 'terminal'].includes(tab.kind);
      if (opens) page.name.addEventListener('click', own); else page.name.classList.add('plain');
      page.name.setAttribute('aria-haspopup', 'menu');
      page.name.addEventListener('contextmenu', event => { event.preventDefault(); own({ currentTarget: page.name, target: page.name }); });
      if (tab.kind === 'terminal') page.tools.append(tool('plus', 'New terminal', () => poly.workbench?.terminal()));
    }
    if (page.bar.parentElement !== level.node) level.node.prepend(page.bar);
    if (tab.kind === 'terminal' && !level.node.querySelector('.phone-keys')) {
      const id = level.tab.replace(/^terminal:/, '');
      level.node.append(keyRow(id));
      page.screen = screenUnderFinger(level.node, id);
    }
    const path = pathOf(tab);
    const at = path.replace(/\/+$/, '').lastIndexOf('/');
    say(page, path && tab.kind === 'diff' ? path.slice(at + 1) : tab.title, path ? (at > 0 ? path.slice(0, at) : poly.state.project?.name) : '');
    page.bar.classList.toggle('unsaved', tab.dirty);
  }
  function leave(level) {
    const page = pages.get(level.tab);
    page?.bar.remove();
    page?.screen?.abort();
    pages.delete(level.tab);
    const keys = level.node.querySelector('.phone-keys');
    // A Ctrl still held goes with its row.
    if (keys) { poly.workbench.terminalKeys.ctrl(false); keys.remove(); }
  }

  // ---- A terminal's keys ----------------------------------------------------------------------------------------------------
  const ARROWS = [['←', 'D', 'Left arrow'], ['↑', 'A', 'Up arrow'], ['↓', 'B', 'Down arrow'], ['→', 'C', 'Right arrow']];
  function keyRow(id) {
    const keys = () => poly.workbench.terminalKeys;
    const key = (label, run, words = label) => el('button', { type: 'button', class: 'phone-key', 'aria-label': words, onpointerdown: keepFocus, onmousedown: keepFocus, onclick: run }, label);
    const press = (label, letters, words) => key(label, () => keys().press(id, letters), words);
    const ctrl = key('Ctrl', () => keys().ctrl(), 'Control for the next key');
    ctrl.setAttribute('aria-pressed', 'false');
    keys().onCtrl(held => { for (const each of document.querySelectorAll('.phone-key[aria-pressed]')) each.setAttribute('aria-pressed', String(held)); });
    return el('div', { class: 'phone-keys', role: 'toolbar', 'aria-label': 'Terminal keys' },
      press('Esc', '\x1b', 'Escape'), press('Tab', '\t'), press('^C', '\x03', 'Control C'), ctrl,
      ...ARROWS.map(([label, letter, words]) => key(label, () => keys().press(id, letter, true), words)),
      press('|', '|', 'Pipe'), press('~', '~', 'Tilde'), press('/', '/', 'Slash'), press('−', '-', 'Hyphen'), press('⏎', '\r', 'Return'),
      key('Paste', () => keys().paste(id)), key(icon('keyboard'), () => keys().keyboard(id), 'Keyboard'));
  }

  // ---- A terminal's screen, under the finger ------------------------------------------------------------------------------
  // It keeps the Mac's columns and rows, more than a phone shows, and the system's own scrolling moves over them. What that
  // cannot reach is past their top and bottom: the terminal's history, and a pager's or an editor's lines. xterm answers a
  // wheel there and no finger (it has touch code, with nothing put under it), so a finger that starts at that edge moves its
  // rows (`roll`, `terminals.js`), and lets them run on and slow as a list does. What the cursor is at stays in sight till the person moves away from
  // it, and again from the next key.
  function screenUnderFinger(node, id) {
    const end = new AbortController();
    const { signal } = end;
    const host = () => node.querySelector('.wb-term-host');
    const caret = () => node.querySelector('.xterm-helper-textarea');
    let follow = true;
    let drag = null;
    let run = 0;
    const edges = () => { const [at, field] = [host()?.getBoundingClientRect(), caret()?.getBoundingClientRect()]; return at?.height && field?.height ? { at, field } : null; };
    const showCaret = () => {
      const now = follow && edges();
      if (!now) return;
      const screen = host();
      const { at, field } = now;
      if (field.bottom > at.bottom) screen.scrollTop += field.bottom - at.bottom + 4; else if (field.top < at.top) screen.scrollTop -= at.top - field.top + 8;
      const left = field.left - at.left + screen.scrollLeft;
      const to = left < at.width - 32 ? 0 : left - at.width + 64;
      if (to === 0 || field.left > at.right - 32 || field.left < at.left + 16) screen.scrollLeft = to;
    };
    node.addEventListener('scroll', event => { if (event.target === host()) { const now = edges(); follow = Boolean(now) && now.field.bottom <= now.at.bottom + 4 && now.field.top >= now.at.top - 4; } }, { passive: true, capture: true, signal });
    const atEdge = by => { const { scrollTop, scrollHeight, clientHeight } = host(); return by < 0 ? scrollTop <= 0 : scrollTop >= scrollHeight - clientHeight - 1; };
    node.addEventListener('touchstart', event => {
      cancelAnimationFrame(run);
      const { clientX: x, clientY: y } = event.touches[0];
      drag = event.touches.length === 1 && event.target.closest('.wb-term-host') ? { x, y, at: event.timeStamp, speed: 0, rolls: false, begun: false } : null;
    }, { passive: true, signal });
    node.addEventListener('touchmove', event => {
      if (!drag) return;
      const { clientX: x, clientY: y } = event.touches[0];
      const by = drag.y - y;
      // Its first move says whose it is: the system takes one it is not kept from, and keeps it.
      if (!drag.begun) { drag.begun = true; drag.rolls = Math.abs(by) > Math.abs(drag.x - x) && atEdge(by); }
      if (!drag.rolls) { drag = null; return; }
      event.preventDefault();
      Object.assign(drag, { x, y, speed: (drag.speed + by / Math.max(1, event.timeStamp - drag.at)) / 2, at: event.timeStamp });
      poly.workbench.terminalKeys.roll(id, by, drag);
    }, { passive: false, signal });
    const letGo = event => {
      const was = drag;
      drag = null;
      if (!was?.rolls || event.timeStamp - was.at > 60) return;
      let { speed } = was;
      let last = performance.now();
      const on = now => {
        const passed = Math.min(40, now - last);
        last = now;
        poly.workbench.terminalKeys.roll(id, speed * passed, was);
        speed *= .998 ** passed;
        if (Math.abs(speed) > .03 && !signal.aborted) run = requestAnimationFrame(on);
      };
      run = requestAnimationFrame(on);
    };
    for (const type of ['touchend', 'touchcancel']) node.addEventListener(type, letGo, { passive: true, signal });
    node.addEventListener('input', () => { follow = true; showCaret(); }, { capture: true, signal });
    node.querySelector('.phone-keys').addEventListener('click', () => { follow = true; showCaret(); }, { signal });
    const watch = new MutationObserver(showCaret);
    const size = new ResizeObserver(() => requestAnimationFrame(showCaret));
    const begin = () => { if (!caret() || signal.aborted) return false; watch.disconnect(); watch.observe(caret(), { attributes: true, attributeFilter: ['style'] }); size.observe(host()); showCaret(); return true; };
    // xterm draws itself a moment after its page opens, in the frame's own pass over sizes: what watches its size starts in
    // the next, as one begun within that pass is an error to the page.
    const waiting = new MutationObserver(() => { if (caret()) { waiting.disconnect(); requestAnimationFrame(begin); } });
    if (!begin()) waiting.observe(node, { childList: true, subtree: true });
    signal.addEventListener('abort', () => { cancelAnimationFrame(run); watch.disconnect(); size.disconnect(); waiting.disconnect(); });
    return end;
  }

  // ---- A changed file's row, swiped ------------------------------------------------------------------------------------------
  // The row's own buttons (Open file, Discard changes, Stage) stand past its right end, and a finger to the left brings
  // them in. One row is out at a time; a press anywhere else puts it back, and does only that.
  let out = null;
  let swipe = null;
  let swallow = false;
  const width = row => row.querySelector('.wb-change-tools')?.offsetWidth || 0;
  const move = (row, by, settle) => { row.classList.toggle('phone-settling', settle); if (by) row.style.setProperty('--out', `${by}px`); else row.style.removeProperty('--out'); };
  const putBack = () => { if (out) { move(out, 0, true); out = null; } };
  panelHost.addEventListener('touchstart', event => {
    const row = shell.phone && event.touches.length === 1 && event.target.closest('.wb-change');
    swallow = false;
    if (!out?.isConnected) out = null;
    if (out && (row !== out || !event.target.closest('.wb-change-tools'))) { swallow = true; if (row !== out) putBack(); }
    swipe = row && width(row) ? { row, x: event.touches[0].clientX, y: event.touches[0].clientY, from: row === out ? width(row) : 0, held: false, at: event.timeStamp, last: 0, speed: 0 } : null;
  }, { passive: true });
  panelHost.addEventListener('touchmove', event => {
    if (!swipe) return;
    const { clientX, clientY } = event.touches[0];
    const by = swipe.x - clientX;
    if (!swipe.held) {
      if (Math.abs(clientY - swipe.y) > 8) { swipe = null; return; }
      if (Math.abs(by) < 8) return;
      if (by < 0 && !swipe.from) { swipe = null; return; }
      swipe.held = true;
    }
    event.preventDefault();
    swipe.speed = (by - swipe.last) / Math.max(1, event.timeStamp - swipe.at);
    swipe.last = by;
    swipe.at = event.timeStamp;
    const all = width(swipe.row);
    const to = swipe.from + by;
    move(swipe.row, Math.max(0, to > all ? all + (to - all) / 4 : to), false);
  }, { passive: false });
  const letGo = event => {
    const was = swipe;
    swipe = null;
    if (!was) return;
    if (!was.held) { if (out === was.row && swallow) putBack(); return; }
    if (event.cancelable) event.preventDefault();
    const all = width(was.row);
    const open = was.speed > .3 || (was.speed > -.3 && was.from + was.last > all / 2);
    if (out && out !== was.row) putBack();
    move(was.row, open ? all : 0, true);
    out = open ? was.row : null;
  };
  panelHost.addEventListener('touchend', letGo, { passive: false });
  panelHost.addEventListener('touchcancel', letGo, { passive: false });
  panelHost.addEventListener('click', event => {
    if (swallow) { swallow = false; event.preventDefault(); event.stopPropagation(); } else if (out && event.target.closest('.wb-change-tools')) putBack();
  }, true);

  // ---- A line of a diff ---------------------------------------------------------------------------------------------------
  // The + the desktop shows on the line the pointer is over stands on the line last tapped, its button as wide as a finger.
  let tapped = null;
  document.addEventListener('click', event => {
    if (!shell.phone) return;
    const line = event.target.closest('.wb-diff-line:has(> button.wb-diff-comment)');
    if (!line && !event.target.closest('.wb-diff-lines')) return;
    const same = line === tapped;
    tapped?.classList.remove('phone-tapped');
    tapped = line && !same && String(getSelection()) === '' ? line : null;
    tapped?.classList.add('phone-tapped');
  });

  return { arrange, drawPanel, drawTab, leave };
}
