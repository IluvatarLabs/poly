// Interactive overlays loaded lazily on first use (`core.js` `hand`): modal dialogs, context menus, tab menus
// (rename, pin, close all), pane + menus, tab drag helpers, and the ⌘/ shortcut sheet (`keys.js`).
import { poly, shell, el, icon, keyLabel, place, viewRoom, state, commands, fail, focusBefore, returnFocus, chatOfTab, tabRecords, paneHolding, recordLayout, liveIn, splitTab, maximizePane, restorePanes, frontOf, closableIn, closeMany, chatMenuOf, chatRenameOf, keepTab, contentPins, toggleContentPin, closeByOwner, closeOwnChat, canReopenTab, reopenTab, shownTitle, nameTab, drawItem, bringFront, currentLayout, leavesOf, placeTab, changed, openToSide, newChatToSide, openableChats } from '../core.js';
import { splitOpens } from '../settings.js';

// Its look comes first: the module is handed out once its sheet has come (`hand.css`), so nothing it draws shows unstyled.
await new Promise((resolve, reject) => {
  const link = el('link', { rel: 'stylesheet', href: poly.url('/final-frame/hand.css') });
  link.onload = resolve;
  link.onerror = () => { link.remove(); reject(new Error('Menus and dialogs could not load their styles.')); };
  document.head.append(link);
});

// A modal dialog built from its parts. `onSubmit` returns what the dialog resolves with, or throws to keep it open
// with its error shown; Cancel and Esc resolve with null. Each is a native <dialog>, so focus stays inside it.
// Return presses the focused button: the primary action, or Cancel where `focusCancel` is set (such as deletions).
// One opened over another (a confirm over the dialog that asked it, a folder chosen for Edit project) puts the one under
// it out of sight while it is up, where that one is a form (`hand.css`), so that one dialog shows; the one under it keeps
// what was typed and comes back as this one closes. Then, where the focus did not come back into it by itself, it is put
// back (`refocus`) on the control of it that last had the focus (`focusOf`), else on its first field: at once where the
// one under it was not saving, and where it was (this one asked from its Save, which is off meanwhile), once that Save
// has ended and is on again (`saving`, `waited`), whether it stays open with its words or the person is back at it. One
// with no form of its own (History's full view) stays in sight. One with none under it gives the focus back where it was
// before it opened, by the page's one rule (`core.js` `returnFocus`), before its answer is acted on: the message box if the
// person was typing there, never the menu's item it was opened from.
const FIELDS = 'input:not([type="checkbox"]), textarea, select';
const focusOf = new WeakMap();
const saving = new WeakSet();
const waited = new WeakSet();
const takes = node => Boolean(node?.isConnected) && !node.disabled && node.getClientRects().length > 0;
function refocus(under, back) {
  if (!under.open || (under.contains(document.activeElement) && document.activeElement !== under)) return;
  const target = back && under.contains(back) && takes(back) ? back : [...under.querySelectorAll(FIELDS)].find(takes);
  target?.focus({ preventScroll: true });
}
export function dialog({ title, body = [], submit = 'OK', cancel = 'Cancel', danger = false, focusCancel = false, className = '', onSubmit = () => true, extra = [], onOpen = null }) {
  const under = [...document.querySelectorAll('dialog[open]')].pop() || null;
  const back = under ? focusOf.get(under) || (under.contains(document.activeElement) ? document.activeElement : null) : null;
  return new Promise(resolve => {
    const error = el('p', { class: 'dialog-error', role: 'alert', hidden: true });
    const primary = el('button', { type: 'submit', class: `btn ${danger ? 'btn-danger' : 'btn-primary'}` }, submit);
    const dismiss = cancel ? el('button', { type: 'button', class: 'btn', onclick: () => finish(null) }, cancel) : null;
    const form = el('form', { class: 'dialog-form', method: 'dialog' },
      el('h2', { class: 'dialog-title' }, title), ...[body].flat(), error,
      el('div', { class: 'dialog-actions' }, ...[extra].flat(), el('span', { class: 'spacer' }), dismiss, primary));
    const node = el('dialog', { class: `dialog ${className}`.trim() }, form);
    const home = under ? null : focusBefore(node);
    node.addEventListener('focusin', event => focusOf.set(node, event.target));
    let done = false;
    function finish(value) {
      if (done) return;
      done = true;
      under?.classList.remove('dialog-covered');
      node.close();
      node.remove();
      if (!under) returnFocus(home);
      resolve(value);
      // The one under it saving: its own Save's end puts the focus back. Else after it has run on this answer.
      if (under && saving.has(under)) waited.add(under);
      else if (under) setTimeout(() => refocus(under, back));
    }
    form.addEventListener('submit', async event => {
      event.preventDefault();
      if (event.submitter && event.submitter !== primary) return;
      primary.disabled = true;
      error.hidden = true;
      saving.add(node);
      // A failure marked `stay` keeps the dialog as it is and says nothing: a sheet's Cancel over it returns to the form.
      try { finish(await onSubmit(form)); }
      catch (failure) { if (!failure?.stay) { error.textContent = failure?.message || String(failure); error.hidden = false; } }
      finally {
        saving.delete(node);
        primary.disabled = false;
        if (waited.delete(node)) refocus(node, focusOf.get(node));
      }
    });
    node.addEventListener('cancel', event => { event.preventDefault(); finish(null); });
    // Esc cancels here and goes no further, so it does not also deny an approval or stop a turn.
    node.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      finish(null);
    });
    document.body.append(node);
    node.showModal();
    under?.classList.add('dialog-covered');
    // Track whether `onOpen` itself placed focus inside the form (`showModal()` automatically focuses the first
    // focusable descendant, which may be an `extra` button or radio rather than the intended default control).
    let openFocused = false;
    if (onOpen) {
      const prev = document.activeElement;
      if (prev instanceof HTMLElement && form.contains(prev)) prev.blur();
      onOpen(node, finish);
      openFocused = Boolean(document.activeElement && document.activeElement !== node && form.contains(document.activeElement));
    }
    // Keep the active ("In use") key row visible when a scrollable multi-key provider list opens or switches provider/plan
    // in a short window without stealing focus from the dialog's initial field.
    const revealActiveKey = () => {
      for (const list of form.querySelectorAll('.provider-key-list')) {
        if (list.scrollTop > 0 || list.scrollHeight <= list.clientHeight) continue;
        const active = [...list.querySelectorAll('.provider-key')].find(row => /^In use\b/i.test(row.querySelector('.provider-key-state')?.textContent?.trim() || ''));
        active?.scrollIntoView({ block: 'nearest' });
      }
    };
    if (node.classList.contains('settings-dialog')) {
      requestAnimationFrame(revealActiveKey);
      form.addEventListener('change', event => {
        if (event.target?.tagName === 'SELECT') requestAnimationFrame(revealActiveKey);
      });
    }
    if (!openFocused) {
      const first = form.querySelector('input:not([type="checkbox"]), textarea, select');
      if (first) { first.focus(); first.select?.(); }
      else (focusCancel && dismiss ? dismiss : primary).focus();
    }
  });
}
export const confirm = ({ title, body = '', confirm: label = 'OK', danger = false }) =>
  dialog({ title, body: body ? el('p', { class: 'dialog-body' }, body) : [], submit: label, danger, focusCancel: danger }).then(Boolean);
