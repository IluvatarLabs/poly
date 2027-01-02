// Poly on a phone (`docs/current/remote-access.md`): the iOS app, or a paired device with a
// phone's screen (`shell.phone`, `core.js`). One stack of screens, Home → chat → page, made of the desktop's own parts laid
// out for the phone by `mobile.css`: Home is the sidebar, the chat is the middle, a page is the right panel, a tab's body,
// History or Settings. This file holds what the desktop has no need of: the stack and its slides, Back (the round button,
// the browser's and the edge swipe, by the browser's own history), sheets that drag shut, touch and hold, Home's top row
// and foot, and the chat's header. The message box is `mobile-box.js`'s, the pages' own bars and keys `mobile-pages.js`'s.
import { poly, shell } from './core.js';
import { mountBox } from './mobile-box.js';
import { mountPages } from './mobile-pages.js';
import { chatMenuItems, machineName, runAction } from './projects.js';
import { THEMES } from './settings.js';
import { viewItems } from './sidebar.js';

const { el, icon, menu, toast } = poly.ui;
const enc = encodeURIComponent;
const root = document.documentElement;
const button = (className, name, label, run, extra = {}) => el('button', { type: 'button', class: className, 'aria-label': label, onclick: run, ...extra }, icon(name));
const roundBack = run => button('phone-round phone-back', 'chevron-left', 'Back', run);