// `stem`: how much of the value starts selected, a file's name without its extension, as Finder's rename selects it.
export function prompt({ title, value = '', placeholder = '', submit = 'Save', stem = value.length }) {
  const input = el('input', { class: 'input', value, placeholder, autocomplete: 'off' });
  input.spellcheck = false;
  input.select = () => input.setSelectionRange(0, stem);
  return dialog({ title, body: input, submit, onSubmit: () => input.value.trim() });
}

// A menu anchored at an element or point (a context menu event, or `{ x, y }`). Items are `{ label, detail?, value?, key?,
// danger?, checked?, keepOpen?, disabled?, reason?, title?, run }`, where `detail` is a line under the label, `value` a
// short word at the row's right end (a count, a submenu's choice now: never a second line for one word), and `reason`
// is why a disabled item cannot run, its line under the label at full strength (Orca's `NativeChatContextMenuItems`:
// a disabled row cannot show a button's tooltip, so its reason sits under the label); null or '-' draws
// a separator. Stays open until selection, Esc, or pointerdown outside it, then gives the focus back where it was before
// the menu opened (`core.js` `returnFocus`: the message box if the person was typing there, not the ⋯ or the row that was
// clicked), unless its item put the focus somewhere of its own (a field, a dialog), or names where it goes after (`focus`,
// a terminal's own items: the terminal they act on, which a right-click focused first and so cannot be told apart from
// where the browser gives it back). Uses a
// manual popover dismissed on pointerdown outside: browser light-dismiss closes on pointerup, which would immediately
// close a right-click menu opened on pointerdown. Esc closes it and stops propagation so it does not also deny an
// approval or stop a turn. An item may also be `{ heading }` (non-focusable section label) or `{ label, items }`
// (nested submenu opened by hover, →, or Return and closed by ← or Esc), and any item may carry `mark` (a node drawn
// before its label, such as a tag dot or agent icon). Clicking an item closes the menu unless `keepOpen: true` is set,
// in which case checkable items flip in place and run without dismissing the popover. A checkable item with `box: true`
// is a setting, drawn as a checkbox, empty while off (figures 5 and 6's "Always switch automatically"). `whole: true`
// sizes the menu to its longest words, to the window's width, rather than cutting them at 320 px (figures 5 and 6).
let openMenu = null;
let openAnchor = null;
// A checkable item's slot: a checkbox for a setting (`box`), else the tick alone while checked.
const checkMark = item => (item.box ? el('span', { class: 'menu-box' }, item.checked === true ? icon('check') : null)
  : item.checked === 'mixed' ? icon('minus') : item.checked ? icon('check') : null);
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || event.defaultPrevented || !openMenu?.isConnected) return;
  event.preventDefault();
  // Esc closes the deepest open submenu first, then the menu.
  if (openMenu.closeSubmenu?.()) return;
  openMenu.hidePopover();
}, true);
document.addEventListener('pointerdown', event => {
  if (openMenu?.isConnected && !openMenu.contains(event.target)) {
    if (openAnchor instanceof Element && event.target instanceof Node && openAnchor.contains(event.target)) {
      poly.ui.noteToggleDismissed(openAnchor);
    }
    openMenu.hidePopover();
  }
}, true);
export function menu(anchor, items, { whole = false, className = '' } = {}) {
  if (poly.ui.wasToggleDismissed(anchor)) return () => {};
  const node = el('div', { class: `menu has-scroll${whole ? ' menu-whole' : ''}${className ? ` ${className}` : ''}`, role: 'menu', popover: 'manual' });
  // Where the focus goes back as it closes (`focusBefore`), and the element the browser itself gives it back to as the
  // popover hides (the one focused as it opened: a clicked ⋯ or row in Chromium).
  const home = focusBefore(node);
  const opener = document.activeElement;
  const rootBody = el('div', { class: 'menu-scroll' });
  node.append(rootBody);
  // The chosen item's `focus`, given once the menu has closed.
  let after = null;
  // Each level's buttons, and the submenus open now, outermost first: `{ box, opener, level }`.
  const levels = new Map();
  const open = [];
  function closeFrom(level) {
    while (open.length && open[open.length - 1].level >= level) {
      const sub = open.pop();
      sub.opener.setAttribute('aria-expanded', 'false');
      sub.box.remove();
    }
  }
  function openSubmenu(opener, list, level, focus) {
    if (open.some(sub => sub.opener === opener)) {
      if (focus) levels.get(open.find(sub => sub.opener === opener).box)?.find(button => !button.disabled)?.focus({ preventScroll: true });
      return;
    }
    closeFrom(level);
    const box = el('div', { class: 'menu menu-sub has-scroll', role: 'menu' });
    const subBody = el('div', { class: 'menu-scroll' });
    box.append(subBody);
    fill(box, subBody, list, level);
    node.append(box);
    open.push({ box, opener, level });
    opener.setAttribute('aria-expanded', 'true');
    // At the right of its item, else at the left of its menu where the window has no room (macOS's own submenus).
    const at = opener.getBoundingClientRect();
    const parent = opener.closest('.menu').getBoundingClientRect();
    const size = box.getBoundingClientRect();
    let x = parent.right - 4;
    if (x + size.width > innerWidth - 8) x = Math.max(8, parent.left - size.width + 4);
    const room = viewRoom();
    const y = room.push + Math.max(room.top + 8, Math.min(at.top - 5, room.bottom - size.height - 8));
    // On the phone, where neither side has room, over its menu from the item down.
    if (shell.phone) x = Math.min(parent.left + 16, innerWidth - size.width - 8);
    box.style.setProperty('left', `${x}px`);
    box.style.setProperty('top', `${y}px`);
    if (focus) levels.get(box)?.find(button => !button.disabled)?.focus({ preventScroll: true });
  }
  function fill(box, container, list, level) {
    const buttons = [];
    // Where any item of a menu can be ticked or carries a mark, every item in that level keeps the slot, so labels align.
    const gutter = list.some(item => item && typeof item === 'object' && Object.hasOwn(item, 'checked'));
    const markGutter = list.some(item => item && typeof item === 'object' && item.mark instanceof Node);
    for (const item of list) {
      if (!item || item === '-') { if (container.lastChild && !container.lastChild.classList.contains('menu-separator')) container.append(el('div', { class: 'menu-separator', role: 'separator' })); continue; }
      if (Object.hasOwn(item, 'heading')) { container.append(el('div', { class: 'menu-heading', role: 'presentation' }, item.heading)); continue; }
      const checkable = Object.hasOwn(item, 'checked');
      const nested = Array.isArray(item.items);
      const checkSlot = checkable || gutter ? el('span', { class: 'menu-check' }, checkable ? checkMark(item) : null) : null;
      const button = el('button', {
        type: 'button', class: `menu-item${item.danger ? ' danger' : ''}${item.reason ? ' is-reason' : ''}`, role: checkable ? 'menuitemcheckbox' : 'menuitem',
        'aria-checked': checkable ? (item.checked === 'mixed' ? 'mixed' : String(Boolean(item.checked))) : null, 'aria-haspopup': nested ? 'menu' : null, 'aria-expanded': nested ? 'false' : null,
        disabled: Boolean(item.disabled || item.reason), title: item.title || (item.reason ? `${item.label}: ${item.reason}` : null),
        onclick: () => {
          if (nested) { openSubmenu(button, item.items, level + 1, true); return; }
          if (item.keepOpen) {
            if (checkable) {
              item.checked = item.checked !== true;
              button.setAttribute('aria-checked', String(item.checked));
              if (checkSlot) checkSlot.replaceChildren(...[checkMark(item)].filter(Boolean));
            }
            item.run?.(item.checked);
            return;
          }
          after = typeof item.focus === 'function' ? item.focus : null;
          node.hidePopover();
          item.run?.();
        },
        onpointerenter: event => {
          // A finger opens a submenu by its tap alone: what comes up under it as it lands would take the tap.
          if (event.pointerType === 'touch') return;
          if (nested && !item.disabled) openSubmenu(button, item.items, level + 1, false);
          else closeFrom(level + 1);
        },
      }, checkSlot,
      markGutter ? el('span', { class: 'menu-mark' }, item.mark instanceof Node ? item.mark : null) : null,
      el('span', { class: 'menu-label' }, el('span', { class: 'menu-name' }, item.label), item.detail || item.reason ? el('span', { class: 'menu-detail' }, item.reason || item.detail) : null),
      item.value ? el('span', { class: 'menu-key menu-value' }, item.value) : null,
      item.key ? el('kbd', { class: 'menu-key' }, keyLabel(item.key)) : null,
      nested ? el('span', { class: 'menu-more' }, icon('chevron-right')) : item.icon ? el('span', { class: 'menu-icon' }, icon(item.icon)) : null);
      button.dataset.level = String(level);
      buttons.push(button);
      container.append(button);
    }
    if (container.lastChild?.classList.contains('menu-separator')) container.lastChild.remove();
    levels.set(box, buttons);
  }
  fill(node, rootBody, items, 0);
  node.closeSubmenu = () => {
    if (!open.length) return false;
    const sub = open[open.length - 1];
    closeFrom(sub.level);
    sub.opener.focus({ preventScroll: true });
    return true;
  };
  node.addEventListener('keydown', event => {
    const box = document.activeElement?.closest?.('.menu');
    const buttons = levels.get(box) || [];
    const enabled = buttons.filter(button => !button.disabled);
    const at = enabled.indexOf(document.activeElement);
    const level = Number(document.activeElement?.dataset?.level || 0);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      enabled[(at + (event.key === 'ArrowDown' ? 1 : -1) + enabled.length) % enabled.length]?.focus();
    } else if (event.key === 'ArrowRight' && document.activeElement?.getAttribute('aria-haspopup') === 'menu') {
      event.preventDefault();
      document.activeElement.click();
    } else if (event.key === 'ArrowLeft' && level > 0) {
      event.preventDefault();
      const sub = open.find(item => item.level === level);
      closeFrom(level);
      sub?.opener.focus({ preventScroll: true });
    }
  });
  let disposeOverlay = null;
  const close = () => {
    disposeOverlay?.();
    disposeOverlay = null;
    if (node.isConnected) node.hidePopover();
  };
  node.addEventListener('toggle', event => {
    if (event.newState !== 'closed') return;
    disposeOverlay?.();
    disposeOverlay = null;
    closeFrom(1);
    // Left as it was drawn: a mark left on it would have its row read as changed at the next live update, and drawn anew.
    if (anchor instanceof Element) { if (marked) anchor.setAttribute('aria-expanded', 'false'); else anchor.removeAttribute('aria-expanded'); }
    const at = document.activeElement;
    if (after) after();
    else if (!at || at === document.body || node.contains(at) || at === opener) returnFocus(home);
    node.remove();
    if (openMenu === node) { openMenu = null; openAnchor = null; }
  });
  // While a modal dialog is open (opened via `showModal`) everything outside it is inert, so a menu opened from inside
  // it is mounted inside the dialog (e.g., the color picker menu); popovers still render in the top layer as usual.
  const from = anchor instanceof Element ? anchor : anchor?.target instanceof Element ? anchor.target : null;
  let modal = null;
  try { modal = from?.closest('dialog:modal') || null; } catch { modal = from?.closest('dialog[open]') || null; }
  if (openMenu?.isConnected) openMenu.hidePopover();
  (modal || document.body).append(node);
  node.showPopover();
  openMenu = node;
  openAnchor = anchor instanceof Element ? anchor : null;
  const placeOpts = { scrollEl: rootBody, prefer: 'below' };
  place(node, anchor, placeOpts);
  disposeOverlay = poly.ui.bindOverlay(node, anchor, {
    onClose: close,
    onReposition: () => {
      place(node, anchor, placeOpts);
      closeFrom(1);
    },
    closeOnScroll: true,
    closeOnTab: true,
  });
  const marked = anchor instanceof Element && anchor.hasAttribute('aria-expanded');
  if (anchor instanceof Element) anchor.setAttribute('aria-expanded', 'true');
  levels.get(node).find(button => !button.disabled)?.focus({ preventScroll: true });
  return close;
}