export function mount() {
  const home = document.getElementById('sidebar');
  const chat = document.querySelector('#shell .center');
  const panelHost = document.getElementById('panel-right');
  const { commands, state } = poly;
  // The message box's own, mounted with the chat (`shell.js` `mountParts`), after this.
  let box = null;
  // A side chat's has the same button and sheet.
  poly.on('side-box', each => mountBox({ box: each, back: goBack }));
  let on = false;

  // ---- The stack ----------------------------------------------------------------------------------------------------
  // What stands over Home now, from the chat up: pages, each with its element (`node`), and what opens over a page (a menu,
  // a sheet, a dialog), which has none. The browser's history has one entry for each, so that its Back, the edge swipe and
  // the round button all do one thing: close the last. Entries are alike, told apart only by how deep they are, so that a
  // menu closing as its dialog opens uses the same one.
  const levels = [];
  // What Forward opens again, the last closed at the end.
  const closed = [];
  let depth = Number(history.state?.phone) || 0;
  let going = false;
  let settling = 0;
  const pages = () => levels.filter(level => level.node);
  const topPage = () => pages().at(-1) || null;
  const has = key => levels.some(level => level.key === key);
  function settle() {
    clearTimeout(settling);
    settling = 0;
    if (!on || going) return;
    // A screen opened by other means than Forward leaves nothing to go forward to, for the browser and here.
    while (depth < levels.length) { depth += 1; closed.length = 0; history.pushState({ phone: depth }, ''); }
    if (depth > levels.length) { going = true; history.go(levels.length - depth); }
  }
  const settleSoon = () => { settling ||= setTimeout(settle); };
  // `level`: `{ key, node?, close(how), reopen? }`; `close` answers false where it must ask first and the level stays.
  function push(level, { slide = true } = {}) {
    const under = topPage();
    levels.push(level);
    settle();
    if (level.node) enter(level, under, slide);
    draw();
  }
  // A level closed by its own means (a menu's item, a tab's ×): its entry goes once nothing has taken it.
  function drop(level, { slide = false } = {}) {
    const index = levels.indexOf(level);
    if (index < 0) return;
    levels.splice(index, 1);
    if (level.node) leave(level, topPage(), slide && index === levels.length);
    settleSoon();
    draw();
  }
  function back({ slide = true, swiped = false } = {}) {
    const level = levels.at(-1);
    if (!level) return false;
    return level.close({ slide, swiped }) !== false;
  }
  const goBack = () => { if (back()) settleSoon(); };
  window.addEventListener('popstate', event => {
    depth = Number(history.state?.phone) || 0;
    if (going) { going = false; settle(); return; }
    if (!on) return;
    // The system's own swipe has moved the screens already; a Back pressed has not, and slides as the round button does.
    const slide = event.hasUAVisualTransition === false;
    for (let left = levels.length; levels.length > depth && left > 0; left -= 1) if (!back({ slide, swiped: !slide })) break;
    // Forward (the iPhone's swipe from the right edge, which comes with the one from the left): the chat or page closed last
    // comes back, if it is still there to come back to; what opened over one (a menu) does not.
    while (levels.length < depth && closed.length) {
      const again = closed.pop();
      const before = levels.length;
      again({ slide });
      if (levels.length === before) { closed.length = 0; break; }
    }
    settle();
  });
  try { history.scrollRestoration = 'manual'; } catch { /* kept as the browser has it */ }

  // ---- The slides ---------------------------------------------------------------------------------------------------
  // A screen comes in from the right over the one under it, which gives way by a third, and goes back the same way: the
  // iPhone's own, 350 ms, by transforms alone. What is covered stays in the page, out of sight, its scroll where it was.
  const CURVE = { duration: 350, easing: 'cubic-bezier(.32, .72, 0, 1)' };
  const still = () => root.hasAttribute('data-reduce-motion') || document.hidden;
  let sliding = null;
  const finishSlide = () => sliding?.();
  function away(node, hidden) { node.toggleAttribute('data-away', hidden); }
  const UP = 'translate3d(0, 100%, 0)';
  const RIGHT = 'translate3d(100%, 0, 0)';
  // `from`: where the top one comes from and goes to. One that rises from the bottom (a new chat) moves nothing under it.
  function slideTo(top, under, inwards, done, from = RIGHT) {
    finishSlide();
    away(top, false);
    for (const node of under) away(node, false);
    const move = (node, off) => {
      const steps = [{ transform: off }, { transform: 'translate3d(0, 0, 0)' }];
      return node.animate((node === top) === inwards ? steps : steps.reverse(), { ...CURVE, fill: 'both' });
    };
    const moves = [move(top, from), ...(from === RIGHT ? under.map(node => move(node, 'translate3d(-30%, 0, 0)')) : [])];
    top.classList.add('phone-sliding');
    let over = false;
    const end = () => {
      if (over) return;
      over = true;
      if (sliding === end) sliding = null;
      top.classList.remove('phone-sliding');
      done();
      for (const move of moves) move.cancel();
    };
    sliding = end;
    moves[0].finished.then(end, () => {});
  }
  // What a page covers: a tab's body stands in the chat's own element, so the parts of the chat give way under it.
  const under = (node, page) => (node.matches('.settings-main') ? [node.previousElementSibling] : !page ? [home] : page.node === chat && chat.contains(node) ? [bar, toChat().body] : [page.node]);
  const rises = node => node === chat && chat.classList.contains('phone-fresh');
  function enter(level, page, slide) {
    const below = under(level.node, page);
    const up = rises(level.node);
    level.node.classList.add('phone-page');
    level.node.style.setProperty('z-index', String(10 + levels.length));
    const settled = () => { if (topPage() === level && !rises(level.node)) for (const node of below) away(node, true); };
    if (up) scrim.hidden = false;
    if (slide && !still()) slideTo(level.node, below, true, settled, up ? UP : RIGHT);
    else { finishSlide(); away(level.node, false); settled(); }
  }
  function leave(level, page, slide) {
    const below = under(level.node, page);
    const up = rises(level.node);
    const gone = () => {
      if (levels.some(item => item.node === level.node)) return;
      level.node.classList.remove('phone-page');
      level.node.style.removeProperty('z-index');
      // At once: what closes it may wait for a frame, and after the system's own swipe it would be seen again for that long.
      if (level.node === chat || level.node === panelHost || level.tab) away(level.node, true);
      level.gone?.();
    };
    if (up) scrim.hidden = true;
    if (slide && !still()) slideTo(level.node, below, false, gone, up ? UP : RIGHT);
    else { finishSlide(); for (const node of below) away(node, false); gone(); }
  }

  // ---- The chat -----------------------------------------------------------------------------------------------------
  const chatLevel = {
    key: 'chat', node: chat,
    close({ slide }) {
      document.activeElement?.blur?.();
      const id = state.chatId;
      closed.push(again => { if (state.chatId === id) showChat(again); });
      drop(chatLevel, { slide });
      return true;
    },
  };
  // The chat's own tab, in which its conversation and its box stand.
  const toChat = () => { const own = poly.tabs.list().find(tab => tab.kind === 'chat'); return { id: own?.id, body: own ? poly.tabs.body(own.id) : chat }; };
  // A new chat is a sheet over Home with the box alone; its first message makes it a chat, and the sheet the whole screen.
  const scrim = el('div', { class: 'phone-scrim', hidden: true, onclick: () => goBack() });
  function asNew() {
    const fresh = Boolean(box?.isNew());
    if (chat.classList.contains('phone-fresh') === fresh) return;
    const from = chat.getBoundingClientRect().top;
    chat.classList.toggle('phone-fresh', fresh);
    if (!has('chat')) return;
    scrim.hidden = !fresh;
    if (fresh) { away(home, false); return; }
    const done = () => { if (topPage() === chatLevel && !rises(chat)) away(home, true); };
    if (still() || from <= 0) { done(); return; }
    chat.animate([{ clipPath: `inset(${from}px 0 0 round 20px 20px 0 0)` }, { clipPath: 'inset(0 0 0 round 0)' }], CURVE).finished.then(done, done);
  }
  function showChat({ slide = true } = {}) {
    if (!has('chat')) {
      asNew();
      // What stands over Home without being under a chat (a menu, Search) closes as the chat opens; History stays.
      push(chatLevel, { slide });
      shell.emit('layout');
      if (state.chatId) shell.emit('on-screen', state.chatId);
    }
  }
  // To the chat itself, from the pages over it.
  function closePages({ slide = false } = {}) {
    if (!has('chat')) return;
    finding?.close();
    for (const level of pages().reverse()) {
      if (level === chatLevel) break;
      // Left by going to another chat: its tabs stay open with it, as on the desktop.
      level.stays = true;
      if (level.tab) drop(level, { slide }); else level.close({ slide });
    }
  }
  function leaveChat({ slide = true } = {}) {
    closePages();
    if (has('chat')) chatLevel.close({ slide });
    settleSoon();
  }
  // History, over Home: what is opened from it slides over it, and Back is back in it, where it was.
  const historyLevel = () => {
    const level = {
      key: 'history', node: home.querySelector('.history'),
      close({ slide }) { closed.push(() => { void poly.history.open(); }); drop(level, { slide }); return true; },
      gone() { commands.run('view.history-leave'); },
    };
    return level;
  };
  poly.on('history-view', shown => {
    if (!on) return;
    const level = levels.find(item => item.key === 'history');
    if (shown && !level) { leaveChat({ slide: false }); push(historyLevel()); } else if (!shown && level) drop(level);
  });
  shell.isMobileInboxOpen = () => on && (!has('chat') || topPage() !== chatLevel);

  // ---- Pages over the chat: the right panel's tabs and the middle's own -----------------------------------------------
  // Both are opened and closed by the desktop's own means from anywhere, so the stack follows them (`follow`) rather than
  // opening them itself.
  const panel = () => shell.panelParts.right?.api;
  const overChat = mountPages({ back: () => goBack(), panelHost });
  const frontTab = () => poly.tabs.list().find(tab => tab.shown && tab.kind !== 'chat') || null;
  const toChatTab = () => { poly.tabs.front(toChat().id || 'chat'); };
  let following = false;
  let ready = false;
  let atHome = null;
  function follow() {
    if (!on || following) return;
    following = true;
    try {
      const api = panel();
      const open = api?.isOpen() ? api.active() : null;
      const shown = levels.find(level => level.panel);
      const tabs = poly.tabs.list();
      let front = frontTab();
      // Opened from Home, by Search: over the chat it belongs to. Another chat's own tabs taking the middle open nothing.
      const own = front && atHome?.chat === state.chatId && atHome.front !== front.id;
      if (ready && !has('chat') && (open || own)) showChat({ slide: false });
      atHome = has('chat') ? null : { chat: state.chatId, front: front?.id };
      if (!open && shown) drop(shown, { slide: shown === levels.at(-1) });
      else if (open && !shown && has('chat')) push(panelLevel(), { slide: true });
      let lost = false;
      for (const level of levels.filter(item => item.tab && !tabs.some(tab => tab.id === item.tab))) { lost = true; drop(level, { slide: level === levels.at(-1) }); }
      const below = levels.filter(item => item.tab);
      if (lost && front && !below.some(item => item.tab === front.id)) {
        // The tab a closed one leaves in front is its neighbour; on the phone it is the page under it, else the chat.
        if (below.length) poly.tabs.front(below.at(-1).tab); else toChatTab();
        front = frontTab();
      }
      if (!front) for (const level of below.reverse()) { level.stays = true; drop(level, { slide: level === levels.at(-1) }); }
      else if (has('chat')) {
        const at = below.findIndex(item => item.tab === front.id);
        const top = levels.at(-1);
        if (at < 0 && front.kind === 'terminal' && top?.kind === 'terminal') swap(top, tabLevel(front));
        else if (at >= 0) for (const level of below.slice(at + 1).reverse()) drop(level, { slide: level === levels.at(-1) });
        else push(tabLevel(front), { slide: true });
      }
    } finally { following = false; }
    draw();
  }
  const panelLevel = () => {
    const level = {
      key: 'panel', panel: true, node: panelHost,
      close({ slide }) {
        const id = panel().active();
        closed.push(() => { panel().open(id); follow(); });
        drop(level, { slide });
        return true;
      },
      gone() { if (panel().isOpen()) panel().toggle(); },
    };
    return level;
  };
  const tabLevel = tab => {
    const level = {
      key: `tab:${tab.id}`, tab: tab.id, kind: tab.kind, node: poly.tabs.body(tab.id),
      // Back closes a tab as its × does, unsaved text asked about first, the page staying till it is answered; a terminal, a
      // web page and an agent's own chat, with the words in its box, go on behind the chat.
      close({ slide }) {
        closed.length = 0;
        if (poly.tabs.list().find(item => item.id === level.tab)?.dirty) { void shell.tabs.close(level.tab); return false; }
        drop(level, { slide });
        return true;
      },
      gone() {
        overChat.leave(level);
        const under = levels.filter(item => item.tab).at(-1);
        if (under) poly.tabs.front(under.tab); else if (frontTab()) toChatTab();
        if (!level.stays && !['terminal', 'browser', 'agent'].includes(level.kind) && !poly.tabs.isPinned(level.tab)) void shell.tabs.close(level.tab);
      },
    };
    return level;
  };

  // From one terminal to another is no step further: the one takes the other's place.
  function swap(from, to) {
    levels[levels.indexOf(from)] = to;
    to.node.classList.add('phone-page');
    to.node.style.setProperty('z-index', from.node.style.zIndex);
    away(to.node, false);
    from.node.classList.remove('phone-page');
    from.node.style.removeProperty('z-index');
    overChat.leave(from);
  }

  // ---- Settings -------------------------------------------------------------------------------------------------------------
  // The desktop's own two sides as two screens: its list of pages, and over it the page chosen. Opened at a page (the chat
  // menu's Appearance), it is that page alone, and Back leaves it.
  let settings = null;
  const settingsName = el('h1');
  poly.on('settings-view', shown => {
    if (!on) return;
    if (!shown) { for (const level of levels.filter(item => item.settings).reverse()) { level.left = true; drop(level, { slide: false }); } settings = null; return; }
    settings = document.querySelector('.settings-page');
    const main = settings.querySelector('.settings-main');
    settings.querySelector('.settings-nav').prepend(el('header', { class: 'phone-page-bar' }, roundBack(goBack)), el('h1', { class: 'phone-large-title' }, 'Settings'));
    main.prepend(el('header', { class: 'phone-page-bar' }, roundBack(goBack), settingsName));
    for (const row of settings.querySelectorAll('.settings-page-list .side-row')) row.append(...(row.dataset.page === 'appearance' ? [themeName] : []), icon('chevron-right'));
    drawTheme();
  });
  const themeName = el('span', { class: 'phone-row-value' });
  const drawTheme = () => { const { theme, palette } = root.dataset; themeName.textContent = THEMES[theme]?.find(([id]) => id === palette)?.[1] || ''; };
  poly.on('theme', drawTheme);
  // Settings waits for a save under way before it closes (`pages.js` `close`): out of sight, it is asked till it does.
  const endSettings = page => {
    if (levels.some(level => level.settings)) return;
    away(page, true);
    page.querySelector('.back-row').click();
    if (!page.isConnected) return;
    document.getElementById('shell').inert = false;
    setTimeout(endSettings, 100, page);
  };
  poly.on('settings-page', ({ name, title: words, asked }) => {
    if (!on || !settings) return;
    const page = settings;
    const main = page.querySelector('.settings-main');
    const nav = page.querySelector('.settings-nav');
    settingsName.textContent = words;
    if (!levels.some(item => item.settings)) {
      away(nav, asked);
      away(main, !asked);
      const level = { key: 'settings', settings: true, node: page,
        close({ slide }) { closed.push(() => poly.settings.open(asked ? name : '')); drop(level, { slide }); return true; },
        gone() { if (!level.left) endSettings(page); } };
      push(level);
    } else if (main.hasAttribute('data-away')) {
      const level = { key: 'settings-page', settings: true, node: main,
        close({ slide }) { closed.push(() => settings?.querySelector(`.settings-page-list [data-page="${name}"]`)?.click()); drop(level, { slide }); return true; },
        gone() { away(main, true); } };
      push(level);
    }
  });

  // Takeover order's box is ticked by its row, as wide as a finger needs.
  document.addEventListener('click', event => {
    if (on && !event.target.closest('button, input')) event.target.closest('.settings-page .order-item')?.querySelector('input[type="checkbox"]')?.click();
  });

  // ---- What opens over a page: menus, sheets, dialogs -----------------------------------------------------------------
  // Each is one level from the moment it shows till it closes, and Back closes it as Esc does, by its own means.
  const over = new Map();
  const SHEETS = 'dialog, [popover][role="dialog"]';
  // A sheet closes at once for the page; its picture goes down where it stood, its scrolling and its words as they were.
  const scrolls = new WeakMap();
  document.addEventListener('scroll', event => { if (on && event.target.closest?.(SHEETS)) scrolls.set(event.target, event.target.scrollTop); }, { capture: true, passive: true });
  function ghost(node) {
    if (still() || !node.matches(SHEETS)) return;
    const copy = node.cloneNode(true);
    const [from, to] = [node, copy].map(each => [each, ...each.querySelectorAll('*')]);
    copy.removeAttribute('open');
    copy.removeAttribute('id');
    copy.setAttribute('popover', 'manual');
    copy.classList.add('phone-ghost');
    copy.inert = true;
    const host = node.localName === 'dialog' ? document.body : node.parentElement;
    from.forEach((each, at) => { if (typeof each.value === 'string' && 'defaultValue' in each) to[at].value = each.value; });
    // One popover cannot be shown while another is on its way out: a moment later, before the screen is drawn.
    queueMicrotask(() => {
      host.append(copy);
      try { copy.showPopover(); } catch { copy.remove(); return; }
      if (node.localName === 'dialog') copy.setAttribute('open', '');
      from.forEach((each, at) => { if (scrolls.get(each)) to[at].scrollTop = scrolls.get(each); });
      copy.animate([{ transform: 'translate3d(0, 0, 0)' }, { transform: node.matches('.model-control') ? RIGHT : UP }], { duration: 250, easing: CURVE.easing, fill: 'forwards' }).finished
        .catch(() => {}).then(() => copy.remove());
    });
  }
  const isOver = node => node instanceof Element && node.id !== 'toasts' && !node.matches('.mention-list, .poly-tooltip, .phone-ghost');
  const isOpen = node => node.isConnected && (node.localName === 'dialog' ? node.open : node.matches(':popover-open'));
  function escape(node) {
    const from = node.contains(document.activeElement) ? document.activeElement : node;
    from.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  }
  function closeOver(node) {
    const before = node.querySelectorAll('.menu-sub').length;
    escape(node);
    if (before > node.querySelectorAll('.menu-sub').length) return false;
    if (!isOpen(node)) return true;
    if (node.localName === 'dialog') { if (node.dispatchEvent(new Event('cancel', { cancelable: true })) && node.open) node.close(); }
    else node.hidePopover();
    return !isOpen(node);
  }
  function opened(node) {
    if (!on || over.has(node) || !isOver(node)) return;
    const level = { key: 'over', over: node, close: () => { if (!closeOver(node)) return false; gone(node); return true; } };
    over.set(node, level);
    push(level);
  }
  function gone(node) {
    const level = over.get(node);
    if (!level) return;
    over.delete(node);
    ghost(node);
    drop(level);
  }
  document.addEventListener('beforetoggle', event => {
    if (event.target.localName === 'dialog') return;
    if (event.newState === 'open') opened(event.target); else gone(event.target);
  }, true);
  const dialogs = new MutationObserver(changes => {
    for (const { target } of changes) if (target.localName === 'dialog') { if (target.open) opened(target); else gone(target); }
    for (const node of over.keys()) if (!node.isConnected) gone(node);
  });
  // Find stands over its chat, and Back closes it first.
  let finding = null;
  poly.on('find', close => {
    if (!on) return;
    if (close && !finding) push(finding = { key: 'find', close: () => { close(false); return true; } });
    else if (!close && finding) { const level = finding; finding = null; drop(level); }
  });
  // The press that closes a menu or a sheet by its scrim does only that.
  let swallow = false;
  document.addEventListener('pointerdown', event => {
    const open = on && [...over.keys()].filter(isOpen);
    // A submenu stands over its menu, which waits: a press beside it goes back to it.
    const parent = on && event.target.closest?.('.menu:has(> .menu-sub)');
    if (parent && !event.target.closest('.menu-sub')) { swallow = true; parent.closeSubmenu?.(); return; }
    swallow = Boolean(open?.length) && !open.some(node => node.contains(event.target)) && !event.target.closest?.('#toasts, .mention-list');
    // A dialog's own box takes the press that lands on its backdrop.
    const dialog = open && open.at(-1);
    if (dialog?.localName === 'dialog' && event.target === dialog) {
      if (event.clientY < dialog.getBoundingClientRect().top) { swallow = true; closeOver(dialog); }
    } else if (swallow && dialog.matches(SHEETS)) closeOver(dialog);
  }, true);
  document.addEventListener('click', event => {
    if (!swallow) return;
    swallow = false;
    event.preventDefault();
    event.stopPropagation();
  }, true);

  // ---- A sheet dragged shut -------------------------------------------------------------------------------------------
  // By its grabber or from anywhere on it while what is under the finger is at its top: it follows the finger down, and on
  // letting go past a third of itself, or thrown, closes as Back does; else it goes back up.
  let drag = null;
  const scrolled = (from, sheet) => { for (let at = from; at && at !== sheet.parentElement; at = at.parentElement) if (at.scrollTop > 0) return true; return false; };
  document.addEventListener('touchstart', event => {
    if (!on || event.touches.length !== 1) { drag = null; return; }
    const sheet = event.target.closest?.(`${SHEETS}, .phone-fresh`);
    if (!sheet || sheet.matches('.model-control') || !(over.has(sheet) || (sheet === chat && topPage() === chatLevel && !over.size)) || event.target.closest('input[type="range"]') || scrolled(event.target, sheet)) { drag = null; return; }
    const { clientX: x, clientY: y } = event.touches[0];
    drag = { sheet, x, y, at: event.timeStamp, last: y, lastAt: event.timeStamp, speed: 0, held: false };
  }, { passive: true });
  document.addEventListener('touchmove', event => {
    if (!drag) return;
    const { clientX: x, clientY: y } = event.touches[0];
    const down = y - drag.y;
    if (!drag.held) {
      if (Math.abs(down) < 6 && Math.abs(x - drag.x) < 6) return;
      if (down <= 0 || Math.abs(x - drag.x) > down) { drag = null; return; }
      drag.held = true;
    }
    event.preventDefault();
    drag.speed = (y - drag.last) / Math.max(1, event.timeStamp - drag.lastAt);
    drag.last = y;
    drag.lastAt = event.timeStamp;
    drag.sheet.style.setProperty('translate', `0 ${Math.max(0, down)}px`);
  }, { passive: false });
  const letGo = () => {
    const held = drag;
    drag = null;
    if (!held?.held) return;
    const { sheet } = held;
    const down = Math.max(0, held.last - held.y);
    const close = down > sheet.offsetHeight / 3 || held.speed > .5;
    const reset = () => sheet.style.removeProperty('translate');
    // Its picture goes on down from where the finger left it (`ghost`).
    if (close && sheet !== chat) { back(); settleSoon(); if (!isOpen(sheet)) { reset(); return; } }
    const shuts = close && sheet === chat;
    const end = () => { if (shuts) { back({ slide: false }); settleSoon(); } reset(); };
    if (still()) { end(); return; }
    const move = sheet.animate([{ translate: `0 ${down}px` }, { translate: `0 ${shuts ? sheet.offsetHeight : 0}px` }], { duration: 220, easing: CURVE.easing, fill: 'forwards' });
    if (shuts) scrim.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 220 });
    move.finished.then(() => { end(); move.cancel(); }, () => {});
  };
  document.addEventListener('touchend', letGo);
  document.addEventListener('touchcancel', letGo);

  // ---- Touch and hold ---------------------------------------------------------------------------------------------------
  // iOS gives a page no `contextmenu`: a finger held not quite the half second after which iOS selects a word sends one where it is, and whatever has a right-click
  // menu on the desktop opens it. Where nothing takes it, the system's own (selecting words) goes on as it would.
  const HOLD = 420;
  let hold = null;
  let held = false;
  const dropHold = () => { clearTimeout(hold?.timer); hold = null; };
  document.addEventListener('touchstart', event => {
    dropHold();
    held = false;
    if (!on || event.touches.length !== 1) return;
    const { clientX, clientY } = event.touches[0];
    const { target } = event;
    hold = { x: clientX, y: clientY, timer: setTimeout(() => {
      hold = null;
      if (!target.isConnected || getSelection()?.isCollapsed === false) return;
      held = !target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, composed: true, clientX, clientY, button: 2, buttons: 2, view: window }));
    }, HOLD) };
  }, { passive: true });
  document.addEventListener('touchmove', event => {
    if (hold && Math.hypot(event.touches[0].clientX - hold.x, event.touches[0].clientY - hold.y) > 8) dropHold();
  }, { passive: true, capture: true });
  for (const type of ['touchend', 'touchcancel']) document.addEventListener(type, event => {
    dropHold();
    // The finger lifting after the menu opened presses nothing.
    if (held && event.cancelable) event.preventDefault();
    held = false;
  }, { passive: false, capture: true });
  // Android sends its own: ours is not sent after it.
  document.addEventListener('contextmenu', event => { if (event.isTrusted) dropHold(); }, true);

  // ---- Home ---------------------------------------------------------------------------------------------------------------
  const hostName = () => state.remoteSession?.hostName || poly.store.get('phone-host', '') || location.hostname;
  const ios = (name, ...args) => Promise.resolve(window.polyIOS[name](...args)).catch(shell.fail);
  const inApp = name => poly.app.ios && typeof window.polyIOS?.[name] === 'function';
  const dot = el('i', { class: 'phone-dot' });
  const macName = el('span', { class: 'phone-mac-name' });
  const openMacs = () => {
    // The native sheet covers the composer without taking its page off the stack.
    showPage(topPage(), true);
    return ios('backToMacs');
  };
  const mac = inApp('backToMacs')
    ? el('button', { type: 'button', class: 'phone-mac', 'aria-label': 'Macs', onclick: openMacs }, el('span', null, dot, macName, icon('chevron-down')))
    : el('div', { class: 'phone-mac' }, el('span', null, dot, macName));
  const top = el('header', { class: 'phone-home-top' }, mac, el('div', { class: 'phone-home-tools' },
    button('phone-icon', 'history', 'History', () => poly.history.open()),
    button('phone-icon', 'view', 'View and filter', event => menu(event.currentTarget, viewItems(), { className: 'phone-view-menu' }), { 'aria-haspopup': 'menu' }),
    button('phone-icon', 'settings', 'Settings', () => commands.run('settings.open'))));
  const offline = el('div', { class: 'offline', role: 'status', hidden: true });
  const blank = el('div', { class: 'phone-blank', hidden: true });
  const dock = el('div', { class: 'phone-dock' },
    el('button', { type: 'button', class: 'phone-new', onclick: () => newChat() }, icon('plus'), el('span', null, 'New chat')),
    button('phone-search', 'search', 'Search', () => commands.run('palette.open')));
  let revoked = Boolean(state.remoteRevoked);
  let listed = false;
  let macs = 2;
  function drawHome() {
    macName.textContent = hostName();
    root.classList.toggle('phone-offline', !state.connected);
    dot.classList.toggle('on', state.connected && !revoked);
    const none = listed && !state.projects.some(project => (project.chats || []).some(item => !item.archived && !item.empty));
    const kind = revoked ? 'revoked' : none ? 'none' : '';
    home.classList.toggle('phone-revoked', revoked);
    if (blank.dataset.kind === kind) return;
    blank.dataset.kind = kind;
    blank.hidden = !kind;
    const act = (className, words, run) => el('button', { type: 'button', class: `btn ${className}`, onclick: run }, words);
    if (kind === 'none') {
      blank.replaceChildren(icon('chat'), el('h1', null, 'No chats yet'), el('p', null, 'Start a conversation with Claude Code, Codex, Antigravity, or any installed CLI on your Mac.'),
        act('btn-primary', 'New chat', () => newChat()));
    } else if (kind === 'revoked') {
      blank.replaceChildren(icon('alert'), el('h1', null, 'Disconnected from Mac'), el('p', null, `This device was signed out or revoked on ${hostName()}. Scan a new QR code to reconnect.`),
        act('btn-primary', 'Pair again', () => (inApp('pairAgain') ? ios('pairAgain') : location.replace('/pair'))),
        ...(inApp('backToMacs') && macs > 1 ? [act('', 'Switch Mac', openMacs)] : []));
    }
  }
  function newChat() {
    commands.run('chat.new');
    // One already open under Home is shown again; the box takes the keys, as on the desktop, while the tap lasts.
    if (!has('chat')) showChat();
    poly.composer?.focus();
  }
  async function signOut() {
    try {
      await poly.post('/api/remote-access/sign-out', {});
      if (inApp('onSessionRevoked')) { revoke(); await ios('onSessionRevoked'); } else location.replace('/pair');
    } catch (error) { toast(error?.message || 'Could not sign out.', { error: true }); }
  }
  function revoke() {
    revoked = true;
    while (levels.length && back({ slide: false }));
    settleSoon();
    drawHome();
  }

  // ---- The chat's header ---------------------------------------------------------------------------------------------------
  const title = el('span', { class: 'phone-title-words' });
  const place = el('span', { class: 'phone-title-place' });
  const count = el('span', { class: 'phone-count', hidden: true });
  const openPanel = id => () => { if (state.project) panel()?.open(id); };
  const bar = el('header', { class: 'phone-bar' }, roundBack(goBack),
    el('button', { type: 'button', class: 'phone-title', 'aria-haspopup': 'menu', onclick: event => chatMenu(event.currentTarget) }, title, place),
    el('div', { class: 'phone-tools' },
      el('button', { type: 'button', class: 'phone-icon', 'aria-label': 'Changes', onclick: openPanel('changes') }, icon('review'), count),
      button('phone-icon', 'folder', 'Files', openPanel('files')),
      button('phone-icon', 'terminal', 'Terminal', () => openTerminal())));
  function openTerminal() { void commands.run('terminal.toggle', { focus: false }); }
  // The title's menu: what the desktop has around a chat (the panel's other tabs, Trace View, Find, the project's actions),
  // the desktop's own menu of the chat, whole, and the Mac's.
  const ICONS = [[/^Compare/, 'compare'], [/^Rename/, 'pencil'], [/^(Un)?pin/i, 'pin'], [/^Mark as/, 'unread'], [/^Switch worktree/, 'branch'], [/^Move to project/, 'folder-move'], [/side chat|main chat/i, 'chat'],
    [/^Fork/, 'fork'], [/^Rewind/, 'history'], [/terminal$/, 'terminal'], [/^Force restart/, 'refresh'], [/rchive chat$/, 'archive'], [/^Delete/, 'trash']];
  const pictured = item => (item?.label && !item.items ? { ...item, icon: ICONS.find(([words]) => words.test(item.label))?.[1] } : item);
  let running = '';
  function chatMenu(anchor) {
    const has = id => { const tab = panelHost.querySelector(`[data-panel-tab="${id}"]`); return Boolean(tab && !tab.hidden); };
    const tab = (id, label, mark, value = '') => (state.project && has(id) ? [{ label, icon: mark, value, run: openPanel(id) }] : []);
    const actions = state.project?.actions || [];
    const { chatId } = state;
    menu(anchor, [
      ...tab('agents', 'Agents', 'people', running), ...tab('checks', 'Checks', 'check-round'), ...tab('brief', 'Brief', 'file'), ...tab('ports', 'Ports', 'plug'),
      ...(chatId ? [{ label: 'Trace View', icon: 'trace', run: () => commands.run('chat.trace') }, { label: 'Find in Chat', icon: 'search', run: () => commands.run('chat.find') }] : []),
      ...(actions.length ? [{ label: `Run ${actions[0].name}`, icon: 'run', run: () => runAction(actions[0]) }] : []),
      ...(actions.length > 1 ? [{ label: 'Actions', items: actions.map(action => ({ label: action.name, title: action.command, run: () => runAction(action) })) }] : []),
      '-', ...(chatId ? chatMenuItems(anchor, chatId, shell.sideItem(chatId)) || [] : []).map(pictured), '-',
      { label: 'Settings', icon: 'settings', run: () => commands.run('settings.open') },
      { label: 'Appearance', icon: 'contrast', run: () => poly.settings.open('appearance') },
      ...(inApp('backToMacs') && macs > 1 ? [{ label: 'Switch Mac', icon: 'laptop', run: openMacs }] : []),
      { label: 'Sign out', icon: 'sign-out', danger: true, run: signOut },
    ], { className: 'phone-chat-menu' });
  }
  let changes = '';
  function drawBar() {
    const summary = state.chatId ? shell.chatSummary(state.chatId) : null;
    const project = state.project;
    title.textContent = state.chat?.title || summary?.title || 'New chat';
    const checkout = summary?.checkout || state.chat?.checkout;
    place.textContent = [project?.name, project?.connection && machineName(project.connection), checkout?.tree?.name || checkout?.branch || checkout?.commit].filter(Boolean).join(' · ');
    count.textContent = changes;
    count.hidden = !changes;
  }

  // The stack changes before a slide ends. A chat or side chat left behind may still have a live tab.
  let frontPage = null;
  let lifetime;
  function showPage(page, renew = false) {
    if (page === frontPage && !renew) return;
    frontPage = page;
    lifetime?.abort();
    lifetime = page ? new AbortController() : null;
    shell.phonePage = page && { node: page.node, signal: lifetime.signal };
  }

  function draw() {
    if (!on) return;
    showPage(topPage());
    drawHome();
    drawBar();
    for (const level of levels) { if (level.panel) overChat.drawPanel(); else if (level.tab) overChat.drawTab(level); }
  }

  // ---- On and off ------------------------------------------------------------------------------------------------------------
  // The phone's own parts are in the page only while its layout is on: the desktop has none of them to hide.
  function arrange() {
    if (on) { home.prepend(top, offline, blank); home.append(dock); chat.prepend(bar); chat.before(scrim); }
    else for (const node of [top, offline, blank, dock, bar, scrim]) node.remove();
    overChat.arrange(on);
    if (on) dialogs.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['open'] }); else dialogs.disconnect();
  }
  home.querySelector('.history').addEventListener('click', event => { if (on && event.target.closest('.history-head > .icon-btn:first-child')) { event.stopPropagation(); goBack(); } }, true);
  // A finger has no hover, yet WebKit leaves `:hover` on what was last touched, so that a button tapped stays lit: on a touch
  // screen the page's hover rules are out while the phone's layout is on, those of a sheet loaded later too (`load`).
  const HOVER = ':hover', NEVER = ':not(*)', hovers = [];
  const calm = sheet => {
    const walk = rules => { for (const rule of rules) { if (rule.selectorText?.includes(HOVER)) { hovers.push([rule, rule.selectorText]); rule.selectorText = rule.selectorText.replaceAll(HOVER, NEVER); } if (rule.cssRules) walk(rule.cssRules); } };
    if (sheet?.cssRules) walk(sheet.cssRules);
  };
  const noHover = phone => {
    if (!phone) for (const [rule, words] of hovers.splice(0)) rule.selectorText = words;
    else if (window.matchMedia('(hover: none)').matches && !hovers.length) for (const sheet of document.styleSheets) calm(sheet);
  };
  document.head.addEventListener('load', event => { if (hovers.length && event.target.sheet) calm(event.target.sheet); }, true);
  const viewport = document.querySelector('meta[name="viewport"]');
  viewport.dataset.own = viewport.content;
  function switchOn(now) {
    if (now === on) return;
    on = now;
    noHover(on);
    // Safari draws the page larger when a field of under 16 px is typed in, which code at the user's size is.
    viewport.content = on ? `${viewport.dataset.own}, maximum-scale=1` : viewport.dataset.own;
    document.querySelector('.settings-page .back-row')?.click();
    if (!on) {
      showPage(null);
      finishSlide();
      for (const level of levels.splice(0)) { if (level.tab) overChat.leave(level); level.node?.classList.remove('phone-page'); level.node?.style.removeProperty('z-index'); }
      over.clear();
      finding = null;
      for (const node of [home, chat, panelHost]) away(node, false);
      arrange();
    } else {
      arrange();
      away(chat, true);
      settle();
      draw();
    }
    shell.emit('layout');
  }
  poly.on('phone', switchOn);
  shell.ready.then(() => {
    // The desktop's panel and the file in front stay from one start to the next; the phone starts at Home, or at a link's
    // chat, with nothing over it.
    if (on) { if (panel()?.isOpen()) panel().toggle(); toChatTab(); if (has('chat')) asNew(); }
    ready = true;
    follow();
  });
  let last = null;
  let parted = false;
  // At once, so that the chat opened in its place is not taken for one that is read.
  poly.on('chat-gone', () => { if (!on) return; parted = true; if (has('chat')) leaveChat(); });
  poly.on('route', ({ chatId, projectId } = {}) => {
    if (poly.composer?.box) box ||= mountBox({ back: goBack });
    const made = last && !last.chatId && chatId && last.projectId === projectId;
    if (on && last && (last.chatId !== chatId || last.projectId !== projectId)) showPage(null);
    last = { chatId, projectId };
    changes = '';
    if (!on) return;
    if (parted) { parted = false; draw(); return; }
    if (!ready) { draw(); return; }
    if (!has('chat')) { toChatTab(); showChat(); }
    else {
      if (!made) { closePages(); toChatTab(); }
      // From a chat to a new one (Search's New Chat): the chat goes, and the new one comes up over Home.
      if (box?.isNew() && !rises(chat)) { drop(chatLevel); showChat(); } else asNew();
    }
    draw();
  });
  poly.on('deep-link', () => { if (on) { closePages(); showChat(); } });
  for (const type of ['tabs', 'layout']) poly.on(type, () => { if (ready) follow(); });
  poly.on('tab-look', draw);
  poly.on('remote-session', session => { if (session.hostName) poly.store.set('phone-host', session.hostName); draw(); });
  poly.on('remote-revoked', () => { if (on) revoke(); });
  poly.on('index', () => { listed = true; draw(); });
  for (const type of ['summary', 'chat', 'agents']) poly.on(type, () => { if (on && has('chat') && ready) asNew(); draw(); });
  poly.on('panel-badge', data => { if (data?.id === 'changes') { changes = data.text || ''; draw(); } else if (data?.id === 'agents') running = data.text || ''; });
  if (inApp('hosts')) ios('hosts').then(count => { macs = Number(count) || 1; });
  switchOn(shell.phone);
}