// `before`: items of a phone's page ahead of the tab's own (`mobile-pages.js`).
export function tabMenu(event, id, { pane = false, before = [] } = {}) {
  if (poly.ui.wasToggleDismissed(event)) return;
  const record = tabRecords.get(id);
  const leaf = record && paneHolding(recordLayout(record), id);
  if (!leaf) return;
  // Split (⌘\, ⌥⌘\): splitting a terminal or browser tab opens a fresh sibling pane; a multi-tab pane moves the tab into
  // a new pane; a 1-tab pane offers a submenu choosing what to open in the new split pane.
  const direct = Boolean(record.split || liveIn(leaf).length > 1);
  const split = shell.phone ? [] : direct
    ? [
      { label: 'Split right', key: commands.keyLabel('tab.split-right'), run: () => splitTab(record.id, 'right') },
      { label: 'Split down', key: commands.keyLabel('tab.split-down'), run: () => splitTab(record.id, 'down') },
    ]
    : [
      { label: 'Split right', key: commands.keyLabel('tab.split-right'), items: splitItems(leaf, 'right') },
      { label: 'Split down', key: commands.keyLabel('tab.split-down'), items: splitItems(leaf, 'down') },
    ];
  // The pane's ⋯ adds pane-level actions: Maximize or Restore (⇧⌘F), and its tabs by name when it holds more than one
  // so any scrolled-out tab is one click away.
  const full = currentLayout().view === 'full';
  const others = liveIn(leaf).map(entry => tabRecords.get(entry.id)).filter(Boolean);
  const paneItems = pane ? ['-', full
    ? { label: 'Restore pane', key: commands.keyLabel('view.full'), run: () => restorePanes() }
    : { label: 'Maximize pane', key: commands.keyLabel('view.full'), disabled: leavesOf(currentLayout().root).filter(item => liveIn(item).length).length < 2, run: () => maximizePane(leaf) },
  ...(others.length > 1 ? ['-', ...others.map(other => ({ label: shownTitle(other), checked: other.id === frontOf(leaf), run: () => { bringFront(other.id); other.focus?.(); } }))] : [])] : [];
  // Standard tab close actions (close others, close to the right, close all); each skips pinned and non-closable tabs.
  const closing = [
    { label: 'Reopen closed tab', key: commands.keyLabel('tab.reopen'), disabled: !canReopenTab(), run: () => reopenTab() },
    '-',
    { label: 'Close other tabs', key: commands.keyLabel('tab.close-others'), disabled: !closableIn(leaf, record.id, 'others').length, run: () => closeMany(closableIn(leaf, record.id, 'others')) },
    { label: 'Close to the right', disabled: !closableIn(leaf, record.id, 'right').length, run: () => closeMany(closableIn(leaf, record.id, 'right')) },
    { label: 'Close all tabs', disabled: !closableIn(leaf, record.id, 'all').length, run: () => closeAllIn(leaf) },
  ];
  if (record.kind === 'chat') {
    // A chat's own menu (`chatOfTab`), with Content width, Split right/down, and Close (or Hide chat tab for the
    // primary chat when another visible tab is open, avoiding accidental closes into an empty workspace).
    const chatId = chatOfTab(record);
    const widthItem = shell.chatWidthItem ? [shell.chatWidthItem(chatId, record.body)] : [];
    const hasOtherVisible = leavesOf(currentLayout().root).some(each => !each.hidden && liveIn(each).some(entry => entry.id !== 'chat'));
    const close = record.closable
      ? [{ label: 'Close', key: '⌘W', run: () => closeByOwner(record.id) }]
      : record.id === 'chat' && hasOtherVisible
        ? [{ label: 'Hide chat tab', run: () => closeOwnChat(record) }]
        : [];
    // Pane-level items after the chat's (including Delete), matching how a file tab's menu ends.
    if (chatId && chatMenuOf) chatMenuOf(event, chatId, [...(widthItem.length ? ['-', ...widthItem] : []), '-', ...split, '-', ...close, ...closing], paneItems);
    else menu(event, [...widthItem, ...(widthItem.length ? ['-'] : []), ...split, '-', ...close, ...closing, ...paneItems]);
    return;
  }
  // A tab's own items, which may come as a promise (a changed file's diff asks Files for the file's menu).
  let own = [];
  try { own = record.menu?.() || []; } catch (error) { fail(error); }
  Promise.resolve(own).catch(error => { fail(error); return []; }).then(items => {
    const mine = Array.isArray(items) ? items : [];
    // Tab-specific items first (e.g., file options and menu), then pane-level actions.
    menu(event, [...before, ...(mine.length ? [...mine, '-'] : []), ...split, '-',
      ...(record.preview ? [{ label: 'Keep open', run: () => keepTab(record) }] : []),
      // A tab that renames its chat has the chat's own Rename chat… among its items.
      ...(record.rename ? [] : [{ label: 'Rename tab', run: () => renameInPlace(record) }]),
      { label: record.pinned ? 'Unpin tab' : 'Pin tab', run: () => pinTab(record, !record.pinned) },
      // Side chats (`agentKind === 'side'`, or `kind === 'side'`) already carry `Pin chat` / `Unpin chat` in their own
      // menu (`projects.js` `sideChatItems`), so omit the redundant `Pin to sidebar` item just as `chat` tabs do.
      ...(record.kind === 'side' || record.agentKind === 'side' ? [] : [{ label: contentPins.some(pin => pin.id === id && pin.chat === record.chat) ? 'Unpin from sidebar' : 'Pin to sidebar',
        run: () => toggleContentPin(record) }]),
      '-', { label: 'Close', key: '⌘W', disabled: !record.closable, run: () => closeByOwner(record.id) }, ...closing, ...paneItems]);
  });
}

// Inline tab rename: Return or blur commits the name, Esc reverts, and an empty name restores the default title.
// For a chat tab, renames the underlying chat (`projects.js` `setChatTitle`), keeping the existing title if cleared.
export function renameInPlace(record) {
  if (record.renaming || tabRecords.get(record.id) !== record) return;
  // A phone has no row of tabs to write in: the name is asked for in a sheet.
  if (shell.phone) {
    prompt({ title: 'Rename tab', value: shownTitle(record), placeholder: record.title }).then(name => {
      if (typeof name === 'string' && tabRecords.get(record.id) === record) nameTab(record, name === record.title ? '' : name);
    }, fail);
    return;
  }
  const chatId = record.kind === 'chat' ? chatOfTab(record) : null;
  if (record.kind === 'chat' && (!chatId || !chatRenameOf)) return;
  record.renaming = true;
  const { label } = record.parts;
  const field = el('input', { class: 'rename-field pane-tab-field', value: shownTitle(record), placeholder: record.title, 'aria-label': chatId || record.rename ? 'Chat title' : 'Tab title', autocomplete: 'off' });
  field.spellcheck = false;
  let done = false;
  // The tab does not drag while it is renamed, so that a press and drag in its field selects the name's letters, as a
  // field does (the tab is draggable, core.js `makeTabItem`, and a drag from inside it would carry the tab away).
  record.item.draggable = false;
  const finish = save => {
    if (done) return;
    done = true;
    record.renaming = false;
    record.item.draggable = true;
    const focused = document.activeElement === field;
    field.replaceWith(label);
    const value = field.value.trim();
    if (chatId || record.rename) {
      if (save && value && value !== record.title) Promise.resolve(chatId ? chatRenameOf(chatId, value) : record.rename(value)).catch(fail);
      drawItem(record);
    } else if (save && value !== shownTitle(record)) nameTab(record, value === record.title ? '' : value);
    else drawItem(record);
    if (focused && record.item.isConnected) record.item.focus({ preventScroll: true });
  };
  // The field's keys and pointer are its own: not the tab's Return, arrows or drag, nor a key of the page's.
  field.addEventListener('keydown', event => {
    event.stopPropagation();
    if (event.key === 'Enter') { event.preventDefault(); finish(true); } else if (event.key === 'Escape') { event.preventDefault(); finish(false); }
  });
  for (const type of ['pointerdown', 'mousedown', 'click', 'dblclick', 'auxclick']) field.addEventListener(type, event => event.stopPropagation());
  field.addEventListener('blur', () => finish(true));
  label.replaceWith(field);
  bringFront(record.id);
  field.focus();
  field.select();
}
// "Close all tabs" confirms once before closing.
async function closeAllIn(leaf) {
  const ids = closableIn(leaf, null, 'all');
  if (!ids.length) return;
  // Where files among them have unsaved edits, their question is the one asked (`closeMany`, the file's `closeDoc`).
  const unsaved = ids.some(id => tabRecords.get(id)?.unsaved?.());
  if (!unsaved && !(await confirm({ title: 'Close all tabs?', body: 'This closes the pane’s unpinned tabs.', confirm: 'Close' }))) return;
  await closeMany(closableIn(leaf, null, 'all'));
}
// "New terminal in ›": the project's folders, the chat's own first, when it has more than one.
function terminalIn(open) {
  const folders = state.project?.folders || [];
  if (folders.length < 2) return [];
  const bare = path => path.replace(/\/+$/, '');
  const own = bare(String((state.chat?.id === state.chatId && state.chat?.cwd) || state.project.path || ''));
  const label = path => folders.find(folder => bare(folder.path) === path)?.name || path.split('/').pop() || path;
  return [{ label: 'New terminal in', items: [
    { label: label(own), title: own, run: () => open() },
    ...folders.filter(folder => bare(folder.path) !== own).map(folder => ({
      label: label(bare(folder.path)), title: folder.path, disabled: folder.available === false, run: () => open(folder.path),
    })),
  ] }];
}
// A pane's + ("New tab") menu, and the header's while the chat stands alone: New terminal, New terminal in › (the
// project's folders, the chat's first, when it has more than one), Open file…; everything opens in that pane.
export function newTabMenu(anchor, paneId) {
  const project = state.project;
  const items = [];
  // Re-open the closed chat tab in this pane.
  const own = paneHolding(currentLayout(), 'chat')?.tabs.find(entry => entry.id === 'chat');
  if (own?.closed) items.push({ label: 'Chat', run: () => {
    shell.tabs.reopenChat();
    const target = leavesOf(currentLayout().root).find(leaf => leaf.id === paneId);
    if (target) placeTab('chat', { type: 'into', leaf: target });
  } }, '-');
  items.push({ label: 'New terminal', key: commands.keyLabel('terminal.new'), run: () => poly.workbench?.terminal({ pane: paneId }) });
  if (project) items.push({ label: 'New file browser', key: commands.keyLabel('file.browse'), run: () => commands.run('file.browse', { pane: paneId }) });
  // The browser tab, in the Mac app (`browser.js`); the backup's browser is the one it runs in.
  if (poly.browser?.available) items.push({ label: 'New browser tab', key: commands.keyLabel('tab.new'), run: () => poly.browser.open({ pane: paneId }) });
  if (project) items.push({ label: 'Compare agents…', key: commands.keyLabel('chat.compare'), run: () => poly.commands.run('chat.compare') });
  items.push(...terminalIn(folder => poly.workbench?.terminal({ pane: paneId, folder })));
  // Open an untitled document in this pane (`workbench.js` `file.new`).
  if (commands.list().some(item => item.id === 'file.new')) items.push({ label: 'New file', key: commands.keyLabel('file.new'), run: () => commands.run('file.new', { pane: paneId }) });
  items.push({ label: 'Open file…', key: commands.keyLabel('file.find'), run: () => poly.workbench?.quickOpen?.({ pane: paneId }) });
  // Open a side chat in this pane, choosing its agent as the header menu offers (`shell.sideItem`, `shell.js`).
  const side = commands.list().find(item => item.id === 'openSideChat');
  const here = { pane: paneId };
  if (side) items.push(...(shell.sideItem ? shell.sideItem(state.chatId, here) : [{ label: 'New side chat', key: commands.keyLabel('openSideChat'), disabled: !side.enabled, run: () => commands.run('openSideChat', { where: here }) }]));
  return menu(anchor, items);
}

// Items to open in a brand-new split pane (`right` or `down`) beside `leaf` when splitting a 1-tab pane. Each that
// Settings' "Split opens" can name carries its `id` there (`settings.js` `splitChoices`); New side chat also its `go`, a
// side chat of the chat's own agent as ⌥⌘S opens one, where its item lists the agents.
function splitItems(leaf, side = 'right') {
  const leafId = leaf?.id;
  const resolveLeaf = () => leavesOf(currentLayout().root).find(item => item.id === leafId) || null;
  const edgeTarget = () => {
    const targetLeaf = resolveLeaf();
    return targetLeaf ? { type: 'edge', leaf: targetLeaf, side, room: true } : null;
  };
  const project = state.project;
  const items = [];
  items.push({ id: 'chat', label: 'New chat', run: () => Promise.resolve(newChatToSide(resolveLeaf(), side)).catch(fail) });
  // Side chat in the new split pane (resolves target lazily on click so maximize/layout changes stay fresh).
  const sideCmd = commands.list().find(item => item.id === 'openSideChat');
  if (sideCmd && shell.sideItem) {
    const where = () => {
      const target = edgeTarget();
      return target ? { pane: target } : null;
    };
    const go = () => { const at = where(); if (at) commands.run('openSideChat', { where: at }); };
    items.push(...shell.sideItem(state.chatId, where).filter(entry => entry.label === 'New side chat').map(entry => ({ ...entry, id: 'side', go })));
  }
  const others = openableChats(12);
  if (others.length) {
    items.push({
      label: 'Open chat',
      items: others.map(chat => ({
        label: chat.title,
        detail: chat.projectId !== project?.id && chat.projectName ? chat.projectName : undefined,
        run: () => {
          const target = edgeTarget();
          if (target) openToSide(chat.id, { side, target });
        },
      })),
    });
  }
  if (project) {
    items.push('-');
    items.push({ id: 'terminal', label: 'New terminal', key: commands.keyLabel('terminal.new'), run: () => {
      const target = edgeTarget();
      if (target) poly.workbench?.terminal({ pane: target });
    } });
    items.push(...terminalIn(folder => { const target = edgeTarget(); if (target) poly.workbench?.terminal({ pane: target, folder }); }));
    items.push({ id: 'folder', label: 'New file browser', key: commands.keyLabel('file.browse'), run: () => {
      const target = edgeTarget();
      if (target) commands.run('file.browse', { pane: target });
    } });
    if (poly.browser?.available) {
      items.push({ id: 'browser', label: 'New browser tab', key: commands.keyLabel('tab.new'), run: () => {
        const target = edgeTarget();
        if (target) Promise.resolve(poly.browser.open({ pane: target })).catch(fail);
      } });
    }
    if (commands.list().some(item => item.id === 'file.new')) {
      items.push({ id: 'file', label: 'New file', key: commands.keyLabel('file.new'), run: () => {
        const target = edgeTarget();
        if (target) commands.run('file.new', { pane: target });
      } });
    }
    items.push({ id: 'open', label: 'Open file…', key: commands.keyLabel('file.find'), run: () => {
      const target = edgeTarget();
      if (target) poly.workbench?.quickOpen?.({ pane: target });
    } });
  }
  return items;
}

// The item of `items` that Settings' "Split opens" names, or none: "Show the menu", or one this pane cannot open (a
// terminal or a file with no project's folder, a side chat this chat cannot have).
function chosenSplit(items) {
  const choice = splitOpens();
  return choice === 'menu' ? null : items.find(item => item && item.id === choice && !item.disabled) || null;
}
// Split's click where the pane would ask (a 1-tab pane whose tab splits none of its own), and ⌘\ and ⌥⌘\ there: what
// "Split opens" names, New terminal unless chosen, else the Split menu under `anchor`.
export function splitDefault(anchor, leaf, side = 'right') {
  const chosen = chosenSplit(splitItems(leaf, side));
  if (chosen) (chosen.go || chosen.run)();
  else splitMenu(anchor, leaf, side);
}
// The Split menu (its right-click at the pointer, its click where it asks): first what its click does there, with its key
// (a terminal's or a browser tab's own split, the front tab moved to a new pane, or what "Split opens" names), then the
// rest of what a new pane beside can open.
export function splitMenu(anchor, leaf, side = 'right') {
  const items = splitItems(leaf, side);
  const record = tabRecords.get(frontOf(leaf));
  const key = commands.keyLabel(side === 'down' ? 'tab.split-down' : 'tab.split-right');
  let first = null;
  if (record && (record.split || liveIn(leaf).length > 1)) {
    const own = record.split ? { terminal: 'New terminal', browser: 'New browser tab' }[record.kind] : null;
    const label = own || (record.split ? (side === 'down' ? 'Split down' : 'Split right') : `Move “${shownTitle(record)}” to a new pane`);
    first = { id: own ? record.kind : null, label, key, run: () => splitTab(record.id, side) };
  } else {
    const chosen = chosenSplit(items);
    if (chosen) first = { id: chosen.id, label: chosen.label, title: chosen.title, key, run: chosen.go || chosen.run };
  }
  // The list's own item for the same act goes, unless it lists more (New side chat's agents).
  const rest = first?.id ? items.filter(item => item?.id !== first.id || Array.isArray(item.items)) : items;
  return menu(anchor, [...(first ? [first, '-'] : []), ...rest]);
}

function pinTab(record, pinned) {
  const leaf = paneHolding(recordLayout(record), record.id);
  const entry = leaf?.tabs.find(item => item.id === record.id);
  if (!entry || record.kind === 'chat') return;
  record.pinned = Boolean(pinned);
  if (record.pinned) entry.pinned = true; else delete entry.pinned;
  const others = leaf.tabs.filter(item => item !== entry);
  leaf.tabs = [...others.filter(item => item.pinned), entry, ...others.filter(item => !item.pinned)];
  drawItem(record);
  changed();
}
// The ⌘/ keyboard shortcuts sheet: every registered command's shortcuts plus non-command key bindings.
const FIXED = [
  ['Chats 1 to 9', '⌘1 … ⌘9'],
  ['Send · new line', '⏎ · ⇧⏎'],
  ['The last sent message', '↑'],
  // Composer-local shortcuts without a registered command (`composer.js`: `canTab`, and ⇧← in an empty composer with a
  // queue), documented here for discoverability.
  ['Queue or steer a message while a turn runs', '⇥'],
  ['Edit the last queued message', '⇧←'],
  ['Allow once · deny', '⏎ · Esc'],
  ['Close a menu, deny, or stop', 'Esc'],
  // ⌘= ⌘- ⌘0 zoom the tab in focus, a command listed above (`workbench.js`); the window's own zoom is the app's.
  ...(poly.app.native ? [['Zoom window in · out · actual size', '⌥⌘= · ⌥⌘− · ⌥⌘0']] : []),
  ['Full screen', '⌃⌘F'],
  ['Quit · hide', '⌘Q · ⌘H'],
];
const labels = spec => String(spec).split(/,\s+/).map(shell.keyLabel).filter(Boolean).join(', ');
export function showKeys() {
  const rows = poly.commands.list().filter(command => command.title && command.key)
    .sort((a, b) => a.title.localeCompare(b.title)).map(command => [command.title, labels(command.key)]);
  const list = el('dl', { class: 'keys-list' }, ...[...rows, ...FIXED].flatMap(([name, key]) => [el('dt', null, name), el('dd', null, key)]));
  let finish = null;
  const customize = el('button', { type: 'button', class: 'btn', onclick: () => { finish?.(); poly.settings.open('keys'); } }, 'Customize…');
  return shell.dialog({ title: 'Keyboard shortcuts', className: 'dialog-wide', body: el('div', { class: 'dialog-scroll' }, list), extra: customize, submit: 'Done', cancel: null, onOpen: (_node, close) => { finish = close; } });
}

