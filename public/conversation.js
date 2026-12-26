// Main conversation view: renders the chat log as turns, active-turn cards, and Continue controls, wiring up the
// composer, background work, Brief tab, and in-chat find. Reads `poly.state.chat` (`ChatState`) and `poly.state.records`
// (`src/contract.ts`) from `core.js`. Markdown, links, and steps are built strictly as DOM nodes (never raw HTML).
import { createBackground } from './background.js';
import { createBrief } from './brief.js';
import { createCards } from './cards.js';
import { createComposer, phoneIcon, taskCount, taskSteps } from './composer.js';
import { plural, poly as page, settingsForHost, shell, trimChatRecords } from './core.js';
import { fileIcon } from './files.js';
import { createFind } from './find.js';
import { subagentName } from './final-frame/agents.js';
import { createModelControl, effortWord } from './model-picker.js';
import { providerWords, readCatalogue } from './final-settings/provider-catalogue.js';
import { agentMark } from './marks.js';
import { connectionMark, editActions } from './projects.js';

const make = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};
const button = (className, text, run) => {
  const node = make('button', className, text);
  node.type = 'button';
  if (run) node.addEventListener('click', run);
  return node;
};
const enc = encodeURIComponent;
// A failure told to the person: a caught error in the error style, words written for them plain; Retry where the act can
// be tried again.
const failIn = poly => (error, retry = null) => poly.ui.toast(typeof error === 'string' ? error : error?.message || String(error),
  { error: typeof error !== 'string', ...(retry && error?.code !== 'changed' ? { action: 'Retry', run: retry } : {}) });
// Copy button announcing its outcome via `announce`. Accepts a string or lazy fetcher (e.g. fetching a step's full
// output on click) wrapped in a `ClipboardItem` promise so WebKit preserves the click gesture across async reads.
const copyButtonOf = (svg, announce) => (label, text) => {
  const node = button('copy-btn', '', async () => {
    try {
      if (typeof text !== 'function') await navigator.clipboard.writeText(text);
      else await navigator.clipboard.write([new ClipboardItem({ 'text/plain': Promise.resolve().then(text).then(words => new Blob([words], { type: 'text/plain' })) })]);
    } catch { announce('Copy failed'); return; }
    node.classList.add('copied');
    node.replaceChildren(svg('check'));
    announce('Copied');
    setTimeout(() => { node.classList.remove('copied'); node.replaceChildren(svg('copy')); }, 1500);
  });
  node.title = label;
  node.setAttribute('aria-label', label);
  node.append(svg('copy'));
  return node;
};
// Copy, first in the menu a right-click on chosen words in a reply opens (the main chat's and a side chat's), where the
// system's own menu, which that menu stands in for, has it first (0.2.0 showed the system's); silent, as the system's
// Copy is, its key named beside it.
export const copySelection = text => ({
  label: 'Copy', key: '⌘C',
  run: () => navigator.clipboard.writeText(text).catch(() => page.ui.toast('Copy failed', { error: true })),
});
// Agents whose providers' keys are their own, kept in Settings' key window: a refused key is that key's.
const KEYED = new Set(['opencode', 'kilo', 'pi-acp']);
// Whether a chat's waiting messages offer Send now (`waitingNode`) while its turn runs (`POST …/send-now`): Claude by
// Claude Code's send-now request, Codex as its screen's Esc sends waiting messages (interrupt, then send them); skipped
// for Antigravity (keeps steers across cancels).
const SENDS_NOW = new Set(['claude', 'codex']);
export const sendsNow = (chat, live = chat?.status === 'running' ? chat.turn : null) => chat?.status === 'running' && SENDS_NOW.has(live?.agent);
// Whether a chat's summary (`ChatSummary`) says it holds a conversation: not `empty`, and for a chat in its own worktree
// (never `empty`) a turn that ran or runs.
const holdsConversation = summary => Boolean(summary) && !summary.empty && (!summary.worktree || summary.status === 'running' || summary.last != null);
// ---- Where a reader is, inside a message -------------------------------------------------------------------------------
// A chat keeps the reader's place by the message at the top of the view (`placeIn`), and inside a message whose top is
// above the view's, by the text at the top, as VS Code keeps an editor's place through a change of wrapping
// (`src/vs/editor/common/viewModel/viewModelImpl.ts` `saveState`, `reduceRestoreState`, `StableViewport`): the text
// position where the first line in sight starts and how far that line's top is from the view's top; put back, the line
// that holds that position now stands at that distance, wherever the new width has wrapped it. The message's top alone
// is another height above that line in a pane, window or panel of another width: a reader at paragraph 13 of 24 was put
// at paragraph 5 in a narrower pane and at 24 in a wider one. T3 Code keeps a row and a pixel offset within it
// (`MessagesTimeline.tsx` `rememberPosition`), which a row that wraps again does not hold.
const wordsOf = message => message.querySelector('.message-text') || message;
const nodeLength = node => {
  if (node.nodeType === Node.TEXT_NODE) return node.length;
  if (node.nodeType !== Node.ELEMENT_NODE) return 0;
  if (node.childNodes.length === 1 && node.firstChild.nodeType === Node.TEXT_NODE) return node.firstChild.length;
  return node.textContent.length;
};
const childBox = (range, node) => {
  if (node.nodeType === Node.TEXT_NODE) { range.selectNodeContents(node); return range.getBoundingClientRect(); }
  if (node.nodeType === Node.ELEMENT_NODE) return node.getBoundingClientRect();
  return null;
};
// Cached cumulative character offsets for static containers with many children (e.g. syntax-highlighted code blocks)
// so scroll-anchor capture (`textPlace`) and restore (`textTop`) run in O(log N) rect reads and O(1) offset lookups.
const OFFSET_THRESHOLD = 32;
const offsetCache = new WeakMap();
function childOffsets(parent, cacheable) {
  const children = parent.childNodes;
  const count = children.length;
  if (cacheable) {
    const kept = offsetCache.get(parent);
    if (kept && kept.count === count && kept.first === children[0] && kept.last === children[count - 1]) return kept.offsets;
  }
  const offsets = new Uint32Array(count + 1);
  let total = 0;
  for (let i = 0; i < count; i += 1) {
    total += nodeLength(children[i]);
    offsets[i + 1] = total;
  }
  if (cacheable) offsetCache.set(parent, { count, first: children[0], last: children[count - 1], offsets });
  return offsets;
}
// The first character of a text node from `from` on that has a box (a run of spaces folded into one has none), and its box.
function charBox(range, node, from) {
  for (let at = from; at < node.length; at += 1) {
    range.setStart(node, at);
    range.setEnd(node, at + 1);
    const box = range.getBoundingClientRect();
    if (box.width || box.height) return { at, box };
  }
  return null;
}
// The text at the top of a view whose top is at `frame`, in `message`: the position of the first character whose line
// reaches below it, counted in the message's words, and how far that line's top is from it; null where none of its words
// show there (the top is below them, or in what "Show more" keeps folded).
function textPlace(message, frame) {
  const words = wordsOf(message);
  const range = document.createRange();
  const cacheable = !message.closest('.turn-live');
  let before = 0;
  const checkNode = node => {
    if (node.nodeType === Node.TEXT_NODE) {
      range.selectNodeContents(node);
      const box = range.getBoundingClientRect();
      if ((box.width || box.height) && box.bottom > frame) {
        // One text node's lines go down in order: the first character on a line reaching below the top, by halves.
        let low = 0;
        let high = node.length;
        while (low < high) {
          const middle = (low + high) >> 1;
          const hit = charBox(range, node, middle);
          if (!hit || hit.box.bottom > frame) high = middle; else low = middle + 1;
        }
        const hit = charBox(range, node, low);
        if (hit) return { char: before + hit.at, top: hit.box.top };
      }
      before += node.length;
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      // What lies wholly above the top is counted, not walked.
      const box = node.getBoundingClientRect();
      if ((box.width || box.height) && box.bottom <= frame) { before += nodeLength(node); return null; }
      const found = find(node);
      if (found) return found;
    }
    return null;
  };
  const find = parent => {
    const children = parent.childNodes;
    const count = children.length;
    if (count < OFFSET_THRESHOLD) {
      for (let node = parent.firstChild; node; node = node.nextSibling) {
        const found = checkNode(node);
        if (found) return found;
      }
      return null;
    }
    // Binary-search document-ordered children for the first non-zero box reaching below `frame`.
    let low = 0;
    let high = count;
    let firstBelow = count;
    while (low < high) {
      const mid = (low + high) >> 1;
      let probe = mid;
      let box = null;
      while (probe < high) {
        const candidate = childBox(range, children[probe]);
        if (candidate && (candidate.width || candidate.height)) { box = candidate; break; }
        probe += 1;
      }
      if (!box) { high = mid; continue; }
      if (box.bottom > frame) { firstBelow = probe; high = mid; }
      else low = probe + 1;
    }
    const offsets = childOffsets(parent, cacheable);
    if (firstBelow >= count) { before += offsets[count]; return null; }
    before += offsets[firstBelow];
    for (let i = firstBelow; i < count; i += 1) {
      const found = checkNode(children[i]);
      if (found) return found;
    }
    return null;
  };
  const found = find(words);
  return found && found.top < words.getBoundingClientRect().bottom ? { char: found.char, charOffset: Math.round(found.top - frame) } : null;
}
// The page height of the top of the line that holds position `char` of `message`'s words now; null where its words no
// longer reach it, or it is folded away.
function textTop(message, char) {
  const words = wordsOf(message);
  const range = document.createRange();
  const cacheable = !message.closest('.turn-live');
  let before = 0;
  const find = parent => {
    const children = parent.childNodes;
    const count = children.length;
    if (count >= OFFSET_THRESHOLD) {
      const offsets = childOffsets(parent, cacheable);
      const total = offsets[count];
      if (char >= before + total) { before += total; return null; }
      const target = char - before;
      let low = 0;
      let high = count - 1;
      while (low < high) {
        const mid = (low + high) >> 1;
        if (offsets[mid + 1] > target) high = mid; else low = mid + 1;
      }
      before += offsets[low];
      const node = children[low];
      if (node.nodeType === Node.TEXT_NODE) return charBox(range, node, char - before)?.box.top ?? null;
      if (node.nodeType === Node.ELEMENT_NODE) return find(node);
      return null;
    }
    for (let node = parent.firstChild; node; node = node.nextSibling) {
      if (node.nodeType === Node.TEXT_NODE) {
        if (char < before + node.length) return charBox(range, node, char - before)?.box.top ?? null;
        before += node.length;
      } else if (node.nodeType === Node.ELEMENT_NODE) {
        const length = nodeLength(node);
        if (char < before + length) return find(node);
        before += length;
      }
    }
    return null;
  };
  const top = find(words);
  return top !== null && top < words.getBoundingClientRect().bottom ? top : null;
}
// Keep the reader's current visible message anchored by id when content above re-renders. Skip whole turns above the
// viewport before inspecting messages inside the first visible turn. Only a node drawn on screen is held: WebKit gives a
// step line in a shut "Worked for" fold a box of its own (`checkVisibility` is false), and an earlier page that brings
// the turn's first steps adds them above it in the fold, so holding it moved the text in sight up by every step added.
export function transcriptAnchor(log, scroller) {
  const frame = scroller.getBoundingClientRect().top;
  for (const child of log.children) {
    if (child.getBoundingClientRect().bottom <= frame) continue;
    const candidates = child.dataset.seq ? [child] : child.querySelectorAll('[data-seq], .message[id]');
    for (const node of candidates) {
      const box = node.getBoundingClientRect();
      if (box.height && box.bottom > frame && node.checkVisibility()) return { id: node.id || `record:${node.dataset.seq}`, offset: box.top - frame, node };
    }
  }
  return null;
}
// The place of a reader whose view's top is at `frame` and whose first message in sight is `message`: its id and how far
// below the top it starts, and, where it starts above it, the text at the top (`textPlace`).
export function placeIn(message, frame) {
  const offset = message.getBoundingClientRect().top - frame;
  return { id: message.id, offset: Math.round(offset), ...(offset < 0 ? textPlace(message, frame) : null) };
}
// The page height the view's top is put at for a place (`placeIn`) in `message`: the line of its text where it keeps one
// and that text shows, else the message's top at its offset, as a place kept before the text was is put back.
export function placeTop(message, place) {
  const line = Number.isSafeInteger(place.char) && Number.isFinite(place.charOffset) ? textTop(message, place.char) : null;
  return line === null ? message.getBoundingClientRect().top - place.offset : line - place.charOffset;
}
// Whether a reader still follows a chat's end, decided as T3 Code's timeline decides it (`timelineViewport.ts`
// `navigationReleasesFollow`, `transitionTimelineFollow`; `timelineScrollTarget.ts`): the person's own move up (a wheel, a
// finger, Page Up, ↑, Home or ⇧Space, a press on the scroll bar, a jump: `letGo`) lets the end go at once, however near
// it they still are, wherever the area itself would scroll up. It is taken again once they have left the end and scrolled
// back to it (within T3's 40 px, `TIMELINE_FOLLOW_REARM_THRESHOLD_PX`), or asked for it (`take`). Distance alone held a
// reader within 110 px of the end, and a running turn's next drawing took them back down there: a slow scroll up was
// taken back to the end again and again. Keys with nothing focused count where `bodyKeys()` says they are this chat's
// (the focused pane's, as T3 gives them only to the main timeline); otherwise only keys inside the chat do.
export function stickToEnd(scroller, bodyKeys = null, isProgrammatic = null) {
  let released = null; // null while following; 'end' let go at the end and not yet left; 'away' let go and left it
  let prevTop = scroller.scrollTop;
  const atEnd = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= 40;
  const letGo = () => { if (!released) released = atEnd() ? 'end' : 'away'; };
  // The person's own input lets go only where the chat itself scrolls up; a jump (`letGo`) always does.
  const moveUp = () => { if (scroller.scrollTop > 0) letGo(); };
  // A move an inner area takes (a step's output scrolling, or stopping at its own edge) is that area's, not the chat's.
  const inner = target => {
    for (let node = target instanceof Element ? target : null; node && node !== scroller; node = node.parentElement) {
      const style = getComputedStyle(node);
      if ((style.overflowY === 'auto' || style.overflowY === 'scroll')
        && (node.scrollTop > 0 || style.overscrollBehaviorY === 'contain' || style.overscrollBehaviorY === 'none')) return true;
    }
    return false;
  };
  scroller.addEventListener('wheel', event => {
    if (!event.ctrlKey && !event.shiftKey && event.deltaY < 0 && Math.abs(event.deltaX) <= -event.deltaY && !inner(event.target)) moveUp();
  }, { passive: true });
  // A finger moving down pulls the chat up; measured from its highest point since the touch began, so a slow drag adds up,
  // past the drift of a tap (10 px, about where iOS starts a scroll).
  let touchY = null;
  scroller.addEventListener('touchstart', event => { touchY = event.touches[0]?.clientY ?? null; }, { passive: true });
  scroller.addEventListener('touchmove', event => {
    const y = event.touches[0]?.clientY ?? null;
    if (touchY === null || y === null) return;
    if (y < touchY) touchY = y;
    else if (y > touchY + 10 && !inner(event.target)) moveUp();
  }, { passive: true });
  scroller.addEventListener('pointerdown', event => {
    const bar = Math.max(16, (scroller.offsetWidth - scroller.clientWidth) / 2);
    if (event.target === scroller && scroller.getBoundingClientRect().right - event.clientX <= bar) moveUp();
  }, { passive: true });
  (bodyKeys ? document : scroller).addEventListener('keydown', event => {
    if (event.defaultPrevented || event.ctrlKey || event.isComposing) return;
    const cmdUp = event.metaKey && !event.altKey && !event.shiftKey && event.key === 'ArrowUp';
    const optUp = event.altKey && !event.metaKey && !event.shiftKey && event.key === 'ArrowUp';
    const plainUp = !event.metaKey && !event.altKey && (event.key === ' ' ? event.shiftKey : !event.shiftKey && ['PageUp', 'ArrowUp', 'Home'].includes(event.key));
    if (!cmdUp && !optUp && !plainUp) return;
    // Plain ↑ with nothing focused scrolls no scroll area in WebKit (Page Up and ⌘↑ do), so there it moves nothing to let go for.
    const own = scroller.contains(event.target) ? !event.target.closest?.('input, textarea, select, [contenteditable]')
      : Boolean(bodyKeys) && event.target === document.body && (event.key !== 'ArrowUp' || cmdUp) && bodyKeys();
    if (own) moveUp();
  });
  // Only downward user movement back into the end band re-arms follow; browser scroll-clamps from widening/shrinking
  // content or hidden tabs (`clientHeight === 0`) and programmatic restores (`isProgrammatic`) never flip follow state.
  scroller.addEventListener('scroll', () => {
    const top = scroller.scrollTop;
    const wentDown = top > prevTop;
    prevTop = top;
    if (!released || !scroller.clientHeight) return;
    if (!atEnd()) released = 'away';
    else if (released === 'away' && wentDown && !isProgrammatic?.()) released = null;
  }, { passive: true });
  return {
    // Let go at the end and since left by what was drawn below (no scroll says so): coming back to the end takes it again.
    released: () => { if (released === 'end' && scroller.clientHeight && !atEnd()) released = 'away'; return Boolean(released); },
    letGo,
    take: () => { released = null; prevTop = scroller.scrollTop; },
    // Put back at a message rather than the end: following waits until the reader reaches the end.
    leave: () => { released = 'away'; prevTop = scroller.scrollTop; },
  };
}
export const SCROLL_KEYS = new Set(['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown', ' ']);
export function anchorInLog(log, domId) {
  if (!domId) return null;
  if (domId.startsWith('record:')) return log.querySelector(`[data-seq="${CSS.escape(domId.slice(7))}"]`);
  const found = document.getElementById(domId);
  return found && log.contains(found) ? found : log.querySelector(`#${CSS.escape(domId)}`);
}
export function anchorScrollOffset(scroller, node, place) {
  const max = scroller.scrollHeight - scroller.clientHeight;
  return Math.max(0, Math.min(max, scroller.scrollTop + placeTop(node, place) - scroller.getBoundingClientRect().top));
}
// Scrolls on by what the text in sight has moved, never to a place: a trackpad goes on scrolling while the page draws (WebKit
// scrolls on a thread of its own), and a place set (`scrollTop`) takes that back: up to 395 px, as a page of earlier turns
// came. By whole pixels, as the thread and the page round the rest apart.
function scrollOn(scroller, by) {
  const top = Math.round(by);
  if (top) scroller.scrollBy({ top, behavior: 'instant' });
  return top;
}
// Keeps the text in sight where it is when what is above it changes size after it was drawn (an image or a diagram come, a
// step's output), as T3 Code's list does (`maintainVisibleContentPosition`): the first piece that starts in sight is read
// at every scroll, and what it has moved on the page by the next drawing is scrolled, before that drawing. The browser's
// own scroll anchoring is off (`chat.css`, `overflow-anchor`): WebKit's forgets its piece at every move a script makes, so
// it missed what a page of earlier turns just put in still grew by. A drawing of the page's own calls `keep` before it
// measures anything, or what has grown since the last frame passes for where the text was; `read` once it has placed the
// reader, as any move of its own does.
export function holdSight(scroller, content, onMove = null, active = null) {
  let held = null;
  const placeOf = node => node.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
  // The first of a box's children that reaches below the view's top; never one stuck there (a running turn's line).
  const firstIn = (parent, top) => {
    for (const child of parent.children) {
      const box = child.getBoundingClientRect();
      if (!box.height && getComputedStyle(child).display === 'contents') { const inside = firstIn(child, top); if (inside) return inside; }
      if (box.height && box.bottom > top && child.checkVisibility() && getComputedStyle(child).position !== 'sticky') return child;
    }
    return null;
  };
  function read() {
    held = null;
    if (!scroller.clientHeight || (active && !active())) return;
    const { top, bottom } = scroller.getBoundingClientRect();
    let node = content;
    // Down to a piece that starts in sight, or the last one lying across the view's top (a code block is one piece).
    for (let next = firstIn(node, top); next && next.getBoundingClientRect().top < bottom; next = firstIn(node, top)) {
      node = next;
      if (node.localName === 'pre' || node.getBoundingClientRect().top >= top) break;
    }
    held = { node, at: placeOf(node) };
  }
  function keep() {
    if (active && !active()) { held = null; return; }
    const moved = held?.node.isConnected && held.node.getBoundingClientRect().height ? placeOf(held.node) - held.at : 0;
    if (scrollOn(scroller, moved)) onMove?.();
    read();
  }
  scroller.addEventListener('scroll', keep, { passive: true });
  new ResizeObserver(keep).observe(content);
  // What a click opens or shuts is placed by the click's own drawing.
  content.addEventListener('click', () => { held = null; }, true);
  return { keep, read };
}
export function createScrollSettler(scroller, { maxFrames = 60, onScroll = null, onEnd = null, onState = null } = {}) {
  let active = null;
  const setActive = run => { active = run; onState?.(run); };
  function settle(target, hold = false) {
    active?.cancel();
    const run = { hold, cancelled: false, frame: 0 };
    run.cancel = () => { run.cancelled = true; cancelAnimationFrame(run.frame); if (active === run) setActive(null); };
    setActive(run);
    let frames = 0;
    let stable = 0;
    const ended = () => { run.cancel(); onEnd?.(); };
    const reconcile = () => {
      if (run.cancelled) return;
      const offset = scroller.clientHeight ? target() : undefined;
      frames += 1;
      if (offset === undefined || frames > maxFrames) return ended();
      if (Math.abs(scroller.scrollTop - offset) > 1) { stable = 0; scroller.scrollTop = offset; onScroll?.(scroller.scrollTop); }
      else if (++stable >= 2) return ended();
      run.frame = requestAnimationFrame(reconcile);
    };
    if (target) reconcile();
    return run;
  }
  return { settle, cancel: () => active?.cancel(), current: () => active };
}
export function bindScrollNav(scroller, onNav, { keyTarget = scroller, onWheel = null, onKey = null } = {}) {
  scroller.addEventListener('wheel', event => {
    if (event.ctrlKey) return;
    if (onWheel) onWheel(event, onNav); else onNav();
  }, { passive: true });
  scroller.addEventListener('touchmove', onNav, { passive: true });
  scroller.addEventListener('pointerdown', onNav, { passive: true });
  keyTarget.addEventListener('keydown', event => {
    if (!SCROLL_KEYS.has(event.key)) return;
    if (onKey) onKey(event, onNav); else onNav();
  });
}
let markedLoad;
const loadMarked = () => {
  markedLoad ||= import('./final-conversation/marked.min.js');
  markedLoad.catch(() => { markedLoad = null; });
  return markedLoad;
};
let rich, richLoad;
const loadRich = () => {
  richLoad ||= import('./final-conversation/rich.js').then(module => { rich = module; });
  richLoad.catch(() => { richLoad = null; });
  return richLoad;
};
// Active chat views keyed by chat id for `final-conversation/side.js` `openSideConversation(chatId, agent)`.
export const chatViews = new Set();
// Per-chat Trace View mode: off by default so resting chats stay 100% clean.
const traceModeByChat = new Map();
page.trace ||= {
  isOn: chatId => Boolean(chatId && traceModeByChat.get(chatId)),
  set(chatId, on) {
    if (!chatId) return false;
    const next = Boolean(on);
    if (Boolean(traceModeByChat.get(chatId)) === next) return next;
    if (next) traceModeByChat.set(chatId, true); else traceModeByChat.delete(chatId);
    for (const v of chatViews) if (v.alive() && v.poly.state.chatId === chatId) v.syncTraceMode?.(next);
    shell.emit('trace-mode', { chatId, on: next });
    return next;
  },
  toggle(chatId) {
    if (!chatId) return false;
    return page.trace.set(chatId, !traceModeByChat.get(chatId));
  },
  // The actions for text selected in a Trace View card, in whichever chat view holds it; null for none.
  selection() {
    for (const v of chatViews) if (v.alive()) { const actions = v.traceSelection?.(); if (actions) return actions; }
    return null;
  },
};
// What is drawn or done only when a person asks, loaded at that first use (`final-conversation/later.js`).
let laterLoad;
const later = () => (laterLoad ||= import('./final-conversation/later.js').catch(error => { laterLoad = null; throw error; }));
const openConversationImage = (view, ...rest) => later().then(module => module.openConversationImage(view, ...rest)).catch(view.fail);
// Rewind, checkpoint timeline, and Redo, loaded on first use (`final-conversation/rewind.js`).
let rewindLoad;
const rewinding = () => (rewindLoad ||= import('./final-conversation/rewind.js').catch(error => { rewindLoad = null; throw error; }));
// "Compare from here" on a finished reply (its hover button, its right-click): compare mode on in the chat's box, started
// from that reply, or from the latest where it is the latest (`composer.js` `compareOn`).
async function compareFromReply(view, composer, chatId, turn) {
  const points = await view.poly.post(view.chatPath(chatId, 'branch-points'), {});
  if (view.chat()?.id !== chatId) return;
  await composer.compareOn({ start: Array.isArray(points) && points.at(-1)?.turn === turn ? null : { turn } });
}
function deferMarkdown(parent, text, draw, load = loadMarked) {
  const pending = make('span', '', text);
  parent.append(pending);
  load().then(() => {
    if (!pending.parentNode) return;
    const content = document.createDocumentFragment();
    draw(content);
    pending.replaceWith(content);
  }).catch(error => {
    pending.replaceChildren(text, make('span', 'note note-error', `Markdown could not load: ${error.message}`),
      button('link-btn', 'Retry', () => { pending.replaceChildren(); deferMarkdown(pending, text, draw, load); }));
  });
}
const span = ms => {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m ${seconds % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
};
// Format elapsed command duration matching Codex (`format_elapsed_millis`): ms under 1s, two-decimal seconds under 1m
// (e.g. "1.88s"), then minutes and seconds.
const commandSpan = ms => {
  const millis = Math.max(0, Math.round(ms));
  if (millis < 1000) return `${millis}ms`;
  if (millis < 60000) return `${(millis / 1000).toFixed(2)}s`;
  return `${Math.floor(millis / 60000)}m ${String(Math.floor((millis % 60000) / 1000)).padStart(2, '0')}s`;
};
// Remove stale nodes before inserting so preserved DOM nodes never move and restart CSS animations (such as the active
// step highlight).
const setChildren = (parent, wanted) => {
  const keep = new Set(wanted);
  for (const child of [...parent.childNodes]) if (!keep.has(child)) child.remove();
  wanted.forEach((node, index) => { if (parent.childNodes[index] !== node) parent.insertBefore(node, parent.childNodes[index] || null); });
};
// Display names for known agents, with Claude and Codex populated before the engine's agent list arrives.
const nameIn = (agents, id) => (agents || []).find(agent => agent.id === id)?.name || ({ claude: 'Claude', codex: 'Codex' }[id] ?? String(id || 'The agent'));
// Human-readable remote machine state shown when a chat's machine is disconnected.
const CONNECTION_WORD = {
  connected: 'Connected', connecting: 'Connecting…', installing: 'Installing Poly…', reconnecting: 'Reconnecting…', off: 'Off',
  'sign-in': 'Needs you to sign in', 'cannot-connect': 'Can’t connect', 'needs-node': 'Needs Node.js', 'install-failed': 'Install failed', 'in-use': 'In use',
};
// Turns withdrawn by `rewind` records (`src/contract.ts`): still in the log, but hidden from the conversation. Rewinds
// undone by a `rewind-undo` record (Redo) are ignored; prefers `ChatState.withdrawn` when provided by the engine.
const withdrawnTurns = (records, chat = null) => {
  if (Array.isArray(chat?.withdrawn)) return new Set(chat.withdrawn);
  const undone = new Set(records.filter(record => record.type === 'rewind-undo').map(record => record.rewind));
  return new Set(records.filter(record => record.type === 'rewind' && !(record.by && undone.has(record.by))).map(record => record.turn));
};
// Identify the last user message eligible for Edit (`src/engine.ts` `deliver`): the chat's last non-rewound turn whose
// `cause` is `'send'` (excluding Continue, auto limit switches, agent-initiated turns, imports, and cross-chat `from`
// messages). `render` separately ensures no turn is running.
const editableMessage = (records, chat = null) => {
  const withdrawn = withdrawnTurns(records, chat);
  const last = records.findLast(record => record.type === 'turn' && !withdrawn.has(record.turn));
  if (last?.cause !== 'send' || records.find(record => record.type === 'message' && record.role === 'user' && record.turn === last.turn)?.from) return null;
  return records.findLast(record => record.type === 'message' && record.role === 'user' && record.turn === last.turn) || null;
};
// Whether a menu, popover, or dialog is open and should consume Esc first.
const covered = () => Boolean(document.querySelector('dialog[open], :popover-open:not(#toasts)'));

// ---- Text: safe Markdown subset built directly as DOM nodes --------------------------------------------------------
const KEYWORDS = {
  c: 'abstract as async await break case catch class const continue debugger default defer delete do else enum export extends false final finally fn for from func function if impl implements import in instanceof interface let mut new nil null of package private protected pub public readonly return self static struct super switch this throw throws trait true try type typeof undefined var void while with yield',
  hash: 'and as assert async await break case class def del do done elif else end esac except export false False fi finally for from function global if import in is lambda local None nonlocal not or pass raise return self then true True try until while with yield',
  json: 'true false null', css: 'important', markup: '',
  sql: 'select from where and or not insert into values update set delete create table alter drop index join left right inner outer on group by order having limit offset as distinct null is in exists case when then else end primary key references unique default returning with union all',
};
const TOKEN_PARTS = {
  c: { comment: String.raw`\/\/[^\n]*|\/\*[\s\S]*?\*\/`, string: String.raw`\x60(?:\\[\s\S]|[^\x60\\])*\x60|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"` },
  hash: { comment: String.raw`#[^\n]*`, string: String.raw`"""[\s\S]*?"""|'''[\s\S]*?'''|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"` },
  json: { string: String.raw`"(?:\\.|[^"\\\n])*"` },
  css: { comment: String.raw`\/\*[\s\S]*?\*\/`, string: String.raw`'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"` },
  markup: { comment: String.raw`<!--[\s\S]*?-->`, string: String.raw`'[^'\n]*'|"[^"\n]*"`, tag: String.raw`<\/?[A-Za-z][\w:-]*|\/?>` },
  sql: { comment: String.raw`--[^\n]*|\/\*[\s\S]*?\*\/`, string: String.raw`'(?:''|[^'])*'` },
};
const FAMILY_OF = {};
for (const [family, names] of Object.entries({
  c: 'js jsx ts tsx mjs cjs javascript typescript jsonc java c h cpp cs go rs rust swift kt dart php',
  css: 'css scss less', json: 'json', sql: 'sql', markup: 'html xml svg vue svelte',
  hash: 'py python sh bash zsh shell yaml yml toml rb ruby dockerfile makefile',
})) for (const name of names.split(' ')) FAMILY_OF[name] = family;
const tokenizers = new Map();
function tokenizer(family) {
  if (!tokenizers.has(family)) {
    const parts = Object.entries(TOKEN_PARTS[family]).map(([kind, source]) => `(?<${kind}>${source})`);
    parts.push(String.raw`(?<number>\b(?:0x[\da-fA-F]+|\d[\d_]*(?:\.\d+)?(?:e[+-]?\d+)?)\b)`, String.raw`(?<word>[A-Za-z_$][\w$]*)`);
    tokenizers.set(family, { regex: new RegExp(parts.join('|'), 'g'), words: new Set(KEYWORDS[family].split(' ')), anyCase: family === 'sql' });
  }
  return tokenizers.get(family);
}
function highlightLines(text, language) {
  const lines = [[]];
  const add = (kind, value) => value.split('\n').forEach((piece, index) => { if (index) lines.push([]); if (piece) lines[lines.length - 1].push([kind, piece]); });
  const name = String(language || '').toLowerCase();
  const family = Object.hasOwn(FAMILY_OF, name) ? FAMILY_OF[name] : null;
  if (!family) { add('', text); return lines; }
  const { regex, words, anyCase } = tokenizer(family);
  let at = 0;
  for (const match of text.matchAll(regex)) {
    if (match.index > at) add('', text.slice(at, match.index));
    const value = match[0];
    const after = text.slice(match.index + value.length, match.index + value.length + 16);
    const group = match.groups;
    let kind = '';
    if (group.comment) kind = 'comment';
    else if (group.string) kind = family === 'json' && /^\s*:/.test(after) ? 'property' : 'string';
    else if (group.tag) kind = 'tag';
    else if (group.number) kind = 'number';
    else if (words.has(anyCase ? value.toLowerCase() : value)) kind = 'keyword';
    else if (/^\s*\(/.test(after)) kind = 'function';
    add(kind, value);
    at = match.index + value.length;
  }
  if (at < text.length) add('', text.slice(at));
  return lines;
}
function codeElement(text, language) {
  const code = make('code');
  highlightLines(text, language).forEach((line, index) => {
    if (index) code.append('\n');
    for (const [kind, value] of line) code.append(kind ? make('span', `tok-${kind}`, value) : value);
  });
  return code;
}

const FILE_EXTENSIONS = new Set('js mjs cjs jsx ts tsx json jsonc jsonl ndjson md mdx markdown txt csv tsv css scss less html htm xml svg vue svelte py rb go rs java c h cc cpp hpp cs swift kt dart php sh bash zsh yml yaml toml ini cfg conf plist sql graphql prisma proto lock png jpg jpeg gif webp ico bmp avif pdf wasm mp3 wav ogg oga ogv mp4 m4v m4a mov webm'.split(' '));
// Additional file extensions recognized only on explicit OS absolute (`/...`) or `~/` paths (never on bare words like `console.log` or `arr.map`).
const PLAIN_FILE_EXT = new Set('log diff patch zip gz tar tgz bz2 xz 7z rar dmg pkg sqlite db parquet map pem crt key pub p12 rtf heic tiff tif ttf otf woff woff2 doc docx xls xlsx ppt pptx'.split(' '));
// Dot-suffixed directories (macOS bundles, Xcode projects, dotfolders) that must never be treated as plain files.
const DIR_DOT_SUFFIXES = new Set('app xcodeproj xcworkspace framework bundle kext plugin appex xpc d git poly claude codex opencode next nuxt venv cache local config'.split(' '));
const FILE_NAMES = new Set(['dockerfile', 'makefile', '.gitignore', '.env']);
const ABS_FILE_NAMES = new Set(['hosts', 'passwd', 'fstab', 'license', 'readme', 'gemfile', 'rakefile', 'procfile', 'justfile']);
const OS_ABS_ROOT = /^\/(?:Users|Volumes|tmp|var|opt|etc|home|mnt|private|Applications)(?:\/|$)/;
// CLI flags like ` -m`, ` --force`, ` -rf`; distinct from filename separators like `Paper - Final.pdf`.
const HAS_CLI_FLAG = /\s--?[A-Za-z0-9]/;
// Common shell commands / prose lead words that start a command snippet rather than a spaced relative filename.
const NON_PATH_LEAD = /^(?:node|python3?|ruby|perl|php|bash|sh|zsh|fish|env|sudo|git|npm|npx|pnpm|yarn|bun|deno|cargo|rustc|go|swift|swiftc|xcodebuild|make|cmake|gcc|clang|java|javac|tsc|tsx|eslint|prettier|vitest|jest|pytest|playwright|docker|kubectl|ssh|scp|rsync|curl|wget|cat|head|tail|less|more|grep|rg|sed|awk|find|fd|ls|cd|cp|mv|rm|mkdir|rmdir|touch|chmod|chown|ln|tar|zip|unzip|open|code|vim|vi|nano|emacs|diff|patch|wc|sort|uniq|cut|tr|xargs|echo|printf|export|source|import|from|require|include|run|exec|eval|test|build|start|stop|kill|ps|lsof|killall|pkill|see|check|read|edit|view|load|save|delete|remove|create|update|fix|add|use|with|in|on|at|to|for|of|the|a|an)\s/i;
// Plain-text path and Poly thread-link matchers.
const PLAIN_THREAD_RE = /poly:\/\/threads\/[A-Za-z0-9._%-]+(?:[/?#][^\s<>"'`[\]{}]*)?/gi;
const PLAIN_PATH_RE = /@"([^"\n]+)"|"((?:\/(?:Users|Volumes|tmp|var|opt|etc|home|mnt|private|Applications)\/|~\/)[^"\n]+)"|(?:\/(?:Users|Volumes|tmp|var|opt|etc|home|mnt|private|Applications)\/[^\s<>"'`[\]{}]*|~\/[^\s<>"'`[\]{}]+)/g;
const PATH_BOUNDARY_BEFORE = /[\s(\[{"'<:=,;]/;
const SPACED_PATH_STOP = /[\r\n"'`<>[\]{};,?!]|  |: |\. |\s+(?:\/|~\/|https?:\/\/)|\s--?[A-Za-z0-9]/i;
const SPACED_PATH_PROSE_STOP = /\s(?:for|to|in|on|at|by|as|or|vs|and|is|are|was|were|be|has|have|had|will|would|should|can|could|may|might|must|contains|holds|includes|shows|returns|opens|reads|writes|creates|runs|uses|with|without|from|about|through|between|that|this|the|a|an|see|open|check|read|edit|view|find|call|run|use|set|like|into|onto|under|over|before|after|because|since|until|then|not|but|if|when|where|which|while|via|of)\s/;

function safeDecodePath(value) {
  const text = String(value || '');
  if (!text.includes('%')) return text;
  try { return decodeURIComponent(text); }
  catch {
    return text.replace(/(?:%[0-9A-Fa-f]{2})+/g, seq => {
      try { return decodeURIComponent(seq); } catch { return seq; }
    });
  }
}
function fileExtOf(segment) {
  const base = String(segment || '').toLowerCase();
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  const ext = base.slice(dot + 1);
  return DIR_DOT_SUFFIXES.has(ext) ? '' : ext;
}
function isKnownFileExt(ext, allowPlain = false) {
  return Boolean(ext) && (FILE_EXTENSIONS.has(ext) || (allowPlain && PLAIN_FILE_EXT.has(ext)));
}
function isHtmlSegment(segment) {
  const s = String(segment || '');
  return Boolean(s) && !s.startsWith('.') && /\.html?$/i.test(s);
}
function hasEarlierHtmlSegment(path) {
  const parts = trimSlashes(path).split('/');
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (isHtmlSegment(parts[i])) return true;
  }
  return false;
}
function stripHtmlTrailingSlash(path) {
  return String(path || '').replace(/(\.html?)\/+$/i, '$1');
}
// If a path contains an `.html`/`.htm` file followed by `/` (trailing slash or subpath), return the prefix through `.html`/`.htm`.
function htmlFilePrefix(path) {
  const value = String(path || '');
  const match = /^(.*?\.html?)(?:\/.*)$/i.exec(value);
  if (!match) return null;
  const head = match[1];
  const base = head.slice(head.lastIndexOf('/') + 1);
  if (!base || base.startsWith('.')) return null;
  return head;
}
function hasBalancedParens(text) {
  let depth = 0;
  for (const ch of text) {
    if (ch === '(') depth += 1;
    else if (ch === ')') { depth -= 1; if (depth < 0) return false; }
  }
  return depth === 0;
}
function trimPathTrailingPunct(raw) {
  let value = String(raw || '');
  const count = (str, ch) => str.split(ch).length - 1;
  while (value.length) {
    const last = value.at(-1);
    if (/[.,;:!?'"\]}>]/.test(last)) value = value.slice(0, -1);
    else if (last === ')' && count(value, ')') > count(value, '(')) value = value.slice(0, -1);
    else break;
  }
  return value;
}
function withLines(input) {
  let path = String(input || '').trim();
  let line = null;
  const anchor = /^(.*?)#L?(\d+)(?:-(?:L)?(\d+))?(?:C\d+)?$/i.exec(path);
  const suffix = /^(.*?):(\d+)(?::\d+|-(\d+))?$/.exec(path);
  if (anchor && anchor[1]) { path = anchor[1]; line = Number(anchor[2]); }
  else if (suffix && suffix[1] && !/^[A-Za-z]$/.test(suffix[1])) { path = suffix[1]; line = Number(suffix[2]); }
  return path ? { kind: 'file', path, line } : null;
}
function parseTarget(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  if (/^https?:\/\//i.test(text)) {
    try { return ['http:', 'https:'].includes(new URL(text).protocol) ? { kind: 'web', url: text } : null; } catch { return { kind: 'invalid' }; }
  }
  if (/^file:/i.test(text)) {
    let url;
    try { url = new URL(text); } catch { return { kind: 'invalid' }; }
    const path = stripHtmlTrailingSlash(safeDecodePath(url.pathname || ''));
    const lines = /^#L?(\d+)(?:-(?:L)?(\d+))?(?:C\d+)?$/i.exec(url.hash || '');
    return lines ? { kind: 'file', path, line: Number(lines[1]) } : withLines(path) || { kind: 'invalid' };
  }
  const thread = /^poly:\/\/threads\/([^/?#\s]+)(?:[/?#].*)?$/i.exec(text);
  if (thread) {
    let id = '';
    try { id = decodeURIComponent(thread[1]); } catch { return { kind: 'invalid' }; }
    if (!id || id.toLowerCase() === 'new' || id.includes('/')) return { kind: 'invalid' };
    return { kind: 'thread', id, url: text };
  }
  const conv = /^conversation:\/\/([A-Za-z0-9_-]+)$/i.exec(text);
  if (conv) return { kind: 'conversation', id: conv[1] };
  if (/^[a-zA-Z][a-zA-Z0-9+.-]{1,31}:/.test(text) && !/^[^:/\\]+:\d+(?::\d+|-\d+)?$/.test(text)) return { kind: 'unsupported' };
  const parsed = withLines(text);
  if (parsed?.kind === 'file' && parsed.path) parsed.path = stripHtmlTrailingSlash(safeDecodePath(parsed.path));
  return parsed;
}
function looksLikeFile(value) {
  const parsed = parseTarget(value);
  if (parsed?.kind !== 'file' || !parsed.path || parsed.path.endsWith('/')) return false;
  const path = parsed.path;
  const withoutLeadingUp = path.replace(/^(?:\.\.\/)+/, '');
  const odd = /[<>"'`|?*;$&[\]{}=]/.test(path) || path.startsWith('-') || withoutLeadingUp.includes('..') || path.includes('//');
  if (odd || hasEarlierHtmlSegment(path)) return false;
  const isAbsOrHome = OS_ABS_ROOT.test(path) || path.startsWith('~/');
  const isExplicitRel = path.startsWith('./') || path.startsWith('../');
  if (/\s/.test(path)) {
    if (HAS_CLI_FLAG.test(path) || /\s{2,}/.test(path)) return false;
    if (!isAbsOrHome && !isExplicitRel && !/^file:/i.test(String(value)) && NON_PATH_LEAD.test(path)) return false;
  }
  const base = (path.split('/').pop() || '').toLowerCase();
  if (FILE_NAMES.has(base) || (isAbsOrHome && ABS_FILE_NAMES.has(base))) return true;
  return isKnownFileExt(fileExtOf(base), isAbsOrHome || isExplicitRel);
}
function looksLikeFolder(value) {
  const text = String(value || '').trim();
  if (!text) return false;
  const parsed = parseTarget(text);
  if (parsed?.kind !== 'file' || !parsed.path || parsed.line !== null) return false;
  const p = parsed.path;
  if (/[<>"'`|?*;$&[\]{}=]/.test(p) || p.startsWith('-') || p.includes('..') || p.includes('//')) return false;
  if (p === '/' || p === '.' || p === './' || p === '~') return false;
  if (hasEarlierHtmlSegment(p)) return false;
  const isAbsOs = OS_ABS_ROOT.test(p);
  const isHome = p.startsWith('~/');
  if (/\s/.test(p) && HAS_CLI_FLAG.test(p)) return false;
  const clean = trimSlashes(p);
  if (!clean) return false;
  const base = (clean.split('/').pop() || '').toLowerCase();
  if (!base || base === '~') return false;
  if (p.endsWith('/')) {
    if (FILE_NAMES.has(base) || ((isAbsOs || isHome) && ABS_FILE_NAMES.has(base)) || isKnownFileExt(fileExtOf(base), isAbsOs || isHome)) return false;
    if (isAbsOs || isHome) return true;
    // Ignore non-OS leading-slash strings (e.g. regex `/foo/` or API paths `/api/files/`).
    if (p.startsWith('/')) return false;
    const rel = clean.replace(/^(?:\.\/)+/, '');
    if (!rel || !/[A-Za-z]/.test(rel) || /\s{2,}/.test(rel)) return false;
    return rel.split('/').every(part => part === part.trim() && /^[\p{L}\p{N}._@+() -]+$/u.test(part) && part !== '.' && part !== '..');
  }
  if (!isAbsOs && !isHome) return false;
  if (FILE_NAMES.has(base) || ABS_FILE_NAMES.has(base)) return false;
  if (isKnownFileExt(fileExtOf(base), true)) return false;
  return true;
}
// When an unquoted OS absolute or `~/` path does not yet end in a file extension, extend across spaces within a bounded
// single-line lookahead up to the first valid recognized file extension (e.g. `~/drops/id/My Report (1).pdf`).
function extendSpacedPath(text, baseRaw, baseEnd) {
  if (text[baseEnd] !== ' ' || baseRaw.endsWith('/')) return baseRaw;
  const baseParsed = parseTarget(baseRaw);
  if (!baseParsed || baseParsed.kind !== 'file' || baseParsed.line !== null) return baseRaw;
  const baseSeg = (trimSlashes(baseParsed.path).split('/').pop() || '').toLowerCase();
  if (FILE_NAMES.has(baseSeg) || ABS_FILE_NAMES.has(baseSeg) || isKnownFileExt(fileExtOf(baseSeg), true)) return baseRaw;
  let slice = text.slice(baseEnd, baseEnd + 160);
  const stop = SPACED_PATH_STOP.exec(slice);
  if (stop) slice = slice.slice(0, stop.index);
  const proseStop = SPACED_PATH_PROSE_STOP.exec(slice);
  if (proseStop) slice = slice.slice(0, proseStop.index);
  if (!slice) return baseRaw;
  const extRe = /\.([A-Za-z0-9]{1,10})(?=$|[\s.,;:!?'")\]}/]|:\d|#L?\d)/g;
  let m;
  while ((m = extRe.exec(slice)) !== null) {
    const ext = m[1].toLowerCase();
    if (!isKnownFileExt(ext, true)) continue;
    const beforeDot = m.index > 0 ? slice[m.index - 1] : baseRaw.at(-1);
    if (!beforeDot || beforeDot === '/' || /\s/.test(beforeDot)) continue;
    let endIdx = m.index + m[0].length;
    // Consume immediately attached compound extensions (e.g. `.tar.gz`, `.d.ts`).
    for (;;) {
      const next = /^\.([A-Za-z0-9]{1,10})(?=$|[\s.,;:!?'")\]}/]|:\d|#L?\d)/.exec(slice.slice(endIdx));
      if (!next || !isKnownFileExt(next[1].toLowerCase(), true)) break;
      endIdx += next[0].length;
    }
    const lineTail = /^(?::\d+(?::\d+|-\d+)?|#L?\d+(?:-L?\d+)?(?:C\d+)?)/i.exec(slice.slice(endIdx));
    if (lineTail) endIdx += lineTail[0].length;
    const candidate = baseRaw + slice.slice(0, endIdx);
    if (candidate.includes('..') || candidate.includes('//') || !hasBalancedParens(candidate)) continue;
    if (hasEarlierHtmlSegment(candidate)) continue;
    return candidate;
  }
  return baseRaw;
}
function looksLikeSpacedLinkDest(dest) {
  if (!dest || !dest.includes(' ') || HAS_CLI_FLAG.test(dest)) return false;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(dest) && !/^file:/i.test(dest)) return false;
  if (/^(?:\/|~\/|\.\/|\.\.\/|file:)/i.test(dest)) return true;
  if (dest.endsWith('/')) return !/\s{2,}/.test(dest);
  const parsed = withLines(dest);
  if (!parsed?.path) return false;
  const base = (parsed.path.split('/').pop() || '').toLowerCase();
  return FILE_NAMES.has(base) || isKnownFileExt(fileExtOf(base), dest.includes('/'));
}
// Wrap unencoded file/folder Markdown link destinations containing spaces in `<...>` outside fenced code blocks,
// 4-space indented code blocks, and inline code spans so Marked parses `[My Doc](docs/My Doc (1).pdf)` and
// `![Alt](my pic.png)` as real links/images.
function encodeSpacedLinkTargets(source) {
  if (!source || !source.includes('](')) return source;
  let out = '';
  let i = 0;
  let fence = null;
  let lineStart = true;
  let prevBlank = true;
  let inIndentedCode = false;
  const n = source.length;
  while (i < n) {
    if (lineStart) {
      const eol = source.indexOf('\n', i);
      const lineEnd = eol < 0 ? n : eol + 1;
      const line = source.slice(i, eol < 0 ? n : eol);
      if (fence) {
        let j = 0;
        while (j < line.length && j < 3 && line[j] === ' ') j += 1;
        const ch = line[j];
        if (ch === fence.ch) {
          let k = j;
          while (k < line.length && line[k] === ch) k += 1;
          if (k - j >= fence.len && /^[ \t\r]*$/.test(line.slice(k))) fence = null;
        }
        out += source.slice(i, lineEnd);
        i = lineEnd;
        lineStart = true;
        prevBlank = false;
        continue;
      }
      if (/^[ \t\r]*$/.test(line)) {
        out += source.slice(i, lineEnd);
        i = lineEnd;
        lineStart = true;
        prevBlank = true;
        continue;
      }
      let col = 0;
      let firstNonWs = 0;
      while (firstNonWs < line.length) {
        const c = line[firstNonWs];
        if (c === ' ') { col += 1; firstNonWs += 1; }
        else if (c === '\t') { col += 4 - (col % 4); firstNonWs += 1; }
        else break;
      }
      if ((prevBlank || inIndentedCode) && col >= 4) {
        inIndentedCode = true;
        prevBlank = false;
        out += source.slice(i, lineEnd);
        i = lineEnd;
        lineStart = true;
        continue;
      }
      inIndentedCode = false;
      prevBlank = false;
      if (col < 4) {
        const ch = line[firstNonWs];
        if (ch === '`' || ch === '~') {
          let k = firstNonWs;
          while (k < line.length && line[k] === ch) k += 1;
          const len = k - firstNonWs;
          const rest = line.slice(k);
          if (len >= 3 && !(ch === '`' && rest.includes('`'))) {
            fence = { ch, len };
            out += source.slice(i, lineEnd);
            i = lineEnd;
            lineStart = true;
            continue;
          }
        }
      }
    }
    const ch = source[i];
    if (ch === '\n') { out += ch; i += 1; lineStart = true; continue; }
    lineStart = false;
    if (ch === '`') {
      let k = i;
      while (k < n && source[k] === '`') k += 1;
      const ticks = source.slice(i, k);
      let close = k;
      while (close < n) {
        const hit = source.indexOf(ticks, close);
        if (hit < 0) { close = -1; break; }
        if ((hit === k || source[hit - 1] !== '`') && source[hit + ticks.length] !== '`') { close = hit; break; }
        close = hit + 1;
      }
      if (close >= 0) { out += source.slice(i, close + ticks.length); i = close + ticks.length; }
      else { out += ticks; i = k; }
      continue;
    }
    if (ch === ']' && i + 1 < n && source[i + 1] === '(') {
      let slashes = 0;
      for (let b = i - 1; b >= 0 && source[b] === '\\'; b -= 1) slashes += 1;
      if (slashes % 2 === 0) {
        let p = i + 2;
        let depth = 0;
        let close = -1;
        while (p < n && source[p] !== '\n' && source[p] !== '\r') {
          if (source[p] === '\\' && p + 1 < n) { p += 2; continue; }
          if (source[p] === '(') depth += 1;
          else if (source[p] === ')') {
            if (depth === 0) { close = p; break; }
            depth -= 1;
          }
          p += 1;
        }
        if (close > i + 2) {
          const inner = source.slice(i + 2, close);
          const trimmed = inner.trim();
          if (trimmed && !trimmed.startsWith('<') && !/[<>]/.test(trimmed) && trimmed.includes(' ')) {
            const titleMatch = /^(.*?)\s+("[^"\n]*"|'[^'\n]*')$/.exec(trimmed);
            const dest = (titleMatch ? titleMatch[1] : trimmed).trim();
            const titlePart = titleMatch ? ` ${titleMatch[2]}` : '';
            if (looksLikeSpacedLinkDest(dest)) {
              out += `](<${dest}>${titlePart})`;
              i = close + 1;
              continue;
            }
          }
        }
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}
const trimSlashes = value => String(value || '').replace(/\/+$/, '');
// The pictures the raw-file route serves as images (`files.js`, `IMAGE`).
const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp|bmp|ico|avif)$/i;

// Resolve a path relative to `base` (e.g. a Markdown file's folder), collapsing internal `.` and `..` segments while
// leaving leading `..` escapes intact so `locate` rejects out-of-root paths.
function joinPath(base, path) {
  if (!base || !path || path.startsWith('/') || path === '~' || path.startsWith('~/')) return path;
  const parts = [];
  for (const part of `${base}/${path}`.split('/')) {
    if (part === '..' && parts.length && !['..', ''].includes(parts.at(-1))) parts.pop();
    else if (part !== '.' && (part || !parts.length)) parts.push(part);
  }
  return `${parts.join('/')}${path.endsWith('/') ? '/' : ''}`;
}

// Link, file, and Markdown renderer for the active chat (`ChatState.cwd`), or resolved relative to `base` for standalone
// Markdown previews.
function createText(view, base = '', place = null) {
  const { poly } = view;
  const baseOf = () => (typeof base === 'function' ? base() : base);
  // Files' `openFile`/`openFolder`, or the view's own where it opens in a folder of its own (`pageView`, a History session's tab).
  const openFile = (path, options) => (view.openFile ? view.openFile(path, options) : poly.workbench?.openFile(path, options));
  const openFolder = (path, options) => (view.openFolder ? view.openFolder(path, options) : poly.workbench?.openFolder?.(path, options));
  // Open a file according to per-extension `file-viewers` overrides first, then Settings' "Open files in" (`open-files-in`).
  // Built-in modes (`''`, `'source'`, `'preview'`, `'live'`, `'split'`, `'browser'`, `'browser-external'`) delegate uniformly to
  // `openFile` (and explicit line jumps open in the text editor at that line).
  const CANONICAL_EXT = { htm: 'html', markdown: 'md', mdx: 'md', tsv: 'csv' };
  const extOf = filePath => {
    const name = String(filePath || '').split('/').pop().toLowerCase();
    const dot = name.lastIndexOf('.');
    return dot > 0 ? name.slice(dot + 1) : '';
  };
  const viewerFor = filePath => {
    const viewers = poly.store.get('file-viewers', {});
    if (!viewers || typeof viewers !== 'object' || Array.isArray(viewers)) return undefined;
    const ext = extOf(filePath);
    if (!ext) return undefined;
    if (Object.hasOwn(viewers, ext)) return viewers[ext];
    const canonical = CANONICAL_EXT[ext];
    return canonical && Object.hasOwn(viewers, canonical) ? viewers[canonical] : undefined;
  };
  const openPath = (path, line = null, other = null) => {
    const handler = viewerFor(path);
    if (handler !== undefined) {
      if (!line && typeof handler === 'string' && handler.startsWith('external:')) {
        const app = handler.slice('external:'.length);
        const body = { target: 'editor', path, ...(app ? { app } : {}) };
        if (other) Promise.resolve(poly.post(`/api/open?${view.scope()}&folder=${enc(other.folder)}`, body)).catch(error => view.fail(error));
        else Promise.resolve(poly.open('editor', { path, ...(app ? { app } : {}) })).catch(error => view.fail(error));
        return;
      }
      openFile(other ? other.absolute : path, line ? { line } : {});
      return;
    }
    const app = poly.store.get('open-files-in', '');
    if (app && other) Promise.resolve(poly.post(`/api/open?${view.scope()}&folder=${enc(other.folder)}`, { target: 'editor', path, app })).catch(error => view.fail(error));
    else if (app) Promise.resolve(poly.open('editor', { path, app })).catch(error => view.fail(error));
    else openFile(other ? other.absolute : path, line ? { line } : {});
  };
  // Resolve a path inside the chat's folder or another project folder (stripping a redundant leading folder name when
  // present), or explain why it cannot be opened.
  function locate(filePath) {
    const currentBase = baseOf();
    const raw = joinPath(currentBase, String(filePath || '').trim());
    // Standalone Markdown preview and non-chat session tabs resolve against their own folder and delegate validation to `openFile`.
    if (currentBase) return raw && !raw.endsWith('/') ? { kind: 'file', path: raw } : { kind: 'directory' };
    const project = poly.state.project;
    if (!project) return { kind: 'no-project' };
    if (!raw) return { kind: 'directory' };
    // A `~/` home path is not relative to the chat's folder.
    if (raw.startsWith('~/')) return { kind: 'outside', path: raw };
    const root = trimSlashes(view.folder());
    let relative = raw;
    if (relative.startsWith('/')) {
      const target = trimSlashes(relative);
      if (target === root) return { kind: 'directory' };
      if (!target.startsWith(`${root}/`)) {
        const folder = (project.folders || []).map(item => trimSlashes(item.path)).find(path => path && path !== root && (target === path || target.startsWith(`${path}/`)));
        if (!folder) return { kind: 'outside', path: raw };
        if (target === folder) return { kind: 'directory' };
        const inside = target.slice(folder.length + 1);
        if (inside.split('/').some(part => !part || part === '.' || part === '..')) return { kind: 'outside', path: raw };
        return { kind: 'other', folder, relative: inside, absolute: target };
      }
      relative = target.slice(root.length + 1);
    }
    while (relative.startsWith('./')) relative = relative.slice(2);
    if (!relative || relative.endsWith('/')) return { kind: 'directory' };
    const parts = relative.split('/');
    if (parts.some(part => !part || part === '.' || part === '..')) return { kind: 'outside', path: raw };
    const own = root.split('/').pop() || '';
    if (parts.length === 1 && [own, project.name].some(name => name.toLowerCase() === relative.toLowerCase())) return { kind: 'directory' };
    if (project.available === false) return { kind: 'unavailable' };
    if (parts.length > 1 && parts[0] === own) return { kind: 'exact', relative: parts.slice(1).join('/') };
    return { kind: 'exact', relative };
  }
  // Do not treat a project on a disconnected machine as missing (the engine hasn't checked it).
  // Files outside project folders still open via `openPath` (supporting absolute and `~/` paths); relative "../x" paths
  // resolve against the chat's folder.
  function absolute(path) {
    if (path.startsWith('/') || path.startsWith('~/') || path === '~') return path;
    const root = trimSlashes(view.folder?.() || '');
    const parts = [];
    for (const part of `${root}/${path}`.split('/')) {
      if (part === '..') parts.pop(); else if (part && part !== '.') parts.push(part);
    }
    return `/${parts.join('/')}`;
  }
  // Resolve a folder link (`raw`, `file://...`, `~/...`, absolute, or relative to `base`/chat folder) into a clean path
  // for `poly.workbench.openFolder` and `poly.workbench.folderMenu`.
  function folderPathOf(raw) {
    const parsed = parseTarget(String(raw || '').trim());
    if (!parsed || parsed.kind !== 'file') return null;
    const value = joinPath(baseOf(), String(parsed.path || '').trim());
    if (!value) return null;
    if (value === '~' || value === '~/') return '~';
    if (value.startsWith('~/')) return trimSlashes(value) || '~';
    if (value.startsWith('/')) return trimSlashes(value) || '/';
    const clean = trimSlashes(value.replace(/^(?:\.\/)+/, ''));
    const root = trimSlashes(view.folder?.() || '');
    if (!clean) return root || null;
    if (!root) return clean;
    const parts = clean.split('/');
    const own = root.split('/').pop() || '';
    const project = poly.state.project;
    if (parts.length === 1 && [own, project?.name].filter(Boolean).some(name => name.toLowerCase() === clean.toLowerCase())) return root;
    if (parts.length > 1 && own && parts[0] === own) return absolute(parts.slice(1).join('/'));
    return absolute(clean);
  }
  function openFolderReference(raw) {
    const resolved = folderPathOf(raw);
    if (!resolved) { view.fail('That folder link can’t be opened.'); return; }
    const off = view.away();
    if (!resolved.startsWith('/') && !resolved.startsWith('~') && poly.state.project?.available === false) {
      view.fail(off ? `${off.name} is not connected.` : 'This project folder was deleted or moved');
      return;
    }
    Promise.resolve(openFolder(resolved, { mode: 'auto' })).catch(error => view.fail(error));
  }
  function explain(where) {
    if (where.kind === 'outside') { openPath(absolute(where.path), where.line); return; }
    if (where.kind === 'directory' && where.raw) { openFolderReference(where.raw); return; }
    const off = view.away();
    const message = {
      unavailable: off ? `${off.name} is not connected.` : 'This project folder was deleted or moved',
      directory: 'That folder link can’t be opened.',
    }[where.kind];
    if (message) view.fail(message);
  }
  // A link to a folder: none named, one ending in "/", one the chat knows as a folder (its own, a project's), or an
  // extensionless OS absolute / `~/` path (`looksLikeFolder`).
  function isFolderLink(raw) {
    const parsed = parseTarget(String(raw || '').trim());
    if (!parsed) return true;
    if (parsed.kind !== 'file') return false;
    const clean = trimSlashes(parsed.path);
    return !clean || clean !== parsed.path || locate(clean).kind === 'directory' || (parsed.line === null && looksLikeFolder(parsed.path));
  }
  // Web links open in the user's browser; folder links navigate via `openFolder`; file links open per `file-viewers` / "Open files in".
  function openReference(raw) {
    if (isFolderLink(raw)) { openFolderReference(raw); return; }
    const target = parseTarget(raw);
    if (!target || target.kind === 'invalid' || target.kind === 'unsupported') { view.fail('That link can’t be opened'); return; }
    if (target.kind === 'thread') {
      poly.openThread(target.id).catch(error => view.fail(error));
      return;
    }
    if (target.kind === 'conversation') {
      const chat = view.chat?.() || poly.state.chat;
      const listed = (chat?.background || []).find(item => item.id === target.id)
        || (chat?.subagents || []).find(item => item.id === target.id);
      view.background.open(listed || { id: target.id, kind: 'agent', title: target.id.slice(0, 8), agent: 'antigravity' });
      return;
    }
    if (target.kind === 'web') { Promise.resolve(poly.open('browser', { url: target.url })).catch(error => view.fail(error)); return; }
    const where = locate(target.path);
    if (where.kind === 'exact') openPath(where.relative, target.line);
    else if (where.kind === 'other') openPath(where.relative, target.line, where);
    else if (where.kind === 'file') openFile(where.path, target.line ? { line: target.line } : {});
    else explain({ ...where, line: target.line, raw });
  }
  // Context menu for links across conversation text (replies, step files, sub-agent tabs, Markdown previews): web URLs
  // offer Open in browser tab (Mac app), Open in default browser, and Copy link; folder links delegate to
  // `poly.workbench.folderMenu`; file links delegate to `poly.workbench.fileMenu`.
  const copied = text => navigator.clipboard.writeText(text).then(() => poly.ui.toast('Copied'), error => view.fail(error));
  // A file link's file as Files' `openFile` takes it (`openReference`): its path in the chat's folder, its whole path
  // in another of the project's folders or outside them; none for a folder, a project gone, or no file.
  function fileOf(raw) {
    const target = parseTarget(raw);
    if (target?.kind !== 'file' || isFolderLink(raw)) return null;
    const where = locate(target.path);
    const line = target.line ? { line: target.line } : {};
    if (where.kind === 'exact') return { path: where.relative, ...line };
    if (where.kind === 'other') return { path: where.absolute, ...line };
    if (where.kind === 'file') return { path: where.path, ...line };
    if (where.kind === 'outside') return { path: absolute(where.path), ...line };
    return null;
  }
  function linkMenu(event, raw, { folder = false } = {}) {
    if (event.defaultPrevented) return;
    const clean = String(raw || '').trim();
    const target = parseTarget(clean);
    const fail = error => view.fail(error);
    // A link in a message has the message's Rewind to here and Fork from here after its own items.
    const back = view.backItems?.(event) || [];
    const show = (at, items) => poly.ui.menu(at, back.length ? [...items, '-', ...back] : items);
    if (target?.kind === 'thread') {
      event.preventDefault();
      show(event, [
        { label: 'Open thread', run: () => poly.openThread(target.id).catch(fail) },
        '-',
        { label: 'Copy link', run: () => copied(target.url) },
      ]);
      return;
    }
    if (target?.kind === 'web') {
      event.preventDefault();
      show(event, [
        ...(poly.browser?.available ? [{ label: 'Open in browser tab', run: () => Promise.resolve(poly.browser.open({ url: target.url })).catch(fail) }] : []),
        { label: 'Open in default browser', run: () => Promise.resolve(poly.open('browser', { url: target.url })).catch(fail) },
        '-',
        { label: 'Copy link', run: () => copied(target.url) },
      ]);
      return;
    }
    if (folder || (target?.kind === 'file' && isFolderLink(clean))) {
      const resolved = folderPathOf(clean);
      if (!resolved) return;
      const at = { clientX: event.clientX, clientY: event.clientY };
      event.preventDefault();
      Promise.resolve((view.folderMenu || poly.workbench.folderMenu)(resolved)).then(items => { if (items?.length) show(at, items); }, fail);
      return;
    }
    const menuOf = view.fileMenu || poly.workbench?.fileMenu;
    const file = menuOf ? fileOf(clean) : null;
    if (!file) return;
    const at = { clientX: event.clientX, clientY: event.clientY };
    const answer = menuOf(file.path, file.line ? { line: file.line } : {});
    if (!answer) return;
    event.preventDefault();
    Promise.resolve(answer).then(items => { if (items) show(at, items); }, fail);
  }
  function clickable(node, action) {
    node.setAttribute('role', 'button');
    node.tabIndex = 0;
    node.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); action(); });
    node.addEventListener('keydown', event => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      event.stopPropagation();
      action();
    });
  }
  function inlineFolderIcon() {
    const svg = poly.ui.icon('folder');
    svg.style.width = '1em';
    svg.style.height = '1em';
    svg.style.marginRight = '3px';
    svg.style.verticalAlign = '-0.125em';
    return svg;
  }
  function appendLink(parent, label, target) {
    const clean = String(target || '').trim();
    const parsed = parseTarget(clean);
    const web = parsed?.kind === 'web';
    const thread = parsed?.kind === 'thread';
    const empty = !clean;
    const folder = !empty && !web && !thread && parsed?.kind === 'file' && isFolderLink(clean);
    const node = empty ? make('span') : make(web ? 'a' : 'span', web ? 'md-link' : thread ? 'md-link md-thread' : folder ? 'md-link md-folder' : 'md-link md-file');
    node.title = parsed?.kind === 'file' ? (parsed.line ? `${parsed.path}:${parsed.line}` : parsed.path) : clean;
    // Style file, folder, and thread links distinctly with their leading icon, accent color, and hover feedback.
    if (!web && !empty) node.append(thread ? poly.ui.icon('chat') : folder ? inlineFolderIcon() : poly.ui.icon('file'));
    if (web) {
      node.href = clean;
      node.rel = 'noopener noreferrer';
      node.addEventListener('click', event => { event.preventDefault(); openReference(clean); });
    } else if (!empty) clickable(node, () => (folder ? openFolderReference(clean) : openReference(clean)));
    if (!empty) node.addEventListener('contextmenu', event => linkMenu(event, clean, { folder }));
    if (typeof label === 'string') appendInline(node, label, true); else node.append(label);
    parent.append(node);
  }
  // Scan plain-text prose for `poly://threads/<id>` links, explicit OS absolute paths, `~/...` paths, and quoted paths
  // / Claude `@"..."` mentions, turning them into clickable inline links without false positives.
  function appendPlainText(parent, text, insideLink) {
    if (insideLink || !text || (!text.includes('/') && !text.includes('@"'))) { parent.append(text); return; }
    if (text.toLowerCase().includes('poly://threads/')) {
      PLAIN_THREAD_RE.lastIndex = 0;
      let last = 0;
      let match;
      while ((match = PLAIN_THREAD_RE.exec(text)) !== null) {
        if (match.index < last) continue;
        if (match.index > 0 && !PATH_BOUNDARY_BEFORE.test(text[match.index - 1])) continue;
        const raw = trimPathTrailingPunct(match[0]);
        const parsed = parseTarget(raw);
        if (parsed?.kind !== 'thread') continue;
        if (match.index > last) appendPlainPaths(parent, text.slice(last, match.index));
        const node = make('span', 'md-link md-thread');
        node.title = raw;
        node.append(poly.ui.icon('chat'), raw);
        clickable(node, () => openReference(raw));
        node.addEventListener('contextmenu', event => linkMenu(event, raw));
        parent.append(node);
        last = match.index + raw.length;
        if (PLAIN_THREAD_RE.lastIndex < last) PLAIN_THREAD_RE.lastIndex = last;
      }
      if (last < text.length) appendPlainPaths(parent, text.slice(last));
      return;
    }
    appendPlainPaths(parent, text);
  }
  function appendPlainPaths(parent, text) {
    if (!text || (!text.includes('/') && !text.includes('@"'))) { parent.append(text); return; }
    PLAIN_PATH_RE.lastIndex = 0;
    let last = 0;
    let match;
    while ((match = PLAIN_PATH_RE.exec(text)) !== null) {
      if (match.index < last) continue;
      if (match.index > 0 && !PATH_BOUNDARY_BEFORE.test(text[match.index - 1])) continue;
      const quotedMention = match[1];
      const quotedAbs = match[2];
      let raw;
      let linkStart = match.index;
      if (quotedMention !== undefined) {
        const leadWs = quotedMention.length - quotedMention.trimStart().length;
        raw = quotedMention.trim();
        linkStart = match.index + 2 + leadWs; // after @"
        if (!raw || raw.includes('..') || raw.includes('//')) continue;
        const cut = htmlFilePrefix(raw);
        if (cut) raw = cut;
        const parsedCheck = parseTarget(raw);
        if (!parsedCheck || parsedCheck.kind !== 'file' || !parsedCheck.path) continue;
        // Require a recognizable file/folder shape for quoted `@"..."` mentions.
        const isFileMention = looksLikeFile(raw) || (!raw.includes('/') && !raw.endsWith('/') && isKnownFileExt(fileExtOf(parsedCheck.path), true) && !HAS_CLI_FLAG.test(raw));
        const isFolderMention = !isFileMention && looksLikeFolder(raw);
        if (!isFileMention && !isFolderMention) continue;
      } else if (quotedAbs !== undefined) {
        const leadWs = quotedAbs.length - quotedAbs.trimStart().length;
        raw = quotedAbs.trim();
        linkStart = match.index + 1 + leadWs; // after "
        if (!raw || raw === '~/' || raw.includes('..') || raw.includes('//') || HAS_CLI_FLAG.test(raw)) continue;
        const cut = htmlFilePrefix(raw);
        if (cut) raw = cut;
      } else {
        raw = trimPathTrailingPunct(match[0]);
        if (!raw || raw === '~/' || raw.includes('..') || raw.includes('//')) continue;
        const cut = htmlFilePrefix(raw);
        if (cut) raw = cut;
        else raw = extendSpacedPath(text, raw, match.index + raw.length);
      }
      const parsed = parseTarget(raw);
      if (!parsed || parsed.kind !== 'file' || !parsed.path) continue;
      if (linkStart > last) parent.append(text.slice(last, linkStart));
      const p = parsed.path;
      let isFolder = false;
      if (parsed.line === null) {
        if (quotedMention !== undefined && !p.endsWith('/')) {
          isFolder = !looksLikeFile(raw) && looksLikeFolder(raw);
        } else {
          const base = (trimSlashes(p).split('/').pop() || '').toLowerCase();
          isFolder = !hasEarlierHtmlSegment(p) && !(FILE_NAMES.has(base) || ABS_FILE_NAMES.has(base) || isKnownFileExt(fileExtOf(base), true));
        }
      }
      const node = make('span', isFolder ? 'md-link md-folder' : 'md-link md-file');
      node.title = parsed.line ? `${parsed.path}:${parsed.line}` : parsed.path;
      node.append(isFolder ? inlineFolderIcon() : poly.ui.icon('file'), raw);
      clickable(node, () => (isFolder ? openFolderReference(raw) : openReference(raw)));
      node.addEventListener('contextmenu', event => linkMenu(event, raw, { folder: isFolder }));
      parent.append(node);
      last = linkStart + raw.length;
      if (PLAIN_PATH_RE.lastIndex < last) PLAIN_PATH_RE.lastIndex = last;
    }
    if (last < text.length) parent.append(text.slice(last));
  }
  // Resolve Markdown images safely under our CSP (`img-src 'self' data: blob:`): `data:` images render directly; files, in the
  // project or not, load through the engine's raw-file route (`files.js`); remote URLs and broken images fall back to clickable links
  // using their alt text. While a reply is streaming, keep images as links to avoid repeated uncached (`no-store`) fetches.
  let writing = false;
  function imageAddress(source) {
    // Markdown file previews supply their own image resolver via `place` (kept separate from `view` because the chat view
    // assigns this function onto `view.imageAddress`).
    if (place) return place(source);
    if (/^data:image\//i.test(source)) return source;
    const target = parseTarget(source);
    if (target?.kind !== 'file' || !IMAGE_FILE.test(target.path)) return null;
    const where = locate(target.path);
    if (where.kind === 'exact') return poly.url(`/api/files/raw?path=${enc(where.relative)}&${view.scope()}`);
    if (where.kind === 'other') return poly.url(`/api/files/raw?path=${enc(where.relative)}&folder=${enc(where.folder)}&${view.scope()}`);
    if (where.kind === 'outside') return poly.url(`/api/files/raw?path=${enc(where.path)}&${view.scope()}`);
    if (where.kind === 'file') {
      if (typeof view.scope !== 'function') return null;
      const scope = view.scope();
      const root = trimSlashes(view.folder?.() || '');
      const inside = scope && root && where.path.startsWith(`${root}/`) ? where.path.slice(root.length + 1) : null;
      const path = inside && !inside.split('/').some(part => !part || part === '.' || part === '..') ? inside : where.path;
      const params = [`path=${enc(path)}`];
      if (scope) params.push(scope);
      else if (view.connection?.()) params.push(`connection=${enc(view.connection())}`);
      return poly.url(`/api/files/raw?${params.join('&')}`);
    }
    return null;
  }
  function appendImage(parent, alt, destination, insideLink) {
    const given = String(destination || '').trim();
    const source = /^<(.+)>$/.exec(given)?.[1]
      || given.replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, '').trim();
    const address = insideLink || writing ? null : imageAddress(source);
    if (!address) {
      if (insideLink) parent.append(alt);
      else appendLink(parent, alt || source, source);
      return;
    }
    const isData = /^data:/i.test(source);
    const image = make('img', 'md-image');
    image.alt = alt;
    image.title = isData ? alt : source;
    image.addEventListener('error', () => {
      const link = make('span');
      appendLink(link, alt || source, source);
      image.replaceWith(...link.childNodes);
    }, { once: true });
    if (!isData) {
      clickable(image, () => openReference(source));
      image.addEventListener('contextmenu', event => linkMenu(event, source));
    }
    image.src = address;
    parent.append(image);
  }
  let lexer, richLexer;
  const getLexer = () => {
    const options = { gfm: true, breaks: true, tokenizer: { del(source) { if (!source.startsWith('~~')) return undefined; return false; } } };
    return rich ? richLexer ||= new globalThis.marked.Marked({ ...options, extensions: rich.mathExtensions })
      : lexer ||= new globalThis.marked.Marked(options);
  };
  function appendInline(parent, text, insideLink = false) {
    if (!globalThis.marked) { deferMarkdown(parent, text, node => appendInline(node, text, insideLink)); return; }
    inlineTokens(parent, globalThis.marked.Lexer.lexInline(encodeSpacedLinkTargets(text), getLexer().defaults), insideLink);
  }
  function inlineTokens(parent, tokens, insideLink = false) {
    for (const token of tokens || []) {
      if (token.type === 'mathInline') {
        const node = make('span', 'md-math'); rich.renderMath(node, token.text, token.display); parent.append(node);
      } else if (token.type === 'image') appendImage(parent, plainDecode(token.text), token.href, insideLink);
      else if (token.type === 'link') {
        if (insideLink) inlineTokens(parent, token.tokens, true);
        else appendLink(parent, token.text, token.href);
      } else if (token.type === 'codespan') {
        const text = plainDecode(token.text);
        const node = make('code', '', text);
        if (!insideLink) {
          if (parseTarget(text)?.kind === 'thread') {
            node.classList.add('md-thread'); node.title = text;
            clickable(node, () => openReference(text));
            node.addEventListener('contextmenu', event => linkMenu(event, text));
          } else if (looksLikeFile(text) && !isFolderLink(text)) {
            node.classList.add('md-file'); node.title = text;
            clickable(node, () => openReference(text));
            node.addEventListener('contextmenu', event => linkMenu(event, text));
          } else if (looksLikeFolder(text)) {
            node.classList.add('md-folder'); node.title = text;
            node.style.cursor = 'pointer';
            clickable(node, () => openFolderReference(text));
            node.addEventListener('contextmenu', event => linkMenu(event, text, { folder: true }));
          }
        }
        parent.append(node);
      } else if (['strong', 'em', 'del'].includes(token.type)) {
        const node = make(token.type);
        inlineTokens(node, token.tokens, insideLink); parent.append(node);
      } else if (token.type === 'br') parent.append(make('br'));
      else if (token.type === 'html') parent.append(token.raw);
      else appendPlainText(parent, plainDecode(token.text ?? token.raw), insideLink);
    }
  }
  function codeBlock(parent, text, language = '') {
    const block = make('div', 'code-block');
    const head = make('div', 'code-head');
    const pre = make('pre');
    pre.append(codeElement(text, language));
    const wrap = button('copy-btn wrap-btn', '', () => {
      const wrapped = pre.classList.toggle('wrapped');
      wrap.setAttribute('aria-pressed', String(wrapped));
      const label = wrapped ? 'Unwrap lines' : 'Wrap lines';
      wrap.title = label;
      wrap.setAttribute('aria-label', label);
    });
    wrap.setAttribute('aria-pressed', 'false');
    wrap.title = 'Wrap lines';
    wrap.setAttribute('aria-label', 'Wrap lines');
    wrap.append((view.svg || page.ui.icon)('wrap'));
    const actions = make('div', 'code-actions');
    actions.append(wrap, view.copyButton('Copy code', text));
    head.append(make('span', 'code-language', language || 'code'), actions);
    block.append(head, pre); parent.append(block);
  }
  // `loose`: a list item's text is its paragraphs, as CommonMark draws a loose list's items (marked's `listitem`).
  function appendProse(parent, tokens, loose = false) {
    for (const token of tokens) {
      if (token.type === 'space' || token.type === 'def') continue;
      if (token.type === 'math') {
        // A block still open while the reply is written shows as its source until it closes (`rich.js`, `mathOpens`).
        if (writing && !token.closed) { parent.append(make('p', '', token.raw.trimEnd())); continue; }
        const node = make('div', 'md-math'); rich.renderMath(node, token.text, true); parent.append(node); continue;
      }
      if (token.type === 'code') {
        if (token.lang?.toLowerCase() === 'mermaid' && !writing) { const node = make('div', 'md-diagram'); rich.renderDiagram(node, token.text); parent.append(node); }
        else if (['math', 'latex'].includes(token.lang?.toLowerCase()) && !writing) { const node = make('div', 'md-math'); rich.renderMath(node, token.text, true); parent.append(node); }
        else codeBlock(parent, token.text, token.lang || '');
        continue;
      }
      if (token.type === 'hr') { parent.append(make('hr')); continue; }
      if (token.type === 'blockquote') {
        const node = make('blockquote'); appendProse(node, token.tokens); parent.append(node); continue;
      }
      if (token.type === 'list') {
        const list = make(token.ordered ? 'ol' : 'ul');
        if (token.ordered) list.start = token.start;
        for (const item of token.items) {
          const li = make('li', item.task ? 'task' : '');
          appendProse(li, item.tokens, item.loose);
          if (item.task) {
            const check = make('input'); check.type = 'checkbox'; check.disabled = true; check.checked = item.checked;
            // In a loose item the box stands in its first paragraph, as marked's own renderer puts it.
            const first = li.firstElementChild;
            (item.loose && first?.tagName === 'P' ? first : li).prepend(check);
          }
          list.append(li);
        }
        parent.append(list); continue;
      }
      if (token.type === 'table') {
        const table = make('table'), head = make('thead'), body = make('tbody');
        const row = (cells, tag) => {
          const tr = make('tr');
          cells.forEach((cell, index) => {
            const td = make(tag);
            if (token.align[index]) td.style.textAlign = token.align[index];
            inlineTokens(td, cell.tokens); tr.append(td);
          });
          return tr;
        };
        head.append(row(token.header, 'th')); token.rows.forEach(cells => body.append(row(cells, 'td')));
        table.append(head, body); const wrap = make('div', 'md-table'); wrap.append(table); parent.append(wrap); continue;
      }
      if (token.type === 'html') { parent.append(token.raw); continue; }
      // A reply's `#` is an h3, so that its headings stay a reply's size; a file's drawn page keeps the document's levels
      // (`renderMarkdown`'s `document`), `#` an h1, as GitHub and VS Code draw a README.
      const node = make(token.type === 'heading' ? `h${view.document ? token.depth : Math.min(6, token.depth + 2)}` : token.type === 'text' && !loose ? 'span' : 'p');
      if (token.tokens) inlineTokens(node, token.tokens);
      else node.textContent = plainDecode(token.text ?? token.raw);
      parent.append(node);
    }
  }
  // With `firstLine` (the file's line `text` starts on), each top-level block carries the line it starts on
  // (`data-line`), as VS Code's preview marks its blocks for scroll sync (`markdown-it` `token.map`).
  function markdown(body, text, live = false, firstLine = null) {
    const source = encodeSpacedLinkTargets(String(text || ''));
    if (!globalThis.marked) { deferMarkdown(body, source, node => markdown(node, source, live, firstLine)); return; }
    if (!rich && /[$\\]|(?:^|\n)\s*(?:`{3,}|~{3,})(?:mermaid|math|latex)\b/i.test(source)) {
      deferMarkdown(body, source, node => markdown(node, source, live, firstLine), loadRich); return;
    }
    writing = live;
    try {
      const tokens = getLexer().lexer(source);
      if (firstLine === null) { appendProse(body, tokens); return; }
      let line = firstLine;
      for (const token of tokens) {
        const before = body.children.length;
        appendProse(body, [token]);
        for (let index = before; index < body.children.length; index += 1) body.children[index].dataset.line = String(line);
        line += (token.raw?.match(/\n/g) || []).length;
      }
    } finally { writing = false; }
  }
  // Incrementally patch a streaming reply container (`liveTail`): freeze finalized top-level blocks ended by a blank
  // line so Marked only lexes the active tail, keep DOM nodes for unchanged blocks untouched, and rebuild only the
  // changing tail token(s). Falls back to full lexing when link reference definitions (`def`) appear or while Marked /
  // rich math & diagram extensions are still loading.
  const FREEZABLE_BLOCKS = new Set(['paragraph', 'heading', 'code', 'hr', 'table']);
  const isFreezableToken = token => FREEZABLE_BLOCKS.has(token.type) && (token.type !== 'code' || /^[ \t]*(?:`{3,}|~{3,})/.test(token.raw || ''));
  function patchLiveMarkdown(body, cache, text) {
    const source = encodeSpacedLinkTargets(String(text || '').replace(/\r\n|\r/g, '\n'));
    if (cache.rendered && cache.text === source) return { changed: false, addedNodes: [], prefixChars: cache.totalChars };
    if (!globalThis.marked || (!rich && /[$\\]|(?:^|\n)\s*(?:`{3,}|~{3,})(?:mermaid|math|latex)\b/i.test(source))) {
      cache.text = source;
      cache.rendered = false;
      cache.frozenRaw = '';
      cache.frozenGroups = [];
      cache.frozenChars = 0;
      cache.tokens = [];
      cache.groups = [];
      cache.totalChars = 0;
      body.replaceChildren();
      markdown(body, source, true);
      return { changed: true, addedNodes: [...body.childNodes], prefixChars: 0 };
    }
    const lex = getLexer();
    let useFrozen = Boolean(cache.rendered && cache.frozenRaw && source.startsWith(cache.frozenRaw));
    let nextTokens = lex.lexer(useFrozen ? source.slice(cache.frozenRaw.length) : source);
    const hasDef = Object.keys(nextTokens.links || {}).length > 0 || nextTokens.some(token => token.type === 'def');
    const resetAll = hasDef || (Boolean(cache.frozenRaw) && !useFrozen) || !cache.rendered;
    if (resetAll) {
      if (useFrozen) nextTokens = lex.lexer(source);
      useFrozen = false;
      body.replaceChildren();
      cache.frozenRaw = '';
      cache.frozenGroups = [];
      cache.frozenChars = 0;
    }
    const prevTokens = resetAll ? [] : cache.tokens;
    const prevGroups = resetAll ? [] : cache.groups;
    // Never reuse the previous final token because newly appended text can alter its Markdown block structure.
    const maxStable = Math.min(Math.max(0, prevTokens.length - 1), nextTokens.length);
    let stable = 0;
    while (stable < maxStable && prevTokens[stable].type === nextTokens[stable].type && prevTokens[stable].raw === nextTokens[stable].raw) stable += 1;
    for (let i = stable; i < prevGroups.length; i += 1) {
      for (const child of prevGroups[i].nodes) child.remove();
    }
    const keptGroups = prevGroups.slice(0, stable);
    let prefixChars = cache.frozenChars || 0;
    for (const group of keptGroups) prefixChars += group.chars;
    const addedNodes = [];
    const fragment = document.createDocumentFragment();
    writing = true;
    try {
      for (let i = stable; i < nextTokens.length; i += 1) {
        const scratch = document.createDocumentFragment();
        appendProse(scratch, [nextTokens[i]]);
        const nodes = [...scratch.childNodes];
        let chars = 0;
        for (const child of nodes) chars += child.textContent.length;
        keptGroups.push({ nodes, chars });
        for (const child of nodes) { addedNodes.push(child); fragment.append(child); }
      }
    } finally { writing = false; }
    body.append(fragment);
    let totalChars = prefixChars;
    for (let i = stable; i < keptGroups.length; i += 1) totalChars += keptGroups[i].chars;
    // Advance the frozen prefix past finalized non-list/non-blockquote blocks cleanly closed by a blank line.
    let freezeUpTo = 0;
    if (!hasDef && nextTokens.length >= 3) {
      for (let i = 1; i < nextTokens.length - 1; i += 1) {
        if (nextTokens[i].type === 'space' && /\n\s*\n/.test(nextTokens[i].raw) && isFreezableToken(nextTokens[i - 1])) {
          freezeUpTo = i + 1;
        }
      }
    }
    if (freezeUpTo > 0) {
      let extraRaw = '';
      let extraChars = 0;
      for (let i = 0; i < freezeUpTo; i += 1) {
        extraRaw += nextTokens[i].raw;
        extraChars += keptGroups[i].chars;
      }
      if (source.startsWith(cache.frozenRaw + extraRaw)) {
        for (let i = 0; i < freezeUpTo; i += 1) cache.frozenGroups.push(keptGroups[i]);
        cache.frozenRaw += extraRaw;
        cache.frozenChars += extraChars;
        cache.tokens = nextTokens.slice(freezeUpTo);
        cache.groups = keptGroups.slice(freezeUpTo);
      } else {
        cache.tokens = nextTokens;
        cache.groups = keptGroups;
      }
    } else {
      cache.tokens = nextTokens;
      cache.groups = keptGroups;
    }
    cache.text = source;
    cache.rendered = true;
    cache.totalChars = totalChars;
    return { changed: true, addedNodes, prefixChars };
  }
  // A path as the chat's folder sees it; outside it, the end of the path.
  function shortPath(value) {
    const text = String(value || '');
    const root = trimSlashes(view.folder());
    if (root && text === root) return '';
    if (root && text.startsWith(`${root}/`)) return text.slice(root.length + 1);
    const parts = text.split('/');
    if (!text.startsWith('/') || parts.length <= 4) return text;
    const tail = parts.slice(-2).join('/');
    return `…/${tail.length <= 48 ? tail : parts[parts.length - 1]}`;
  }
  // Open a step's changed file in the Changes diff view, or directly as a file when it belongs to a secondary project
  // folder outside the chat's Git repo.
  function openStepFile(file) {
    const where = locate(file.path);
    if (where.kind === 'exact') poly.workbench?.review({ paths: [where.relative] });
    else if (where.kind === 'other') openPath(where.relative, null, where);
    // A folder of its own (`base`), with no chat's Changes to show it in: the file itself.
    else if (where.kind === 'file') openFile(where.path);
    else explain(where);
  }
  return { markdown, patchLiveMarkdown, appendImage, imageAddress, openReference, openFolderReference, openPath, locate, isFolderLink, shortPath, clickable, openStepFile, linkMenu };
}

// Shared Markdown preview renderer used by the Files editor preview (`renderMarkdown(text, { cwd, imageAddress, document })`;
// `document`: a file's own page, its headings at their own levels).
// Reuses `createText` without a chat context: relative links resolve against `cwd`, files open through `poly.workbench`,
// web links open in the user's browser (`poly.open`), `data:` images (or caller-provided `imageAddress`) display inline,
// and code blocks include Copy. Wrapped in `.md-preview > .markdown` so `chat.css` styles apply.
let mounted = null;
// Parse YAML front matter into a Metadata box above the preview (`final-files/markdown-preview.js`), lazy-loaded only
// when the file begins with `---`.
let frontLoad, front;
const loadFront = () => {
  frontLoad ||= import('./final-files/markdown-preview.js').then(module => { front = module; });
  frontLoad.catch(() => { frontLoad = null; });
  return frontLoad;
};
export function renderMarkdown(text, { cwd = '', document: whole = false, imageAddress = null } = {}) {
  const poly = mounted ? mounted.poly.root || mounted.poly : page;
  const copyButton = mounted ? mounted.copyButton : copyButtonOf(page.ui.icon, () => {});
  const fail = failIn(poly);
  const preview = { poly, svg: page.ui.icon, copyButton, fail, away: () => null, document: whole };
  const node = make('div', 'md-preview');
  const body = make('div', 'markdown');
  const view = createText(preview, String(cwd || '') || '/', imageAddress);
  const source = String(text ?? '');
  if (/^[^\n]*---/.test(source)) {
    deferMarkdown(body, source, content => {
      const found = front.frontMatter(source);
      if (found) { const meta = make('div', 'wb-doc-meta'); front.drawMetadata(meta, found.entries, { all: false }); node.prepend(meta); }
      const shown = found ? found.body : source;
      view.markdown(content, shown, false, 1 + (source.endsWith(shown) ? (source.slice(0, source.length - shown.length).match(/\n/g) || []).length : 0));
    }, loadFront);
  } else view.markdown(body, source, false, 1);
  node.append(body);
  return node;
}

// Standalone conversation view adapter for non-chat tabs (such as History sessions opened via
// `final-conversation/side.js` `openHistorySession`) built from page-level `poly` so they work in any pane even when no
// chat is open. Resolves relative paths against the session's own `folder` and `connection` via `openFile`'s `folder`
// and `chatId` options. Sub-agent rows do not open sub-tabs here (those belong to full Poly chats via `background.js`).
export function pageView(session) {
  const poly = page.root || page;
  const chatOf = () => session.chat;
  const agents = () => (poly.state.project ? poly.agentsOf(poly.state.project.id) || [] : poly.state.agents || []);
  const view = {
    poly, make, button, svg: poly.ui.icon, enc, span, setChildren, nameIn, agents,
    mark: id => agentMark(id, nameIn(agents(), id)),
    agentName: id => nameIn(agents(), id),
    isAcp: id => agents().find(agent => agent.id === id)?.kind === 'acp',
    chat: () => chatOf(),
    chatPath: (id, action = '') => `/api/chats/${enc(id)}${action ? `/${action}` : ''}`,
    folder: () => chatOf()?.cwd || session.folder || '',
    scope: () => (session.id ? `chatId=${enc(session.id)}` : ''),
    connection: () => session.connection || null,
    away: () => null,
    windowsFor: () => [],
    announce: () => {},
    fail: failIn(poly),
    background: { open: () => false },
    openFile: (path, options = {}) => poly.workbench?.openFile(path, { ...options, folder: view.folder(), connection: view.connection(), ...(session.id ? { chatId: session.id } : {}) }),
    openFolder: (path, options = {}) => poly.workbench?.openFolder?.(path, { ...options, folder: view.folder(), connection: view.connection(), ...(session.id ? { chatId: session.id } : {}) }),
    // File and folder link context menus scoped to this session's folder and machine, matching `openFile`/`openFolder`.
    fileMenu: (path, options = {}) => poly.workbench?.fileMenu?.(path, { ...options, folder: view.folder(), connection: view.connection(), ...(session.id ? { chatId: session.id } : {}) }),
    folderMenu: (path, options = {}) => poly.workbench?.folderMenu?.(path, { ...options, folder: view.folder(), connection: view.connection(), ...(session.id ? { chatId: session.id } : {}) }),
  };
  view.copyButton = copyButtonOf(view.svg, () => {});
  return Object.assign(view, createText(view, () => view.folder() || '/'));
}

// Shimmer highlight for active running steps/phases: a clipped duplicate layer translated via `transform` (compositor-
// only, avoiding repaints) over a 2 s cycle. Hidden from assistive technology and in-page find.
function shineOver(host) {
  const layer = make('span', 'shine');
  layer.setAttribute('aria-hidden', 'true');
  layer.inert = true;
  const copy = make('span', 'shine-copy');
  copy.append(...[...host.childNodes].map(child => child.cloneNode(true)));
  layer.append(copy);
  host.append(layer);
  return host;
}

// Describe a running turn's current phase and start timestamp: from turn start normally, from request start while
// waiting on a CLI prompt, or from the last event after 30 s of silence (`wait` disables the shimmer highlight).
const PHASE_WORDS = { reasoning: 'Thinking', responding: 'Writing', tool: 'Running tools', compacting: 'Organizing context' };
// Shared with side chats (`final-conversation/side.js`) for their status lines.
export function phaseIn(live, agentName) {
  // Stop sent (`LiveTurn.stopping`): "Stopping", counted from the Stop, until the CLI ends the turn.
  if (live.stopping) return { text: 'Stopping', since: live.stopping.since, wait: true };
  const pending = live.requests || [];
  if (pending.length) {
    const since = pending.map(item => item.at).filter(Boolean).sort()[0] || live.lastEventAt || live.startedAt;
    return { text: pending.every(item => item.kind === 'question') ? 'Waiting for your answer' : 'Waiting for your approval', since, wait: true };
  }
  // Setup script runs before the agent launches, so show setup status instead of attributing silence to the agent.
  if (live.phase === 'setup') return { text: 'Setting up environment', since: live.startedAt, wait: false };
  // Show the CLI's own retry countdown (`LiveTurn.retry`: Claude `api_retry`, Codex `error` with `willRetry`) as
  // "Retry in {seconds}s" beside the turn clock; no Retry button since the CLI retries automatically.
  const retryIn = Date.parse(live.retry?.at) - Date.now();
  if (retryIn > 0) return { text: `Retry in ${Math.ceil(retryIn / 1000)}s`, since: live.startedAt, wait: true };
  // A hook at work is the person's own and says nothing while it runs: it is never a wait for the agent.
  const hook = hookWords(live);
  const last = live.lastEventAt || live.startedAt;
  if (!hook && Date.now() - Date.parse(last) > 30000) return { text: `Waiting for ${agentName}`, since: last, wait: true };
  const text = live.phase === 'starting' ? `Starting ${agentName}` : live.retry ? 'Retrying' : PHASE_WORDS[live.phase] || 'Working';
  return { text: hook ? `${text} · ${hook}` : text, since: live.startedAt, wait: false };
}
// Hook runs at work (`LiveTurn.hooks`) as Codex's status row says them (`tui/src/history_cell/hook_cell.rs`
// `running_status_summary`): only once a run has gone on 300 ms (`HOOK_RUN_REVEAL_DELAY`), so quick ones never flash;
// the runs' status message where they share one, else "Running hook" or "Running hooks". Never a line of the turn.
const HOOK_REVEAL_MS = 300;
function hookWords(live) {
  const shown = (live.hooks || []).filter(hook => hook.status === 'running' && Date.now() - Date.parse(hook.at) >= HOOK_REVEAL_MS);
  if (!shown.length) return '';
  const messages = new Set(shown.map(hook => hook.statusMessage || ''));
  const [message] = messages;
  return messages.size === 1 && message ? message : shown.length > 1 ? 'Running hooks' : 'Running hook';
}
// A hook run kept as its own record (`src/turn.ts` `keepConversationHook`: a Codex run that blocked, failed or stopped, or
// said something) is drawn where it ran, among the turn's steps (`hookLine`); one that blocked the turn's own message is
// said under that message instead ("Hook blocked this message", `drawTurn`), as the Codex app says it. Of
// Claude's, only one that refused or stopped a message or errored is drawn, but for PreToolUse's, whose tool step says it; the rest are counted.
const hookSaid = hook => String(hook.output || '').replace(/^(warning|feedback|error|stop): /gm, '').trim();
const refusal = hook => hook.status === 'blocked' && String(hook.event).toLowerCase() === 'userpromptsubmit';
// Which message it blocked is the record's own (`hook.message`); an older record has none, and blocked the turn's own where
// nothing of the turn came before it.
const blockedOwn = (hook, turn) => refusal(hook) && (hook.message !== undefined ? hook.message === 'prompt'
  : !turn.items.some(item => item.type === 'step' || (item.type === 'message' && item.role !== 'notice')));
const hookShown = (record, turn) => Boolean(record.hook) && (record.agent === 'codex' ? !/^(completed|success)$/.test(record.hook.status) || Boolean(hookSaid(record.hook))
  : refusal(record.hook) || record.hook.status === 'stopped' || (record.hook.status === 'error' && record.hook.event !== 'PreToolUse'))
  && !blockedOwn(record.hook, turn);
// One that refused a message sent into the turn, by that message's id: drawn under it, in sight (`placeRefusals`).
const ofMessage = item => typeof item.hook.message === 'string' && item.hook.message !== 'prompt';
const hookItem = record => ({ ...record, type: 'hook' });

// ---- Tool steps: colour tones, icons, and expandable output boxes --------------------------------------------------
// Each step renders as a single row with its verb coloured by tool kind (read/search blue, command purple, edit amber,
// new file green, delete red, web teal, sub-agent orange); viewed images count as reads, unknown tools inherit text colour.
const TONE_OF_VERB = {
  Read: 'read', Find: 'read', Search: 'read', 'View image': 'read', Run: 'run', 'You ran': 'run', Edit: 'edit', Write: 'edit', Create: 'add',
  Delete: 'delete', Fetch: 'web', 'Search the web': 'web', Agent: 'agent',
};
// Leading icon per step kind (file, magnifier, terminal, pencil, new file, trash, globe, agent, question, image, or dot).
const ICON_OF_VERB = {
  Read: 'file', Find: 'search', Search: 'search', 'View image': 'image', Run: 'terminal', 'You ran': 'terminal', Edit: 'pencil', Write: 'pencil',
  Create: 'file-plus', Delete: 'trash', Fetch: 'globe', 'Search the web': 'globe', Agent: 'agent',
  Asked: 'question', Tasks: 'list',
};
// Shared with side chats (`final-conversation/side.js`).
export function createSteps(view) {
  // Optional explicit icon override (e.g. sparkle for reasoning/thinking steps).
  const stepIcon = (verb, icon = null) => {
    const node = view.svg(icon || ICON_OF_VERB[verb] || 'tool');
    node.classList.add('step-icon');
    return node;
  };
  const splitLines = text => { const value = String(text ?? ''); return value ? value.split('\n') : []; };
  // Render an edit as kept, removed, and added lines, collapsing long unchanged stretches to a line count.
  function editLines(before, after) {
    const a = splitLines(before);
    const b = splitLines(after);
    if (a.length * b.length > 1e6) return [...a.map(line => `- ${line}`), ...b.map(line => `+ ${line}`)];
    const lcs = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
    for (let i = a.length - 1; i >= 0; i -= 1) {
      for (let j = b.length - 1; j >= 0; j -= 1) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
    const rows = [];
    let i = 0;
    let j = 0;
    while (i < a.length || j < b.length) {
      if (i < a.length && j < b.length && a[i] === b[j]) { rows.push(`  ${a[i]}`); i += 1; j += 1; }
      else if (j >= b.length || (i < a.length && lcs[i + 1][j] >= lcs[i][j + 1])) { rows.push(`- ${a[i]}`); i += 1; }
      else { rows.push(`+ ${b[j]}`); j += 1; }
    }
    const shown = [];
    let start = 0;
    while (start < rows.length) {
      let end = start;
      while (end < rows.length && rows[end].startsWith('  ')) end += 1;
      if (end - start > 5) shown.push(rows[start], rows[start + 1], `⋯ ${end - start - 4} unchanged lines`, rows[end - 2], rows[end - 1]);
      else shown.push(...rows.slice(start, end));
      if (end < rows.length) { shown.push(rows[end]); end += 1; }
      start = end;
    }
    return shown;
  }
  // Render a Codex file change's unified diff (`FileChange.diff`, normalized in `src/turn.ts` `unifiedDiff`), collapsing
  // gaps between hunks into line counts and showing a size notice if the diff exceeds 2,000 lines.
  function patchLines(file) {
    const lines = splitLines(String(file.diff).replace(/\n\nMoved to: [^\n]*$/, '').replace(/\n$/, ''));
    if (lines.length > 2000) return ['Too many lines to show'];
    const rows = [];
    let next = null;
    for (const line of lines) {
      const hunk = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/.exec(line);
      if (hunk) {
        const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
        const first = Number(hunk[1]) + (count === 0 ? 1 : 0);
        if (next !== null && first > next) rows.push(`⋯ ${first - next} unchanged line${first - next === 1 ? '' : 's'}`);
        next = first + count;
      } else if (next === null || line.startsWith('\\')) continue;
      else if (line.startsWith('+') || line.startsWith('-')) rows.push(`${line[0]} ${line.slice(1)}`);
      else rows.push(`  ${line.slice(1)}`);
    }
    return rows;
  }
  const unwrapShell = command => /^(?:\/[\w./-]+\/)?(?:bash|zsh|sh)\s+(?:-(?:lc|cl|c)|-l\s+-c)\s+(['"])(.*)\1$/.exec(command)?.[2] || command;
  const firstString = input => Object.values(input).find(value => typeof value === 'string' && value.trim()) || '';
  function toolStep(name, input, result) {
    const path = input.file_path || input.notebook_path || input.path || '';
    const file = view.shortPath(path);
    const base = (verb, detail, output = result, mono = false) => ({ verb, detail, mono, output });
    switch (name) {
      case 'Read': case 'read_file': return { ...base('Read', file), title: path, ...(path ? { path } : {}), ...(IMAGE_FILE.test(path) ? { image: path } : {}) };
      case 'Edit': case 'MultiEdit': case 'edit_file': case 'NotebookEdit': {
        const edits = (Array.isArray(input.edits) ? input.edits : [input]).filter(edit => typeof edit.old_string === 'string' || typeof edit.new_string === 'string');
        const diff = edits.map(edit => editLines(edit.old_string, edit.new_string).join('\n')).join('\n\n');
        // The engine's full-input count is authoritative, including when the kept input was shortened.
        const counts = input.lineCounts || {};
        return { ...base('Edit', file, diff || result), diff: Boolean(diff), files: path ? [{ path, change: 'update', ...counts }] : [] };
      }
      case 'Write': case 'write_file': {
        const created = /\bcreated\b/i.test(result);
        const content = typeof input.content === 'string' ? input.content : null;
        return { ...base(created ? 'Create' : 'Write', file, content ?? result), files: path ? [{ path, change: created ? 'add' : 'update', ...input.lineCounts }] : [] };
      }
      case 'Glob': return base('Find', input.pattern || '', result, true);
      case 'Grep': case 'search_files': {
        const where = input.path && view.shortPath(input.path) ? `in ${view.shortPath(input.path)}` : '';
        return base('Search', [input.pattern, where].filter(Boolean).join(' '), result, true);
      }
      // Display a shell command inline in monospace, with its CLI description and full command in the tooltip and body.
      case 'Bash': {
        const command = input.command || '';
        const run = [command ? `$ ${command}` : '', result].filter(Boolean).join('\n');
        return { ...base('Run', unwrapShell(command), [input.description || '', run].filter(Boolean).join('\n'), true), title: [input.description, command].filter(Boolean).join('\n'), cmd: command, copy: run };
      }
      case 'WebFetch': return base('Fetch', input.url || '');
      case 'WebSearch': case 'search_web': return base('Search the web', input.query || '');
      case 'Task': case 'Agent': return base('Agent', input.description || '');
      case 'TodoWrite': return { skip: true };
      case 'AskUserQuestion': {
        const questions = Array.isArray(input.questions) ? input.questions : [];
        const asked = questions.map(question => String(question?.question || '').trim()).filter(Boolean);
        return base('Asked', asked.join(' · '), asked.join('\n'));
      }
      default: {
        const fallback = Object.keys(input).length ? JSON.stringify(input, null, 2) : '';
        return base(name, firstString(input).split('\n')[0].slice(0, 200), result || fallback);
      }
    }
  }
  // A call the CLI moved to the background to give the model a message sent now runs on there (`src/turn.ts`, `detached`).
  const STEP_WORD = { failed: 'failed', declined: 'declined', interrupted: 'stopped', background: 'moved to the background' };
  // A step of the log (src/contract.ts, the `step` record), or one of the running turn's, as what its line shows.
  function stepView(step) {
    const given = step.input && typeof step.input === 'object' ? step.input : {};
    const result = [step.output || '', Number.isInteger(step.exitCode) && step.exitCode !== 0 ? `Exit code ${step.exitCode}` : ''].filter(Boolean).join('\n');
    // Only applied edits count as file changes; declined or failed edits list none.
    const changed = (step.status === 'ok' ? step.files || [] : []).map(file => ({
      path: file.to || file.path, change: file.kind,
      ...(Number.isInteger(file.added) ? { added: file.added } : {}), ...(Number.isInteger(file.removed) ? { removed: file.removed } : {}),
    }));
    let shown;
    if (step.kind === 'search') shown = { verb: 'Search the web', detail: firstString(given) || String(step.output || '').split('\n')[0], output: result };
    else if (step.kind === 'image') shown = { verb: 'View image', detail: view.shortPath(firstString(given)), output: result, image: firstString(given), ...(firstString(given) ? { path: firstString(given) } : {}) };
    // User-initiated `!` shell commands (`input.user`) display under "You ran" above their output.
    else if (step.kind === 'command') shown = { ...toolStep('Bash', given, result), ...(given.user === true ? { verb: 'You ran', output: result } : {}) };
    else if (step.kind === 'reasoning') {
      // Agent reasoning (`reasoning` summary / Claude `thinking`): shows "Thinking" while active or "Thought for {elapsed}"
      // once done, with its first line inline (stripping Codex's bold heading) and expanding to full Markdown on click.
      const text = String(step.output || '');
      const verb = step.status === 'running' ? 'Thinking' : Number.isFinite(step.ms) ? `Thought for ${span(Math.max(1000, step.ms))}` : 'Thought';
      const first = (text.split('\n').find(line => line.trim()) || '').replace(/\*\*|__/g, '').trim();
      shown = { verb, detail: first, output: text, thought: true, icon: 'sparkle' };
    } else if (step.kind === 'file-change' && !(given.file_path || given.notebook_path || given.path)) {
      const kinds = new Set(changed.map(file => file.change));
      const verb = { add: 'Create', delete: 'Delete' }[kinds.size === 1 ? [...kinds][0] : 'update'] || 'Edit';
      const listing = changed.map(file => view.shortPath(file.path)).join('\n');
      shown = { verb, detail: listing.replaceAll('\n', ', ') || 'files', output: changed.length > 6 ? listing : '', copy: listing };
      // Expand Codex multi-file changes into per-file diffs headed by their paths, matching Claude edits.
      const patched = (step.status === 'ok' ? step.files || [] : []).filter(file => typeof file.diff === 'string' && file.diff);
      const rows = patched.flatMap((file, index) => [
        ...(patched.length > 1 ? [...(index ? [''] : []), view.shortPath(file.to || file.path) || file.to || file.path] : []),
        ...patchLines(file),
      ]);
      if (rows.length) Object.assign(shown, { output: rows.join('\n'), diff: true, copy: rows.join('\n') });
    } else shown = toolStep(step.title, given, result);
    if (changed.length) shown.files = changed;
    // Only an applied edit shows what it added and removed: Claude's edit tools give their counts from the tool's input.
    else if (step.status !== 'ok' && shown.files) shown.files = shown.files.map(file => ({ path: file.path, change: file.change }));
    if (STEP_WORD[step.status]) { shown.state = STEP_WORD[step.status]; shown.error = step.status === 'failed'; }
    if (step.kind === 'command' && Number.isFinite(step.ms)) shown.duration = commandSpan(step.ms);
    return shown;
  }
  // List up to six changed files per step with line counts (clicking opens the diff in Changes), plus "and N more".
  const CHANGE_WORD = { add: 'Added', delete: 'Deleted', update: 'Changed' };
  function stepFiles(files) {
    const list = make('span', 'step-files');
    list.append(...files.slice(0, 6).map(file => {
      const word = CHANGE_WORD[file.change] || 'Changed';
      const shown = view.shortPath(file.path) || file.path;
      const cut = shown.lastIndexOf('/');
      const name = make('span', 'step-file');
      if (cut >= 0) name.append(make('span', 'step-file-folder', shown.slice(0, cut + 1)));
      name.append(make('span', 'step-file-name', shown.slice(cut + 1)));
      name.dataset.change = file.change;
      name.title = `${word}: ${file.path}`;
      view.clickable(name, () => view.openStepFile(file));
      // Attach the shared file context menu (`linkMenu`) to step file links.
      if (file.change !== 'delete') name.addEventListener('contextmenu', event => view.linkMenu?.(event, file.path));
      const row = make('span', 'step-file-row');
      row.append(name);
      if (file.change !== 'update') row.append(make('span', 'sr-only', `(${word.toLowerCase()})`));
      if (file.added > 0) row.append(make('span', 'count-added', `+${file.added}`));
      if (file.removed > 0) row.append(make('span', 'count-removed', `−${file.removed}`));
      return row;
    }));
    if (files.length > 6) list.append(make('span', 'step-file-row step-files-more', `and ${files.length - 6} more`));
    return list;
  }
  const copyText = shown => shown.copy || shown.output || [shown.verb, shown.cmd || shown.detail].filter(Boolean).join(' ');
  // Render one step row (icon, coloured verb, files/target, status) shared by conversations and sub-agent tabs.
  // `shining` applies the shimmer highlight while running.
  function drawStepLine(entry, line, shown, shining = false) {
    const tone = TONE_OF_VERB[shown.verb];
    if (tone) entry.dataset.tone = tone;
    line.append(stepIcon(shown.verb, shown.icon));
    const what = shining ? make('span', 'shine-host') : line;
    what.append(make('span', 'step-verb', shown.verb));
    if (shown.files?.length) {
      line.classList.add('has-files');
      what.append(stepFiles(shown.files));
    } else if (shown.detail) {
      const detail = make(shown.mono ? 'code' : 'span', 'step-detail', shown.detail);
      detail.title = shown.title || shown.cmd || shown.detail;
      // Make file targets (reads, viewed images) clickable links with `linkMenu`, while clicking the rest of the row
      // still toggles the step body.
      if (shown.path && view.openReference) {
        detail.classList.add('step-file-link');
        view.clickable(detail, () => view.openReference(shown.path));
        detail.setAttribute('role', 'link');
        detail.addEventListener('contextmenu', event => view.linkMenu?.(event, shown.path));
      }
      what.append(detail);
    }
    if (shining) line.append(shineOver(what));
    if (shown.state) line.append(make('span', 'step-state', shown.state));
    if (shown.duration) line.append(make('span', 'step-state', shown.duration));
    return line;
  }
  // Cap rendered output at 64 KiB (tail for commands under "Earlier output not shown", head for reads/diffs/tools over
  // "Later output not shown"); "Show all" renders the full output on demand, and Copy always copies the full text.
  const SHOWN_MOST = 64 * 1024;
  function boundOf(text, tail) {
    if (text.length <= SHOWN_MOST) return null;
    if (tail) {
      const from = text.length - SHOWN_MOST;
      const line = text.indexOf('\n', from);
      return text.slice(line !== -1 && line + 1 < text.length ? line + 1 : from);
    }
    const line = text.lastIndexOf('\n', SHOWN_MOST);
    return text.slice(0, line > 0 ? line : SHOWN_MOST);
  }
  // A step of computer use through Poly's helper (the `poly-cua` MCP server): Claude Code's `mcp__poly-cua__cua_act`, Codex's
  // `cua_act` on that server (its running step does not yet name the server). Its row offers the Live CUA viewer, opened
  // beside this chat (`shell.js` `openCuaViewer`), as Orca's chat offers each browser run's page (`NativeChatBrowserPageButton`).
  const CUA_STEP = /^(?:mcp__poly-cua__)?cua_(?:snapshot|act)$/;
  const cuaStep = step => step.kind === 'tool' && CUA_STEP.test(step.title) && (!step.server || step.server === 'poly-cua');
  function liveViewButton() {
    const node = button('step-cua-btn', '', () => view.poly.commands.run('cua.viewer', { chat: view.chat()?.id ?? null }));
    node.title = 'Open Live CUA Viewer beside this chat';
    node.setAttribute('aria-label', 'Open Live CUA Viewer beside this chat');
    node.append(view.svg('monitor'));
    return node;
  }
  // Collapsible 28 px step row expanding into its full output or diff on click.
  function stepLine(step, opened, shining = false) {
    const shown = stepView(step);
    if (shown.skip) return null;
    const entry = make('div', `step${shown.error ? ' step-error' : ''}`);
    const expandable = Boolean(shown.output || shown.image);
    const line = drawStepLine(entry, make(expandable ? 'button' : 'div', 'step-line'), shown, shining);
    // Records arrive capped at 16,000 characters with `outputLength`; fetch the full output once on first expand (or on
    // Copy) via `GET /api/chats/:id/output?seq=` when the box displays that output.
    const cut = Number.isSafeInteger(step.seq) && Number.isSafeInteger(step.outputLength) && typeof step.output === 'string'
      && step.outputLength > step.output.length && !shown.diff && String(shown.output || '').includes(step.output);
    let asked = null;
    const wholeStep = () => (asked ||= view.poly.get(`${view.chatPath(view.chat()?.id, 'output')}?seq=${step.seq}`)
      .then(answer => stepView({ ...step, output: String(answer?.output ?? ''), outputLength: undefined }))
      .catch(error => { asked = null; throw error; }));
    entry.append(line, view.copyButton('Copy', cut ? () => wholeStep().then(copyText) : copyText(shown)));
    if (cuaStep(step)) {
      entry.append(liveViewButton());
      if (step.status === 'running') entry.dataset.running = '';
    }
    if (!expandable) return entry;
    line.type = 'button';
    const output = make(shown.thought || shown.image ? 'div' : 'pre', shown.thought ? 'step-output step-thought markdown' : 'step-output');
    // Defer populating the step body until first expand (unless already open); streaming output only updates once populated.
    let text = shown.output;
    let filled = false;
    let all = false;
    const tail = step.kind === 'command' || step.title === 'Bash';
    const cutLine = words => {
      const said = make('div', 'step-output-cut');
      said.append(make('span', '', words), button('link-btn step-output-all', 'Show all', () => { all = true; draw(); }));
      return said;
    };
    // A command's box follows its end, as T3's does (`CommandOutputPanel.tsx`, `followRef`: at the bottom when it opens
    // and as output comes, until the person scrolls up in it).
    const atEnd = () => output.scrollHeight - output.scrollTop - output.clientHeight <= 4;
    const draw = () => {
      const follow = tail && atEnd();
      output.replaceChildren();
      if (shown.image) { view.appendImage(output, 'Inspected image', shown.image, false); return; }
      if (shown.thought) { view.markdown(output, text, step.status === 'running'); return; }
      const part = all ? null : boundOf(text, tail);
      const body = part ?? text;
      if (part !== null && tail) output.append(cutLine('Earlier output not shown'));
      if (shown.diff) {
        const rows = body.split('\n');
        rows.forEach((row, index) => {
          let className = 'diff-row';
          if (row.startsWith('+ ')) className += ' added';
          else if (row.startsWith('- ')) className += ' removed';
          else if (row.startsWith('⋯ ')) className += ' folded';
          output.append(make('span', className, index < rows.length - 1 ? `${row}\n` : row));
        });
      } else output.append(document.createTextNode(body));
      if (part !== null && !tail) output.append(cutLine('Later output not shown'));
      if (follow) output.scrollTop = output.scrollHeight;
    };
    const fill = () => {
      filled = true;
      draw();
      if (!cut || asked) return;
      wholeStep().then(whole => { text = whole.output; draw(); }, error => view.fail(error));
    };
    entry.setOutput = next => { text = next; if (filled) draw(); };
    const id = `step:${step.id}`;
    // Expand user-run `!` shell commands directly to their output.
    const open = opened.get(id) ?? (step.kind === 'command' && (step.input?.user === true || view.poly.store.get('commandOutput', 'collapsed') === 'expanded'));
    output.hidden = !open;
    if (open) { fill(); if (tail) requestAnimationFrame(() => { output.scrollTop = output.scrollHeight; }); }
    line.setAttribute('aria-expanded', String(open));
    line.addEventListener('click', () => {
      if (output.hidden && !filled) fill();
      output.hidden = !output.hidden;
      opened.set(id, !output.hidden);
      line.setAttribute('aria-expanded', String(!output.hidden));
      if (tail && !output.hidden) output.scrollTop = output.scrollHeight;
    });
    entry.append(output);
    return entry;
  }
  // Active step row: preserve the DOM node while its text is unchanged so its shimmer highlight continues smoothly;
  // append streaming command output in place.
  function liveLine(step, opened, shining, kept) {
    const shown = stepView(step);
    if (shown.skip) return null;
    const key = JSON.stringify([shown.verb, shown.detail, shown.state, (shown.files || []).map(file => file.path), Boolean(shown.output), shining]);
    const old = kept.get(step.id);
    if (old && old.key === key) {
      if (old.output !== shown.output) {
        if (!shown.diff) old.node.setOutput?.(shown.output);
        old.node.querySelector(':scope > .copy-btn')?.replaceWith(view.copyButton('Copy', copyText(shown)));
        old.output = shown.output;
      }
      return old;
    }
    const node = stepLine(step, opened, shining);
    return node ? { key, node, output: shown.output } : null;
  }
  // Sub-agent step row, labeled canonically via `subagentName` (`final-frame/agents.js`: live item or `EndedSubagent`);
  // clicking opens the sub-agent tab.
  const STATE_WORD = { running: 'working', working: 'working', waiting: 'waiting', done: 'done', failed: 'failed', stopped: 'stopped' };
  function agentLine(step, live) {
    const given = step.input && typeof step.input === 'object' ? step.input : {};
    const chat = view.poly.state.chat;
    const task = chat?.background?.find(item => item.id === step.id);
    // A sub-agent can outlive its turn: its task's state where the chat still lists it, else its step's end.
    const state = task?.state || (live ? 'working' : { ok: 'done', failed: 'failed' }[step.status] || 'stopped');
    const ended = chat?.subagents?.find(item => item.id === step.id);
    const name = subagentName(task || ended || { title: step.title, type: given.type || given.path, task: given.task });
    const line = button(`step agent-step${state === 'failed' ? ' step-error' : ''}`, '', () => view.background.open({ id: step.id, kind: 'agent', title: name, agent: task?.agent || ended?.agent || step.agent || null }));
    line.dataset.tone = 'agent';
    line.append(stepIcon('Agent'), make('span', 'step-verb', name), make('span', 'step-state', STATE_WORD[state] || state));
    const facts = [given.model, given.effort ? `${given.effort} effort` : ''].filter(Boolean).join(' · ');
    if (facts) line.title = facts;
    return line;
  }
  // Format an edit tool's input as an inline diff for approval cards.
  const editDiff = input => (Array.isArray(input?.edits) ? input.edits : [input || {}])
    .filter(edit => typeof edit.old_string === 'string' || typeof edit.new_string === 'string')
    .map(edit => editLines(edit.old_string, edit.new_string).join('\n')).join('\n\n');
  // The task list a turn ended with, once, where the agent last changed it (`composer.js`, `taskSteps`): "Tasks", how many
  // were done of how many, opened by a click into every step, as T3 Code's quiet row opens to its steps
  // (`session-logic.ts`, "Tasks {done}/{total}"; `V2ItemInspector.tsx`).
  function tasksLine(step, opened) {
    const list = Array.isArray(step.input?.steps) ? step.input.steps : [];
    if (!list.length) return null;
    const entry = make('div', 'step tasks-step');
    const line = drawStepLine(entry, make('button', 'step-line'), { verb: 'Tasks', detail: `${taskCount(list)} done` });
    line.type = 'button';
    const body = make('ol', 'plan-list step-tasks');
    body.append(...taskSteps(make, view.svg, list));
    const id = `step:${step.id}`;
    body.hidden = !opened.get(id);
    line.setAttribute('aria-expanded', String(!body.hidden));
    line.addEventListener('click', () => {
      body.hidden = !body.hidden;
      opened.set(id, !body.hidden);
      line.setAttribute('aria-expanded', String(!body.hidden));
    });
    entry.append(line, body);
    return entry;
  }
  return { stepView, stepLine, drawStepLine, liveLine, agentLine, tasksLine, editDiff };
}

// Puts each message sent while a reply was written (`during`) right after that reply (`turnsOf`).
function placeDuring(turn) {
  const replies = new Set(turn.items.filter(item => item.type === 'message' && item.role === 'assistant').map(item => item.id));
  const moves = item => item.type === 'message' && typeof item.during === 'string' && replies.has(item.during);
  const after = new Map();
  for (const item of turn.items) if (moves(item)) after.set(item.during, [...(after.get(item.during) || []), item]);
  if (after.size) turn.items = turn.items.flatMap(item => (moves(item) ? [] : [item, ...((item.type === 'message' && after.get(item.id)) || [])]));
}
// A hook's refusal of a message sent into the turn comes right after that message, whichever was logged first.
function placeRefusals(turn) {
  const of = item => turn.items.find(other => other.type === 'message' && other.id === item.hook.message);
  const moved = turn.items.filter(item => item.type === 'hook' && ofMessage(item) && of(item));
  if (moved.length) turn.items = turn.items.flatMap(item => (moved.includes(item) ? [] : [item, ...moved.filter(hook => of(hook) === item)]));
}
// Shared turn renderer used by both the main chat (`mount`) and agent-session tabs (side chats, History sessions, and
// sub-agents in `final-conversation/side.js`). `view` provides `{ poly, chat, ...textHelpers }`; `deps` supplies
// `steps`, `composer` (or a model-name-only stub for sessions), `brief`, `cards`, `render`, `openSummary`, and
// `session` (when true, omits Poly-chat-only actions like Retry, Continue, Fork chat, Rewind, Unarchive, and setup actions).
export function createTurns(view, { steps, composer, brief = null, cards = null, render = () => {}, openSummary = () => null, session = false } = {}) {
  const { poly, svg } = view;
  // ---- Running turn phase and elapsed clock (fold header while active, `drawTurn`) -----------------------------------
  const count = value => (typeof value === 'number' ? value.toLocaleString() : 'unknown');
  function metricsFor(usage) {
    if (!usage) return [];
    const parts = [[usage.input, 'fresh input'], [usage.cacheRead, 'cache read'], [usage.cacheWrite, 'cache write'], [usage.output, 'output']];
    return [`This turn: ${parts.map(([value, label]) => `${count(value)} ${label}`).join(' · ')} tokens`];
  }
  // Format the active phase and elapsed seconds (or wait duration from `PendingRequest.at` / last event). While an
  // approval or question card is waiting, display "Working for {time}" without shimmer since the card explains the wait.
  const phaseOf = live => (live.requests?.length ? { text: 'Working', since: live.startedAt, wait: true } : phaseIn(live, view.agentName(live.agent)));
  const progressWords = make('span', 'running-words shine-host');
  const wordsText = document.createTextNode('');
  progressWords.append(wordsText);
  shineOver(progressWords);
  const wordsShine = progressWords.lastChild;
  const wordsCopy = wordsShine.firstChild;
  const progressTime = make('span', 'running-time');
  // Update the phase label and shimmer layer only when the text changes; tick only the seconds counter every second.
  // Token totals appear inside finished turn folds rather than beside the live fold chevron.
  function drawProgress() {
    const live = view.chat()?.status === 'running' ? view.chat().turn : null;
    if (!live) return;
    const phase = phaseOf(live);
    if (wordsText.data !== phase.text) { wordsText.data = phase.text; wordsCopy.textContent = phase.text; }
    if (wordsShine.hidden !== phase.wait) wordsShine.hidden = phase.wait;
    const since = Date.parse(phase.since);
    const time = Number.isFinite(since) ? span(Date.now() - since) : '';
    if (progressTime.textContent !== time) progressTime.textContent = time;
  }
  // Tick the running clock once per second only while a turn is active and the window is visible.
  let ticking = null;
  function tick() {
    clearTimeout(ticking);
    ticking = null;
    if (view.chat()?.status !== 'running' || document.hidden) return;
    drawProgress();
    ticking = setTimeout(tick, 1000);
  }

  // ---- Group log records into turns ---------------------------------------------------------------------------------
  // Persist user-toggled fold/step/plan/diagnostics disclosure state by id for the lifetime of the page across chat switches.
  const opened = new Map();
  const expandedPrompts = new Set();
  let nodes = new Map();
  let blocks = new Map();
  // Each turn's generated images, by turn id: the images it names (`key`) and the box drawn for them.
  let generatedBoxes = new Map();
  // Before build 26, `give` wrote its process-ended warning as a turnless notice even though the new turn had already
  // been accepted. Put those kept records back inside that preceding turn at render time. The text stays in the log and
  // History, while the notice now folds, scrolls and leaves the bounded window with the turn it describes.
  const PROCESS_ENDED_NOTICE = /'s process was ended for this turn\. With it ended: .+\.$/;
  function turnsOf(records, chat = view.chat()) {
    const turns = new Map();
    const order = [];
    // The turn whose records are currently passing. Its header normally sets it; a bound record also sets it when an
    // earlier records page left the header out. It is cleared at that turn's end so a later loose notice cannot drift
    // backward onto an unrelated turn.
    let currentTurnId = null;
    const turnOf = (id, agent) => {
      let turn = turns.get(id);
      if (!turn) {
        turn = { id, agent: agent || null, model: null, effort: null, cause: id === chat?.importedTurn ? 'import' : null, review: null, clearContext: false, at: null, prompt: null, items: [], end: null, reported: false, files: new Map(), switched: null };
        turns.set(id, turn);
        order.push(turn);
      }
      if (!turn.agent && agent) turn.agent = agent;
      return turn;
    };
    // Skip turns withdrawn by a rewind record along with all their messages, steps, answers, and end records.
    const withdrawn = withdrawnTurns(records, chat);
    // The turn that wrote the latest task list, the only one the chat can hold over the box (`ChatState.plan`, which a
    // turn's start clears: `log-derive.ts`), marked `lastList` (`drawTurn`).
    let listed = null;
    for (const record of records) {
      const boundTurn = typeof record.turn === 'string' ? record.turn : null;
      if (record.type === 'turn' || (boundTurn && currentTurnId !== boundTurn)) {
        currentTurnId = boundTurn;
      }
      if (boundTurn && withdrawn.has(boundTurn)) continue;
      if (record.type === 'turn') {
        // Suppress the loose automatic-switch notice written before a limit-switch turn; the switch divider displays it.
        if (record.cause === 'limit' && order.at(-1)?.loose?.role === 'notice') order.pop();
        const turn = Object.assign(turnOf(record.turn, record.agent), { agent: record.agent, model: record.model, effort: record.effort, cause: record.cause, review: record.review || null, clearContext: Boolean(record.clearContext), at: record.at, why: record.why, brief: record.brief, ranOn: record.ranOn });
        // Imported turns render the session's prior messages directly.
        if (record.cause === 'import' && turn.prompt) { turn.items.unshift(turn.prompt); turn.prompt = null; }
        // A Continue triggered by API-key failover (`src/engine.ts` `keyRefused`) renders cleanly beneath its failover
        // divider without duplicating the synthetic Continue prompt or an empty failed attempt's heading/error (`carried`,
        // `drawTurn`). Only one agent heading is drawn across the original attempt and its key-failover continuations.
        const keyed = record.cause === 'continue' && order.at(-2)?.loose?.continued === true && order.at(-1) === turn;
        if (keyed) {
          const refused = order.slice(0, -2).findLast(entry => !entry.loose);
          if (refused) {
            refused.carried = true;
            turn.under = Boolean(refused.under) || shownWork(refused);
          }
        }
        // A same-agent Continue shows the prompt recorded on its `turn` record (`src/engine.ts`, `begin`) as the user message.
        if (record.cause === 'continue' && typeof record.words === 'string' && !turn.prompt && !keyed) {
          turn.prompt = { type: 'message', id: `continue-${record.turn}`, turn: record.turn, seq: record.seq, at: record.at, role: 'user', agent: record.agent, text: record.words };
        }
      } else if (record.type === 'message') {
        // Attach the provider's refused-turn error as the failover divider's tooltip.
        if (!record.turn) {
          const processEnded = record.role === 'notice' && record.agent === null && PROCESS_ENDED_NOTICE.test(record.text || '');
          if (processEnded && currentTurnId && withdrawn.has(currentTurnId)) continue;
          const owner = processEnded && currentTurnId ? turns.get(currentTurnId) : null;
          if (owner) owner.items.push(record);
          else if (record.keys) order.push({ loose: record, tip: order.findLast(entry => !entry.loose)?.end?.error?.message || null });
          else order.push({ loose: record });
          continue;
        }
        const turn = turnOf(record.turn, record.agent);
        if (record.generated) { (turn.generated ||= []).push(record); continue; }
        if (record.hook || record.hooks) { (turn.hooks ||= []).push(record); if (hookShown(record, turn)) turn.items.push(hookItem(record)); continue; }
        if (record.role === 'user' && !record.steer && !turn.prompt && !turn.items.length && turn.cause !== 'import') turn.prompt = record;
        else turn.items.push(record);
        if (record.role === 'error') turn.reported = true;
      } else if (record.type === 'step') {
        const turn = turnOf(record.turn, record.agent);
        // Aggregate file changes from both the turn and its sub-agents; sub-agent steps remain inside the sub-agent tab.
        if (record.status === 'ok') for (const file of record.files || []) turn.files.set(file.to || file.path, file);
        // A task list is kept once, the turn's last, where the agent last changed it (`tasksLine`).
        if (record.kind === 'plan' && !record.sub) { turn.items = [...turn.items.filter(item => !(item.type === 'step' && item.kind === 'plan')), record]; listed = turn; }
        else if (record.kind !== 'plan' && !(record.sub && record.kind !== 'agent')) turn.items.push(record);
      } else if (record.type === 'answer') {
        const turn = turnOf(record.turn, record.agent);
        turn.items.push(record);
      } else if (record.type === 'turn-end') {
        turnOf(record.turn, null).end = record;
        if (currentTurnId === record.turn) currentTurnId = null;
      }
      // Render hand-off checkout notices inline between turns (`handoffNode`).
      else if (record.type === 'checkout') order.push({ loose: record });
      else if (record.type === 'meta' && record.turnPatch) turnOf(record.turnPatch.turn).patch = record.turnPatch;
      // How many pins a turn's note carried (`brief.pins`), said on its switch divider; none, nothing.
      else if (record.type === 'brief' && record.pins?.length && boundTurn) turnOf(boundTurn, null).pinsSent = record.pins.length;
    }
    if (listed) listed.lastList = true;
    // A message the person sent while the agent wrote a reply (`during`: Antigravity, which reads it once that reply
    // ends) comes right after that reply, drawn whole, as T3 Code places a steer after the reply in flight
    // (`provider-acp` `appendText`, `Orchestrator.ts` `nextTurnItemOrdinal`); the engine's note tells it so too
    // (`brief.ts` `drawnOrder`). A reply never written leaves it where it was sent; one being written, `drawTurn`.
    for (const turn of turns.values()) { placeDuring(turn); placeRefusals(turn); }
    // Render a switch divider whenever the agent or provider changes between turns (`log-derive.ts` `sessionFor`).
    let previous = null;
    for (const entry of order) {
      if (entry.loose) continue;
      if (previous?.agent && entry.agent && (previous.agent !== entry.agent || entry.why === 'provider') && entry.cause !== 'import') entry.switched = previous.agent;
      // Compare each turn's chosen model against the previous turn's chosen model (not reported id vs. chosen alias).
      const from = previous?.model;
      const to = entry.model;
      if (previous?.agent === entry.agent && from && to && from !== to && entry.cause !== 'import') entry.modelChanged = { from, to };
      // A session the CLI lost went on in the next turn, a new session given the whole note: its line says what pins went
      // (a switch to another agent carries its own divider with the count, so never show it twice).
      if (previous?.end?.error?.category === 'session-gone' && !entry.switched && entry.pinsSent) previous.goneSent = entry.pinsSent;
      previous = entry;
    }
    return order;
  }

  // Render Codex's proposed plan (`message.plan`): framed card headed "Plan" + first heading (or "Proposed plan"),
  // collapsing plans over 900 chars or 20 lines behind "Expand plan". "Implement this plan?" renders via `cards.js`.
  const HEADING = /^\s{0,3}#{1,6}\s+(.+?)(?:\s+#+)?\s*$/;
  function planParts(text) {
    const source = String(text || '');
    const lines = source.trimEnd().split(/\r?\n/);
    let start = HEADING.test(lines[0] || '') ? 1 : 0;
    while (lines[start]?.trim() === '') start += 1;
    if (HEADING.exec(lines[start] || '')?.[1].toLowerCase() === 'summary') {
      start += 1;
      while (lines[start]?.trim() === '') start += 1;
    }
    const title = lines.map(line => HEADING.exec(line)?.[1]).find(Boolean) || 'Proposed plan';
    return { title, body: lines.slice(start).join('\n'), long: source.length > 900 || source.split('\n').length > 20 };
  }
  function planCard(plan, body, record) {
    const box = make('div', 'plan-message');
    const head = make('div', 'plan-message-head');
    head.append(make('span', 'message-label', 'Plan'), make('span', 'plan-message-title', plan.title));
    // Attach plan summary actions (open in side panel, download) to the plan header (`cards.js` `planActions`).
    if (cards?.planActions) head.append(cards.planActions(record.text, record.id));
    box.append(head, body);
    if (!plan.long) return box;
    const key = `plan:${record.id}`;
    const toggle = button('btn btn-small plan-message-toggle', '', () => { opened.set(key, !opened.get(key)); show(); });
    const show = () => {
      const open = Boolean(opened.get(key));
      box.classList.toggle('folded', !open);
      toggle.textContent = open ? 'Collapse plan' : 'Expand plan';
      toggle.setAttribute('aria-expanded', String(open));
    };
    show();
    box.append(toggle);
    return box;
  }
  // A chat chosen with @ goes to the agent as its log's path (`ChatSummary.log`, `final-compose/mention.js`), which it
  // reads; the person is shown the chat's title, as the Codex app shows a mentioned chat by its title. The text kept and
  // sent is not changed.
  function chatsByTitle(text) {
    if (!text || !text.includes('.jsonl')) return text;
    let shown = text;
    for (const project of poly.state.projects || []) {
      for (const chat of project.chats || []) if (chat.log && shown.includes(chat.log)) shown = shown.split(chat.log).join(`@${chat.title || 'New chat'}`);
    }
    return shown;
  }
  // The images of messages this conversation drew, by address, each with the element that showed it, least recently drawn
  // first. A message drawn again (its chat opened again, its turn drawn anew) shows its image by the element that already
  // holds it: an image put back in the page is not loaded again (WebKit and Chromium load an image when its source is set,
  // or on insertion only where it has none yet), where a new element asks the engine, and another machine's link, for
  // every byte again, its answers being `no-store`. An image that failed is asked for again; one on screen twice at once,
  // or drawn twice in one drawing (`handed`, until the drawing's task ends), gets a second element. Only a chat's own
  // images (`/api/chats/:id/images/`) are kept: the engine names each anew and never changes it (`saveImage`), where a
  // Markdown image of a project file may change on disk between two drawings. Bounded by count and by the pixels of those
  // off screen (about eight full-screen Retina screenshots), whose encoded bytes the browser keeps while an element holds them.
  // A chat on another machine reads its images with `fetch` (`fetchImage`) and shows each from its bytes as they came, a
  // `Blob` behind an object address of the element's own (`showBytes`; the page's `img-src` takes `blob:`), decoded off
  // the main thread as any image is, off screen bounded by those bytes too; a second element for one of its images takes
  // the first's bytes, or waits on its load, never reading it again. An element's object address goes (`release`) when a
  // later drawing finds it on neither the page nor in the cache (`sweep`: left off screen, or the chat left), and when
  // the tab closes.
  const keptImages = new Map();
  const handed = new Set();
  const KEPT_IMAGES = 48;
  const KEPT_PIXELS = 40e6;
  const KEPT_DATA = 64 * 1024 * 1024;
  const bytesOf = new WeakMap();
  const objectAddresses = new Map();
  function showBytes(image, blob) {
    release(image);
    bytesOf.set(image, blob);
    const own = URL.createObjectURL(blob);
    objectAddresses.set(image, own);
    image.src = own;
  }
  function release(image) {
    const own = objectAddresses.get(image);
    if (!own) return;
    objectAddresses.delete(image);
    URL.revokeObjectURL(own);
  }
  // Only once its load is over: an element showing its image keeps it put back on the page, its address gone.
  function sweep() {
    const kept = new Set(keptImages.values());
    for (const image of [...objectAddresses.keys()]) {
      if (image.complete && !image.isConnected && !handed.has(image) && !kept.has(image)) release(image);
    }
  }
  function keptImage(address, build) {
    const held = keptImages.get(address);
    const usable = held && !held.isConnected && !handed.has(held)
      && (loading(held) || (held.getAttribute('src') && !(held.complete && !held.naturalWidth)));
    const image = usable ? held : build();
    if (!handed.size) queueMicrotask(() => handed.clear());
    handed.add(image);
    keptImages.delete(address);
    keptImages.set(address, image);
    const list = [...keptImages];
    let pixels = 0;
    let data = 0;
    for (let at = list.length - 1; at >= 0; at -= 1) {
      const [key, each] = list[at];
      // Off screen: neither on the page nor drawn in this drawing (whose elements are not on the page yet).
      const off = !each.isConnected && !handed.has(each);
      if (off) { pixels += each.naturalWidth * each.naturalHeight; data += bytesOf.get(each)?.size || 0; }
      if (list.length - at > KEPT_IMAGES || (off && (pixels > KEPT_PIXELS || data > KEPT_DATA))) {
        keptImages.delete(key);
        if (off) stopImage(each);
      }
    }
    sweep();
    return image;
  }
  // Loads of a chat's images from another machine, by address, each with the chat it is for, what stops it, and the
  // elements waiting for it (a second element for an address waits on the load already going, as the browser shares one
  // `<img>` load). Neither WebKit nor Chromium stops an `<img>`'s load when it leaves the page (nor WebKit when its `src`
  // is emptied), so a chat left before its images came kept the machine's link busy with them, every later read on it
  // waiting behind; a `fetch` stopped by its `AbortController` (`poly.raw`, the page's own requests) stops the reply where
  // it is (the engine and the link cancel a request let go of).
  const remoteLoads = new Map();
  const loading = image => [...remoteLoads.values()].some(load => load.images.has(image));
  function fetchImage(image, path, address) {
    const going = remoteLoads.get(address);
    if (going) { going.images.add(image); return; }
    const load = { chat: poly.state.chatId, stop: new AbortController(), images: new Set([image]) };
    remoteLoads.set(address, load);
    const mine = () => remoteLoads.get(address) === load && remoteLoads.delete(address);
    poly.raw(path, { signal: load.stop.signal, priority: 'low' })
      .then(reply => reply.blob())
      // Come: shown from its bytes. Failed (not stopped): asked for as an `<img>` asks, to show what it shows.
      .then(blob => {
        if (mine()) for (const each of load.images) showBytes(each, blob);
      }, () => { if (mine()) for (const each of load.images) each.src = address; });
  }
  // An element let go of: its load stops once no element waits on it.
  function stopImage(image) {
    for (const [address, load] of remoteLoads) {
      if (!load.images.delete(image) || load.images.size) continue;
      remoteLoads.delete(address);
      load.stop.abort();
    }
  }
  // Every load but those for the chat `keep` (one opened again while its images come keeps them coming).
  function stopImages(keep = null) {
    for (const [address, load] of [...remoteLoads]) {
      if (load.chat === keep) continue;
      remoteLoads.delete(address);
      load.stop.abort();
    }
  }
  // Render message attachments and agent-generated images via `poly.url`, each clickable to open in its own tab: by its
  // own address (`data-src` where it is shown from its bytes), and shown there from the bytes already come. Dragged out,
  // one shown from its bytes carries that address, as one shown by it does, not its object address, which is the page's
  // alone.
  function imagesNode(record, label = null) {
    const box = make('div', 'message-images');
    const remote = Boolean(view.connection?.());
    for (const file of record.images) {
      const path = `${view.chatPath(poly.state.chatId, 'images')}/${enc(file)}`;
      const address = poly.url(path);
      box.append(keptImage(address, () => {
        const image = make('img', 'message-image');
        image.alt = label || file;
        if (remote) {
          image.dataset.src = new URL(address, document.baseURI).href;
          // Shown at once from the bytes of the element already showing it (still on screen, so not reused), else read.
          const bytes = bytesOf.get(keptImages.get(address));
          if (bytes) showBytes(image, bytes);
          else fetchImage(image, path, address);
          image.addEventListener('dragstart', event => {
            if (!event.dataTransfer || !objectAddresses.has(image)) return;
            event.dataTransfer.setData('text/uri-list', image.dataset.src);
            event.dataTransfer.setData('text/plain', image.dataset.src);
          });
        } else image.src = address;
        view.clickable(image, () => {
          openConversationImage(view, image.dataset.src || image.src, label || record.imageNames?.[record.images.indexOf(file)] || file, bytesOf.get(image) || null);
        });
        image.title = 'Open image in new tab';
        return image;
      }));
    }
    return box;
  }
  // Remote Control's one mark (`composer.js` `phoneIcon`, the sidebar's drawing), named on hover.
  function deviceMark() {
    const mark = make('div', 'message-origin');
    mark.title = 'Sent from another device';
    mark.setAttribute('aria-label', 'Sent from another device');
    mark.append(phoneIcon());
    return mark;
  }
  function messageNode(record, writing = false) {
    const user = record.role === 'user';
    const row = make('article', `message ${user ? 'message-user' : 'message-reply'}${record.steer ? ' message-steer' : ''}${writing ? ' writing' : ''}`);
    if (record.id) row.id = `message-${record.id}`;
    const words = record.from?.text ?? record.text;
    row.setAttribute('aria-label', user ? (record.from ? `Message from ${record.from.name}` : record.steer ? 'Your note, added while the agent worked' : 'Your message') : `${view.agentName(record.agent)} response`);
    if (user && record.steer) row.append(make('div', 'message-label', 'Added while working'));
    // Show a small device icon on messages sent from another device via Remote Control.
    if (user && record.origin === 'remote') row.append(deviceMark());
    // Messages injected by a plugin or another session display under their sender's name.
    if (user && record.from) row.append(make('div', 'message-from', `From ${record.from.name}`));
    // Render user messages with the shared Markdown renderer so code blocks, lists, and links match the composer.
    const body = make('div', 'message-text markdown');
    const plan = !user && record.plan ? planParts(record.text) : null;
    view.markdown(body, plan ? plan.body : (user ? chatsByTitle(words) : record.text) || (user ? '' : 'No text response.'), writing);
    // Wrap user text in a collapsible bubble ("Show more"); omit the bubble for image-only messages.
    const bubble = user && words ? make('div', 'message-bubble') : null;
    if (bubble) { bubble.append(body); row.append(bubble); } else if (plan) row.append(planCard(plan, body, record)); else if (!user) row.append(body);
    if (record.images?.length) row.append(imagesNode(record));
    if (user && !record.steer && ((words || '').split('\n').length > 6 || (words || '').length > 520)) {
      const open = expandedPrompts.has(record.id);
      row.classList.add('long');
      row.classList.toggle('expanded', open);
      const more = button('link-btn', open ? 'Show less' : 'Show more', () => {
        const next = !expandedPrompts.has(record.id);
        if (next) expandedPrompts.add(record.id); else expandedPrompts.delete(record.id);
        row.classList.toggle('expanded', next);
        more.textContent = next ? 'Show less' : 'Show more';
      });
      bubble.append(more);
    }
    // Display timestamp and Copy button once the reply finishes streaming.
    if (writing) return row;
    const actions = make('div', 'message-actions');
    if (record.partial) actions.append(make('span', '', 'Cut short'));
    if (record.at) {
      const time = make('time', '', poly.ui.time(record.at));
      time.dateTime = record.at;
      actions.append(time);
    }
    if (words) actions.append(view.copyButton('Copy message', words));
    row.append(actions);
    return row;
  }
  // A message the agent sent to another chat (`to`): shown under "To <chat>" on the agent's side of the conversation
  // (mirroring "From <chat> (<agent>)" in `messageNode`) so it reads distinctly from replies addressed to the user.
  function sentNode(record) {
    const row = make('article', 'message message-sent');
    if (record.id) row.id = `message-${record.id}`;
    const words = String(record.to.text ?? (String(record.text ?? '').startsWith(`To ${record.to.name}: `) ? String(record.text).slice(`To ${record.to.name}: `.length) : record.text ?? ''));
    row.setAttribute('aria-label', `Message to ${record.to.name}`);
    row.append(make('div', 'message-from', `To ${record.to.name}`));
    const bubble = make('div', 'message-bubble');
    const body = make('div', 'message-text markdown');
    view.markdown(body, words);
    bubble.append(body);
    row.append(bubble);
    const actions = make('div', 'message-actions');
    if (record.at) {
      const time = make('time', '', poly.ui.time(record.at));
      time.dateTime = record.at;
      actions.append(time);
    }
    if (words) actions.append(view.copyButton('Copy message', words));
    row.append(actions);
    return row;
  }
  // Error/notice line: errors show a red mark, CLI message, optional actions (Retry, Continue anyway, Edit environment),
  // and expandable "View diagnostics" when a turn diagnosis is present. Notices render as a muted line. API-key failover
  // notices render as a quiet centered rule divider with the refused-attempt error in the tooltip.
  function shownWork(turn) { return turn.items.some(item => item.role !== 'error'); }
  function keyLine(record, tip = null) {
    const node = make('div', 'key-line');
    node.setAttribute('role', 'note');
    const words = make('span', '', record.text || '');
    words.title = tip || record.text || '';
    node.append(words);
    return node;
  }
  function noteNode(record, actions = [], diagnostics = null) {
    if (record.role !== 'error') return make('div', 'note', record.text || '');
    const node = make('div', 'note note-error');
    node.setAttribute('role', 'note');
    node.append(svg('alert'), make('span', '', record.text || 'The agent stopped before finishing.'));
    let toggle = null;
    if (diagnostics) {
      toggle = button('link-btn', '', () => { opened.set(diagnostics.key, !opened.get(diagnostics.key)); show(); });
      const show = () => {
        const open = Boolean(opened.get(diagnostics.key));
        diagnostics.node.hidden = !open;
        if (open && !diagnostics.node.firstChild) later().then(module => diagnostics.node.replaceChildren(module.diagnosticsNode(view, diagnostics.turn, diagnostics.chat))).catch(view.fail);
        toggle.textContent = open ? 'Hide diagnostics' : 'View diagnostics';
        toggle.setAttribute('aria-expanded', String(open));
      };
      show();
      node.append(toggle);
    }
    for (const action of actions) {
      const go = button('btn btn-small', action.label, action.run);
      go.disabled = Boolean(action.disabled);
      if (action.title) go.title = action.title;
      node.append(go);
    }
    if (!diagnostics) return node;
    const box = make('div', 'note-diagnosed');
    box.append(node, diagnostics.node);
    return box;
  }
  // Inline hand-off notice for `checkout` records ("Handed off to {destination}": worktree, local folder, or machine).
  function handoffNode(record) {
    if (record.moved && record.project) {
      const clean = String(record.project).replace(/\/+$/, '');
      const parts = clean.split('/').filter(Boolean);
      const label = parts.length <= 2 ? clean : `…/${parts.slice(-2).join('/')}`;
      const note = make('div', 'note', `Moved to ${label}`);
      note.title = clean;
      return note;
    }
    let destination = record.worktree ? 'worktree' : 'local';
    if (record.project) {
      const id = view.connection();
      destination = id ? (poly.state.connections || []).find(item => item.id === id)?.name || id : 'this Mac';
    }
    return make('div', 'note', `Handed off to ${destination}`);
  }
  // Per-turn render error boundary ("This turn couldn't render" with Try again) so a broken turn never blanks the chat.
  function failedTurn(turn, error) {
    console.error(error);
    const node = make('section', 'turn');
    node.dataset.turn = turn.id;
    node.append(noteNode({ role: 'error', text: "This turn couldn't render" }, [{ label: 'Try again', run: () => { blocks.delete(turn.id); render(); } }]));
    return node;
  }
  // While paused on a failed setup script, offer "Continue anyway" (`POST /api/chats/:id/setup`) and "Edit environment"
  // (opening the project's Local environment dialog via `projects.js`).
  let continuingSetup = null;
  // Auto-fix (`final-conversation/later.js`): opens a fresh chat pre-filled with a setup-repair draft in `poly.root.composer`
  // with the failed chat's selections, leaving the failed chat untouched until the user sends the draft.
  let fixingSetup = null;
  async function autoFix(chat, failure) {
    const selection = composer.selectionBody();
    fixingSetup = chat.id;
    render();
    try {
      const { plainOutput, repairPrompt } = await later();
      const tabs = await poly.get(view.chatPath(chat.id, 'terminals'));
      const tab = (Array.isArray(tabs) ? tabs : []).find(info => info.title === 'Setup');
      const output = tab ? plainOutput((await poly.get(`/api/terminals/${enc(tab.id)}`))?.data) : '';
      const text = repairPrompt(shell.projectById(chat.project)?.setup || '', failure?.text || '', output, selection.agent);
      const made = await poly.post(`/api/projects/${enc(chat.project)}/chats`, { worktree: true, noSetup: true });
      shell.applySummary(made);
      await poly.post(view.chatPath(made.id, 'select'), selection);
      await poly.openChat(made.id);
      poly.root.composer.fill(text);
    } catch (error) {
      view.fail(error);
    } finally {
      if (fixingSetup === chat.id) fixingSetup = null;
      render();
    }
  }
  function setupActions(chat, failure) {
    const run = () => {
      continuingSetup = chat.id;
      render();
      Promise.resolve(poly.post(view.chatPath(chat.id, 'setup'), { continue: true }))
        .catch(error => view.fail(error))
        .finally(() => { if (continuingSetup === chat.id) continuingSetup = null; render(); });
    };
    // Auto-fix uses Poly's `fix-setup` prompt, so offer it only when enabled in Settings › Prompts.
    return [
      { label: 'Continue anyway', run, disabled: continuingSetup === chat.id },
      { label: 'Edit environment', run: () => editActions(chat.project) },
      ...(poly.prompts?.enabled?.('fix-setup') === false ? [] : [{ label: 'Auto-fix', title: 'Fix worktree setup', run: () => autoFix(chat, failure), disabled: fixingSetup === chat.id }]),
    ];
  }
  // Render recorded approval/question answers: "Allowed: …", "Denied: …", or "Asked …" with "→ {answer}".
  const isDenial = record => record.kind !== 'question' && (record.choice ? record.choice === 'deny' : /^denied/i.test(record.answered));
  function answerNode(record) {
    if (record.kind === 'question') {
      const words = make('div', 'answer answer-question');
      words.append(make('span', 'answer-asked', `Asked ${record.asked}`), make('span', 'answer-given', `→ ${record.answered}`));
      const glyph = svg('question');
      glyph.classList.add('step-icon');
      const node = make('div', 'answer');
      node.append(glyph, words);
      return node;
    }
    const denied = isDenial(record);
    // One the CLI withdrew (`turn.ts` `relay.request-closed`) holds no decision of the person's: it says what happened.
    const closed = !record.choice && /^(withdrawn|answered on another device)/i.test(record.answered);
    const node = make('div', `answer ${closed ? '' : denied ? 'answer-denied' : 'answer-allowed'}`);
    const root = view.folder().replace(/\/+$/, '');
    const asked = String(record.asked).split('\n')[0];
    node.append(svg(closed ? 'minus' : denied ? 'close' : 'check'), make('span', '', `${closed ? record.answered : denied ? 'Denied' : 'Allowed'}: ${root ? asked.replaceAll(`${root}/`, '') : asked}`));
    node.title = record.answered;
    return node;
  }
  const cached = (record, build) => {
    const kept = nodes.get(record.seq);
    if (kept) return kept;
    const node = build();
    if (node && record.seq) node.dataset.seq = record.seq;
    nodes.set(record.seq, node);
    return node;
  };
  // Render a turn's items in order, grouping consecutive steps into a stable keyed container so DOM nodes stay put while streaming.
  let runBoxes = new Map();
  let liveLines = new Map();
  const stepLineOf = item => cached(item, () => steps.stepLine(item, opened));
  // Files Claude sent the person (its `SendUserFile` tool), drawn as a reply of its own: its caption, the pictures, a link
  // for any other file. One that failed, or that a saved session gives no answer for, stays a step.
  const sentFiles = item => item.type === 'step' && item.agent === 'claude' && item.title === 'SendUserFile' && item.status === 'ok' && Boolean(item.output) && Array.isArray(item.input?.files);
  function sentFilesNode({ id, at, agent, input }) {
    const caption = typeof input.caption === 'string' ? input.caption : '';
    const files = input.files.map(String);
    const row = messageNode({ id, at, agent, role: 'assistant', text: [caption, ...files].filter(Boolean).join('\n') });
    const body = row.querySelector('.message-text');
    body.replaceChildren();
    if (caption) view.markdown(body, caption);
    for (const file of files) {
      const line = make('p');
      // Its name goes in as it is, where a picture's own words are read as Markdown.
      const name = file.split('/').pop() || file;
      view.appendImage(line, document.createTextNode(name), `<${file.replace(/[%<>#?]/g, encodeURIComponent)}>`);
      const image = line.querySelector('img');
      if (image) { image.alt = name; image.title = file; }
      body.append(line);
    }
    return row;
  }
  // `actionAt` marks the error line carrying actions/diagnostics; `liveNodes` appends active in-progress steps (`liveStepLines`).
  function drawItems(items, liveNodes, actionAt, actions, diagnostics = null) {
    const out = [];
    let run = [];
    let first = null;
    const flush = () => {
      if (!run.length) return;
      const key = `steps:${first}`;
      let box = runBoxes.get(key);
      if (!box) { box = make('div', 'steps'); runBoxes.set(key, box); }
      setChildren(box, run);
      out.push(box);
      run = [];
      first = null;
    };
    const add = (node, id) => { if (!node) return; if (!run.length) first = id; run.push(node); };
    // Declined steps render with their declined status unless already preceded directly by the user's "Denied: …" record.
    let denial = null;
    for (const item of items) {
      if (item.type === 'step' && item.kind !== 'agent' && item.status === 'declined') {
        if (!denial) add(stepLineOf(item), item.id);
        denial = null;
        continue;
      }
      denial = item.type === 'answer' && isDenial(item) ? item : null;
      if (sentFiles(item)) {
        // A sub-agent's tab showed it as a step until its answer came.
        if (!nodes.get(item.seq)?.matches('.message')) nodes.delete(item.seq);
        flush();
        out.push(cached(item, () => sentFilesNode(item)));
        continue;
      }
      if (item.type === 'hook') { add(cached(item, () => hookLine(item)), item.id); continue; }
      if (item.type === 'step' && item.kind === 'plan') { add(cached(item, () => steps.tasksLine(item, opened)), item.id); continue; }
      if (item.type === 'step' && item.kind !== 'agent') { add(stepLineOf(item), item.id); continue; }
      flush();
      if (item.type === 'step') {
        const node = steps.agentLine(item, false);
        if (item.seq) node.dataset.seq = item.seq;
        out.push(node);
      }
      else if (item.type === 'answer') out.push(cached(item, () => answerNode(item)));
      else if (item.role === 'user' || item.role === 'assistant') out.push(cached(item, () => messageNode(item)));
      else if (item.to) out.push(cached(item, () => sentNode(item)));
      else if (item === actionAt) {
        const node = noteNode(item, actions, diagnostics);
        node.dataset.seq = item.seq;
        out.push(node);
      }
      else out.push(cached(item, () => noteNode(item)));
    }
    for (const line of liveNodes || []) add(line.node, line.id);
    flush();
    return out;
  }
  // Hide pending question steps while their interactive card is showing; render once answered.
  const liveStepsOf = live => (live?.steps || []).filter(step => step.kind !== 'plan' && !(step.sub && step.kind !== 'agent') && step.title !== 'AskUserQuestion');
  // A hook run where it ran, in Codex's words for it (`tui/src/history_cell/hook_cell.rs` `output_lines`): "Blocked by
  // hook", "Hook failed", "Hook stopped", else "Hook" before what it said; its event in the tooltip; all it said on a click.
  const HOOK_WORDS = { blocked: 'Blocked by hook', failed: 'Hook failed', error: 'Hook failed', stopped: 'Hook stopped', cancelled: 'Hook stopped' };
  function hookLine(item) {
    const { hook } = item;
    const failed = /^(blocked|failed|error|stopped|cancelled)$/.test(hook.status);
    const said = hookSaid(hook);
    const event = hook.event ? hook.event[0].toUpperCase() + hook.event.slice(1) : '';
    const entry = make('div', `step step-hook${failed ? ' step-error' : ''}`);
    const line = make(said ? 'button' : 'div', 'step-line');
    const glyph = svg(failed ? 'warning' : 'check');
    glyph.classList.add('step-icon');
    line.append(glyph, make('span', 'step-verb', HOOK_WORDS[hook.status] || 'Hook'));
    if (said) line.append(make('span', 'step-detail', said.split('\n')[0]));
    line.title = [event && `${event} hook`, said].filter(Boolean).join('\n');
    entry.append(line);
    if (said) {
      line.type = 'button';
      const id = `hook:${item.id}`;
      const body = make('pre', 'step-output', said);
      body.hidden = opened.get(id) !== true;
      line.setAttribute('aria-expanded', String(!body.hidden));
      line.addEventListener('click', () => {
        body.hidden = !body.hidden;
        opened.set(id, !body.hidden);
        line.setAttribute('aria-expanded', String(!body.hidden));
      });
      entry.append(body);
    }
    return entry;
  }
  // Active turn steps in start order with stable DOM nodes: running sub-agents sit inline inside the turn fold alongside
  // regular steps (staying in place when completed and collapsing cleanly with the fold); the last non-sub-agent step
  // carries the shimmer highlight.
  function liveStepLines(live) {
    const under = liveStepsOf(live);
    const shining = under.findLast(step => step.kind !== 'agent')?.id;
    const kept = new Map();
    const lines = [];
    for (const step of under) {
      const line = step.kind === 'agent' ? liveAgentLine(step) : steps.liveLine({ ...step, status: 'running', exitCode: null, files: [] }, opened, step.id === shining, liveLines);
      if (!line) continue;
      kept.set(step.id, line);
      lines.push({ id: step.id, node: line.node });
    }
    liveLines = kept;
    return lines;
  }
  // A sub-agent at work, its line kept while its name, state and facts read the same, so that a turn's events, which draw
  // it again many times a second, never take it from under the pointer.
  function liveAgentLine(step) {
    const node = steps.agentLine(step, true);
    const key = `${node.textContent}\n${node.title}\n${node.className}`;
    const old = liveLines.get(step.id);
    return old?.agent && old.key === key ? old : { key, node, agent: true };
  }
  // What follows the running turn's steps, out of its fold: the reply as it is written. Reuses the reply node and
  // already-finalized Markdown blocks across stream ticks so only the changing tail block(s) re-render and fade in.
  // Defers DOM patching while the user holds a non-collapsed text selection inside the streaming reply, flushing on
  // `selectionchange` as soon as the selection collapses or leaves it.
  let liveTailState = null;
  const hasSelectionIn = body => {
    const sel = window.getSelection?.();
    if (!sel || sel.isCollapsed) return false;
    return Boolean((sel.anchorNode && body.contains(sel.anchorNode))
      || (sel.focusNode && body.contains(sel.focusNode))
      || sel.containsNode?.(body, true));
  };
  function detachSelectionFlush(state) {
    if (!state?.onSelectionChange) return;
    document.removeEventListener('selectionchange', state.onSelectionChange);
    state.onSelectionChange = null;
  }
  function clearLiveTail() {
    if (liveTailState?.timer) clearTimeout(liveTailState.timer);
    detachSelectionFlush(liveTailState);
    liveTailState = null;
  }
  function applyLiveTail(state, text, phase) {
    const { node, body, md, id } = state;
    const patched = view.patchLiveMarkdown(body, md, text);
    if (patched.changed) arriveNodes(patched.addedNodes, id, patched.prefixChars);
    else {
      const now = performance.now();
      arriving.runs = arriving.runs.filter(run => now - run.at < FADE_MS);
    }
    // Show the typing cursor (`.message.writing`) only while chunks arrived within `FADE_MS` so it disappears when the
    // agent pauses or runs a tool.
    const arrivingNow = phase === 'responding' && arriving.runs.length > 0;
    node.classList.toggle('writing', arrivingNow);
    if (state.timer) { clearTimeout(state.timer); state.timer = 0; }
    if (arrivingNow) state.timer = setTimeout(() => { if (liveTailState?.node === node) { liveTailState.timer = 0; node.classList.remove('writing'); } }, FADE_MS);
  }
  function liveTail(live) {
    if (!live.text) { clearLiveTail(); return []; }
    const text = live.text.text || 'No text response.';
    if (!liveTailState || liveTailState.id !== live.text.id || liveTailState.agent !== live.agent) {
      clearLiveTail();
      const row = make('article', 'message message-reply');
      if (live.text.id) row.id = `message-${live.text.id}`;
      row.setAttribute('aria-label', `${view.agentName(live.agent)} response`);
      const body = make('div', 'message-text markdown');
      row.append(body);
      liveTailState = {
        id: live.text.id, agent: live.agent, node: row, body, timer: 0,
        deferredText: null, deferredPhase: null, onSelectionChange: null,
        md: { text: '', rendered: false, frozenRaw: '', frozenGroups: [], frozenChars: 0, tokens: [], groups: [], totalChars: 0 },
      };
    }
    const state = liveTailState;
    if (hasSelectionIn(state.body)) {
      state.deferredText = text;
      state.deferredPhase = live.phase;
      if (!state.onSelectionChange) {
        state.onSelectionChange = () => {
          if (liveTailState !== state || !state.body.isConnected) { detachSelectionFlush(state); return; }
          if (hasSelectionIn(state.body)) return;
          detachSelectionFlush(state);
          if (state.deferredText !== null) {
            const nextText = state.deferredText;
            const nextPhase = state.deferredPhase;
            state.deferredText = null;
            state.deferredPhase = null;
            applyLiveTail(state, nextText, nextPhase);
          }
        };
        document.addEventListener('selectionchange', state.onSelectionChange);
      }
      return [state.node];
    }
    state.deferredText = null;
    state.deferredPhase = null;
    detachSelectionFlush(state);
    applyLiveTail(state, text, live.phase);
    return [state.node];
  }
  // Keyed turn fold element (`<details>`) preserving DOM identity, hover, and user-chosen open state across redraws and
  // chat switches (`opened`). Wraps content in `.fold-body` so vertical spacing matches the turn inside `::details-content`.
  // Defaults to open while running and collapsed once finished unless toggled by the user (captured on click before
  // `toggle` so live redraws cannot race it). While running, the summary sticks to the viewport top (`.turn-live`), and
  // toggling restores the clicked summary's viewport position (`place`).
  const folds = new Map();
  function foldFor(turn, running) {
    const id = turn.id;
    const key = `fold:${id}`;
    let kept = folds.get(key);
    if (!kept) {
      const fold = make('details', 'turn-fold');
      const summary = make('summary', '');
      const body = make('div', 'fold-body');
      fold.append(summary, body);
      // Where the words stand on the screen; and where they stand at the line's own place in the turn, where it is not
      // stuck over the top of the scroll area.
      const wordsTop = () => (summary.firstElementChild ?? summary).getBoundingClientRect().top;
      const ownTop = () => { summary.style.position = 'static'; const top = wordsTop(); summary.style.position = ''; return top; };
      summary.addEventListener('click', () => {
        opened.set(key, !fold.open);
        const pane = fold.closest('.chat-scroll');
        if (!pane) return;
        // Put back at the next frame and the one after, whatever drew the turn meanwhile (the `toggle`'s drawing, or a
        // drawing that came before the `toggle` and made it a no-op), and after the `toggle`'s drawing where it comes
        // later: shut, the words where they stood; opened, the line at its own place where it stood, its steps under it,
        // where it was stuck. As far as the area scrolls: at a chat's end, with less than the area's height under it,
        // the shut line stands lower.
        const opening = !fold.open;
        const at = wordsTop();
        const place = () => {
          if (!pane.contains(summary)) return;
          const moved = (opening ? ownTop() : wordsTop()) - at;
          if (Math.abs(moved) > 1) pane.scrollTop += moved;
        };
        kept.place = place;
        requestAnimationFrame(() => { place(); requestAnimationFrame(() => { if (kept.place === place) { place(); kept.place = null; } }); });
      });
      fold.addEventListener('toggle', () => {
        if (fold.open === kept.drawn) return;
        opened.set(key, fold.open);
        kept.drawn = fold.open;
        if (kept.rebuilds || (view.chat()?.status === 'running' && view.chat().turn?.id === id)) render({ keepAnchor: true });
        kept.place?.();
      });
      kept = { fold, summary, body, words: make('span', ''), chevron: svg('chevron-right'), drawn: null, rebuilds: false, place: null };
      folds.set(key, kept);
    }
    const open = opened.get(key) ?? running;
    if (kept.fold.open !== open) kept.fold.open = open;
    kept.drawn = open;
    return kept;
  }
  // Fade in each newly streamed chunk over 0.7 s (disabled under Reduce motion). Re-wraps recent spans only inside
  // newly rendered tail nodes using character offsets from `prefixChars`, leaving finalized earlier blocks untouched.
  const FADE_MS = 700;
  let arriving = { id: null, shown: 0, runs: [] };
  function arriveNodes(roots, id, prefixChars = 0) {
    if (arriving.id !== id) arriving = { id, shown: 0, runs: [] };
    const texts = [];
    let total = prefixChars;
    for (const root of roots) {
      if (root.nodeType === Node.TEXT_NODE) { texts.push([root, total]); total += root.data.length; continue; }
      if (root.nodeType !== Node.ELEMENT_NODE) continue;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      for (let text = walker.nextNode(); text; text = walker.nextNode()) { texts.push([text, total]); total += text.data.length; }
    }
    const now = performance.now();
    if (total > arriving.shown) arriving.runs.push({ from: arriving.shown, at: now });
    arriving.shown = Math.max(arriving.shown, total);
    arriving.runs = arriving.runs.filter(run => now - run.at < FADE_MS);
    const runs = arriving.runs.map((run, index) => ({ from: run.from, to: arriving.runs[index + 1]?.from ?? total, delay: now - run.at }));
    for (const [text, start] of texts) {
      const end = start + text.data.length;
      const pieces = runs.filter(run => run.from < end && run.to > start)
        .map(run => ({ from: Math.max(run.from, start) - start, to: Math.min(run.to, end) - start, delay: run.delay }));
      if (!pieces.length) continue;
      // Fade inline code spans as a unit (background together with text).
      const code = text.parentNode?.tagName === 'CODE' && !text.parentNode.closest('pre') ? text.parentNode : null;
      if (code) {
        code.classList.add('arriving'); code.style.animationDelay = `${-Math.round(pieces[0].delay)}ms`;
        continue;
      }
      // From the last piece back, so the earlier offsets in the same text stay true.
      for (const piece of pieces.reverse()) {
        if (piece.to < text.data.length) text.splitText(piece.to);
        const target = piece.from > 0 ? text.splitText(piece.from) : text;
        const fade = make('span', 'arriving');
        fade.style.animationDelay = `${-Math.round(piece.delay)}ms`;
        target.replaceWith(fade);
        fade.append(target);
      }
    }
  }
  // Switch divider shown when the agent or provider changes: summarizes agent, provider (`ranOn` via `providerWords`),
  // model, effort, and reason (e.g. limit) so the turn below does not repeat a redundant header; clicking opens the Brief
  // tab to inspect the switch note that turn carried.
  function switchNode(turn, live) {
    const model = turn.model || (live ? live.model : turn.end?.effectiveModel) || null;
    const on = providerWords(turn.agent, turn.ranOn);
    const facts = [model ? composer.picker.modelName(turn.agent, model, Boolean(on)) : '', turn.effort ? effortWord(turn.effort) : ''].filter(Boolean);
    const why = turn.cause === 'limit' ? `${view.agentName(turn.switched)} reached its usage limit` : '';
    const line = button('switch-line', '', () => brief?.showTurn(turn.id));
    line.title = 'Show what it was given';
    const words = make('span', 'switch-words');
    const said = [`Continued with ${view.agentName(turn.agent)}${on ? ` on ${on}` : ''}`, ...facts, why].filter(Boolean).join(' · ');
    const text = make('span', '', said);
    text.title = said;
    // What pins the note carried, a record of that switch (it stays after they are unpinned).
    if (turn.pinsSent) {
      const sent = ` · ${turn.pinsSent} pinned sent`;
      text.append(make('span', 'switch-pins', sent));
      text.title = `${said}${sent}`;
    }
    words.append(view.mark(turn.agent), text);
    line.append(words);
    return line;
  }
  // Agent header above a turn's steps and reply: logo mark, agent name, display model name (never raw id when a display
  // name is known), and effort if chosen (e.g. "Claude · Haiku 5.5 · High").
  function headNode(turn, live) {
    const model = turn.model || (live ? live.model : turn.end?.effectiveModel) || null;
    const name = model ? composer.picker.modelName(turn.agent, model) : '';
    const rest = [name, turn.effort ? effortWord(turn.effort) : ''].filter(Boolean).map(word => ` · ${word}`).join('');
    const node = make('div', 'reply-head');
    const who = make('span', 'reply-who');
    who.append(make('span', 'reply-agent', view.agentName(turn.agent)), ...(rest ? [rest] : []));
    node.append(view.mark(turn.agent), who);
    return node;
  }
  // Collapsible changed-files summary ("2 files changed +32 −3") listing per-file rows: clicking the summary opens
  // Review (Last turn for the final turn) on the first file's diff, and clicking a file opens its diff. Starts open and
  // persists collapsed state per turn for the lifetime of the page (`folds`).
  const filesShut = new Set();
  function filesNode(turn, last) {
    const files = [...turn.files.values()];
    const total = files.reduce((sum, file) => ({ added: sum.added + (file.added || 0), removed: sum.removed + (file.removed || 0) }), { added: 0, removed: 0 });
    const relative = file => { const where = view.locate(file.to || file.path); return where.kind === 'exact' ? where.relative : null; };
    const box = make('div', 'turn-files');
    const head = button('turn-files-head', '', () => poly.workbench?.review({ paths: files.map(relative).filter(Boolean), lastTurn: last }));
    head.append(make('span', '', `${files.length} file${files.length === 1 ? '' : 's'} changed`));
    if (total.added) head.append(make('span', 'count-added', `+${total.added}`));
    if (total.removed) head.append(make('span', 'count-removed', `−${total.removed}`));
    head.title = 'Review changes';
    const list = make('div', 'turn-files-list');
    const fold = button('turn-files-fold', '', () => {
      if (filesShut.has(turn.id)) filesShut.delete(turn.id); else filesShut.add(turn.id);
      showFold();
    });
    fold.append(svg('chevron-right'));
    fold.setAttribute('aria-label', 'Changed files');
    const showFold = () => {
      const open = !filesShut.has(turn.id);
      list.hidden = !open;
      fold.setAttribute('aria-expanded', String(open));
      fold.title = open ? 'Hide files' : 'Show files';
    };
    showFold();
    const top = make('div', 'turn-files-top');
    top.append(fold, head);
    box.append(top, list);
    // Undo / Reapply button at the trailing edge of the changed-files summary: reverts or reapplies the turn patch in
    // place (`src/engine.ts` `applyConversationPatch`), reporting partial reverts if files outside the chat's folder
    // were skipped by Git.
    if (turn.patch && turn.end && view.chat()?.status !== 'running' && /^diff --git "?a\/[^/]/m.test(turn.patch.patch || '')) {
      const undo = !turn.patch.undone;
      const action = button('btn btn-small', undo ? 'Undo' : 'Reapply', async () => {
        const id = poly.state.chatId;
        action.disabled = true;
        try {
          const { skipped = [] } = await poly.post(view.chatPath(id, 'turn-patch'), { turn: turn.id, undo }) || {};
          poly.ui.toast(!skipped.length ? (undo ? 'Changes reverted' : 'Changes reapplied')
            : `${undo ? 'Some changes reverted' : 'Some changes reapplied'}. Left as ${skipped.length === 1 ? 'it is' : 'they are'}, outside this folder: ${skipped.map(file => view.shortPath(file) || file).join(', ')}`);
        }
        // Poly's own refusal (it has a `code`) in its words; Git's, in the Codex app's (`.revertPatchError`, `.reapplyPatchError`).
        catch (error) { view.fail(error.code ? error : undo ? 'Failed to revert changes' : 'Failed to reapply changes'); }
        finally { action.disabled = false; }
      });
      top.append(action);
    }
    for (const file of files) {
      const target = file.to || file.path;
      const path = relative(file);
      const row = button('turn-file', '', () => { if (path) poly.workbench?.review(last ? { paths: [path], lastTurn: true } : { paths: [path] }); else view.openReference(target); });
      // Its folder and its name apart, as a step writes its files (`stepFiles`), the folder giving way first.
      const shown = view.shortPath(target) || target;
      const cut = shown.lastIndexOf('/');
      const where = make('span', 'turn-file-path');
      if (cut >= 0) where.append(make('span', 'turn-file-folder', shown.slice(0, cut + 1)));
      where.append(make('span', 'turn-file-name', shown.slice(cut + 1)));
      row.append(where);
      if (file.added) row.append(make('span', 'count-added', `+${file.added}`));
      if (file.removed) row.append(make('span', 'count-removed', `−${file.removed}`));
      row.title = target;
      list.append(row);
    }
    return box;
  }
  // One-line status for an incomplete turn (failures use their own error line). "You stopped after" applies to explicit
  // user stops ("Stopped by the user."); CLI-initiated stops (e.g. a Codex Deny) display the recorded text verbatim.
  const POLY_STOPPED = 'Poly stopped while this turn ran.';
  const USER_STOPPED = 'Stopped by the user.';
  function endWords(turn) {
    const error = turn.end?.error;
    if (!error || turn.end.status === 'completed') return null;
    if (error.category === 'restart' || error.message === POLY_STOPPED) return POLY_STOPPED;
    if (error.category !== 'interrupted') return null;
    if (error.message === USER_STOPPED) return `You stopped after ${span(Date.parse(turn.end.at) - Date.parse(turn.at || turn.end.at))}`;
    return error.message || null;
  }
  // Continue / Resume action beneath a stopped, failed, or interrupted turn (usage-limit handoffs sit above the composer).
  // Turns interrupted when Poly quit do not auto-resume on launch; offer Resume (acting as Continue) here instead.
  function continueNode(turn) {
    const box = make('div', 'continue');
    const busy = composer.busy();
    const agent = composer.selection().agent;
    const cut = turn.end?.error?.category === 'restart';
    // Continuing on the same agent uses Poly's `continue` prompt, so hide it when disabled in Settings › Prompts while
    // keeping cross-agent Continue (which carries only the switch brief).
    const own = agent === turn.agent && poly.prompts?.enabled?.('continue') === false;
    const go = button('btn', '', () => composer.send({ continuing: true }));
    go.append(view.mark(agent), make('span', '', composer.pending() === 'continue' ? (cut ? 'Resuming…' : 'Continuing…') : `${cut ? 'Resume' : 'Continue'} with ${view.agentName(agent)}`));
    const choose = button(`btn continue-choose${own ? ' alone' : ''}`, '', () => composer.picker.openFor(choose, { title: 'Continue with…', onChoose: () => composer.send({ continuing: true }) }));
    if (own) choose.append(make('span', '', 'Continue with…'));
    choose.append(svg('chevron-down'));
    choose.title = 'Continue with…';
    choose.setAttribute('aria-label', 'Continue with…');
    go.disabled = busy;
    choose.disabled = busy;
    const split = make('span', 'split');
    split.append(...(own ? [choose] : [go, choose]));
    box.append(split);
    return box;
  }
  // Collect hook runs for a turn from its summary record and the runs kept as their own records (`src/turn.ts`); a Codex
  // run's id names its handler and, for a tool's hook, the call, so a Stop hook run twice keeps one id: count by record.
  function hookRuns(records) {
    const runs = [];
    const seen = new Set();
    for (const record of records) {
      if (record.hooks) for (const run of record.hooks) for (let n = 0; n < (run.count || 1); n++) runs.push(run);
      else if (!seen.has(record.id)) { seen.add(record.id); runs.push(record.hook); }
    }
    return runs;
  }
  // An agent's own sign-in (`AgentInfo.signIn`): its line shown as Settings' Set up… shows one, then run in a terminal
  // tab of the chat, on the chat's machine.
  async function signInTo(agent, way) {
    const line = make('pre', 'settings-command');
    line.append(make('code', '', way.command));
    const hint = make('p', 'setting-hint');
    if (way.then) hint.append('Runs in a terminal tab, where you type ', make('code', '', way.then), ` in ${view.agentName(agent)}.`);
    else hint.textContent = 'Runs in a terminal tab.';
    const ok = await shell.dialog({ title: way.label && way.label !== 'Sign in' ? way.label : `Sign in to ${view.agentName(agent)}`, submit: 'Run', className: 'settings-dialog',
      body: [line, hint] });
    if (ok) await poly.workbench.terminal({ command: way.command });
  }
  function drawTurn(turn, chat, live, isLast) {
    const running = live?.id === turn.id;
    const idle = chat?.status !== 'running';
    const failed = turn.end?.status === 'failed';
    const category = turn.end?.error?.category || null;
    const limit = category === 'limit';
    // Resume-failure callouts replacing raw CLI errors: `session-gone` (restarted in a fresh session), `session-archived`
    // (Codex archived thread with "Unarchive and resume"), and `session-busy` (writer conflict with Retry).
    const gone = category === 'session-gone';
    const archivedThread = failed && category === 'session-archived';
    const retryAt = !session && failed && !limit && !archivedThread && !gone && category !== 'session-busy' && isLast && idle ? turn.items.filter(item => item.type === 'message' && item.role === 'error').at(-1) || null : null;
    // A last turn refused for want of a sign-in (`diagnose`: `auth`) offers its agent's own sign-in (`AgentInfo.signIn`)
    // before Retry, where the agent names one on the chat's machine.
    const refused = !session && failed && isLast && idle && turn.end.error?.diagnosis === 'auth';
    // OpenCode's, Kilo's or Pi's key expired or refused: "Change key…" for the provider the turn ran on, opening Settings'
    // key window at it (`poly.settings.editKey`), never the agent's whole login.
    const keyed = refused && KEYED.has(turn.agent) ? poly.models?.provider?.(turn.agent, turn.model || turn.end?.effectiveModel || null, view.connection?.() || null) || null : null;
    const signIn = refused && !keyed ? view.agents?.().find(agent => agent.id === turn.agent)?.signIn || null : null;
    const signInActions = keyed?.id ? [{ label: 'Change key…', run: () => poly.settings.editKey(turn.agent, keyed.id, view.connection?.() || null).catch(view.fail) }]
      : signIn?.command ? [{ label: 'Sign in…', run: () => signInTo(turn.agent, signIn).catch(view.fail) }] : [];
    // Keep sub-agent rows updated in place as their task state changes after the parent turn finishes.
    const agentStates = turn.items.filter(item => item.type === 'step' && item.kind === 'agent').map(item => chat?.background?.find(task => task.id === item.id)?.state || '');
    // A Claude sub-agent this turn started in the background, still at work after the turn ended: its row stays in the
    // turn, as Claude Code's terminal keeps the backgrounded agent's line, till its end writes its step (`late`).
    const working = running ? [] : (chat?.background || []).filter(task => task.kind === 'agent' && task.turn === turn.id && !turn.items.some(item => item.type === 'step' && item.id === task.id))
      .map(task => ({ type: 'step', kind: 'agent', id: task.id, turn: turn.id, agent: task.agent, title: task.type || task.title, input: { type: task.type, task: task.task }, status: null }));
    const signature = running ? null : JSON.stringify([agentStates, working.map(step => `${step.id}:${chat.background.find(task => task.id === step.id)?.state}`), turn.cause, Boolean(chat?.archived), Boolean(opened.get(`fold:${turn.id}`)), turn.items.map(item => item.seq), turn.hooks?.map(item => item.seq), turn.generated?.map(item => item.seq), turn.end?.seq, turn.prompt?.seq, Boolean(turn.carried), Boolean(turn.under), turn.switched, turn.pinsSent || 0, turn.goneSent || 0, turn.switched ? providerWords(turn.agent, turn.ranOn) : null, turn.modelChanged, turn.patch?.undone, isLast, idle, signIn?.command || null, keyed?.id || null, Boolean(turn.lastList) && Boolean(chat?.plan?.length),
      isLast ? [composer.pending(), composer.busy(), composer.selection().agent, composer.selection().model, poly.prompts?.enabled?.('continue')] : null, composer.picker.names()]);
    const kept = blocks.get(turn.id);
    if (kept && signature && kept.signature === signature) return kept.node;
    const node = kept?.node || make('section', 'turn');
    node.dataset.turn = turn.id;
    node.classList.toggle('turn-live', running);
    // For legacy chats continued from another conversation as an explicit turn, display a compact prior-conversation tag
    // rather than raw path text or model metadata.
    if (turn.why === 'prior-conversation') {
      setChildren(node, [make('div', 'note', 'References prior conversation')]);
      blocks.set(turn.id, { node, signature, prompt: turn.prompt });
      return node;
    }
    const parts = [];
    let switchCache = turn.switched ? kept?.switchCache || null : null;
    if (turn.switched) {
      const model = turn.model || (running ? live?.model : turn.end?.effectiveModel) || null;
      const on = providerWords(turn.agent, turn.ranOn);
      const sKey = `${turn.agent}:${turn.switched}:${on}:${model || ''}:${turn.effort || ''}:${turn.cause || ''}:${turn.pinsSent || 0}:${composer.picker.names()}`;
      if (!switchCache || switchCache.key !== sKey) switchCache = { key: sKey, node: switchNode(turn, running ? live : null) };
      parts.push(switchCache.node);
    }
    let promptPin = turn.prompt ? kept?.promptPin || null : null;
    if (turn.prompt) {
      const msg = cached(turn.prompt, () => messageNode(turn.prompt));
      if (!promptPin || promptPin.firstChild !== msg) {
        promptPin ||= make('div', 'prompt-pin');
        setChildren(promptPin, [msg]);
      }
      parts.push(promptPin);
    }
    if (!turn.switched && turn.modelChanged) parts.push(make('div', 'note', `Model changed from ${composer.picker.modelName(turn.agent, turn.modelChanged.from)} to ${composer.picker.modelName(turn.agent, turn.modelChanged.to)}.`));
    const hooks = hookRuns(turn.hooks || []);
    for (const hook of hooks.filter(hook => refusal(hook) && hook.name && !turn.items.some(item => item.type === 'hook' && item.hook === hook))) parts.push(make('div', 'note note-error', `Hook blocked this message${turn.brief && turn.brief !== 'none' ? ', sent with the note of the earlier conversation' : ''}${hookSaid(hook) ? `: ${hookSaid(hook)}` : ''}`));
    // Codex native reviews (`review/start`) have no user prompt: open with a muted notice "Code review started: {hint}".
    if (turn.cause === 'review' && turn.review) {
      const hint = turn.review.type === 'baseBranch' ? `changes against '${turn.review.branch}'` : 'current changes';
      parts.push(make('div', 'note', `Code review started: ${hint}`));
    }
    // Background sub-agents' ends Claude Code took first in the turn, as a turn it started by itself for them does, lead
    // it, as its terminal shows them above Claude's answer ("Agent "…" finished · 15s"; `agentEnd`); later ones keep
    // their place among the turn's steps, out of its fold once it ended.
    const leadEnd = turn.items.findIndex(item => !(item.type === 'message' && item.agentEnd));
    const leading = turn.items.slice(0, leadEnd < 0 ? turn.items.length : leadEnd);
    for (const item of leading) parts.push(make('div', 'note', item.text || ''));
    // Suppress redundant agent heading on empty failed attempts replaced by API-key failover (keep it if the failed
    // attempt already produced work, omitting the heading on the continuation instead).
    let headCache = kept?.headCache || null;
    if (turn.agent && !turn.switched && !turn.under && (!turn.carried || shownWork(turn))) {
      const model = turn.model || (running ? live?.model : turn.end?.effectiveModel) || null;
      const hKey = `${turn.agent}:${model || ''}:${turn.effort || ''}:${composer.picker.names()}`;
      if (!headCache || headCache.key !== hKey) headCache = { key: hKey, node: headNode(turn, running ? live : null) };
      parts.push(headCache.node);
    }
    if (gone) {
      // A refused "/compact" is not gone on with: the next message is what begins the new session.
      const next = /^\/(?:compact|compress(?:-fast)?)(?:\s|$)/.test(turn.prompt?.text.trim()) ? 'the next message starts' : 'this turn went on in';
      const said = `${view.agentName(turn.agent)} could not resume its session, so ${next} a new session, given the conversation so far`;
      const note = make('div', 'note', turn.goneSent ? said : `${said}.`);
      if (turn.goneSent) note.append(make('span', 'switch-pins', ` · ${turn.goneSent} pinned sent`));
      parts.push(note);
    }
    // Codex writer conflict (`session-busy` category from engine): replace raw error + diagnostics with one callout
    // offering Retry and Fork chat.
    const conflict = failed && isLast && category === 'session-busy';
    // Codex's own `thread/unarchive` on the thread the chat keeps (the History route that archives and unarchives one),
    // then the same turn again on it.
    const unarchive = async () => {
      const session = chat?.agents?.[turn.agent]?.session;
      if (!session) { view.fail('This chat no longer names its Codex thread.'); return; }
      try { await poly.post('/api/history/archive', { agent: turn.agent, id: session, folder: view.folder(), archived: false }); }
      catch (error) { view.fail(error); return; }
      retry();
    };
    const fork = async () => {
      try { const made = await poly.post(view.chatPath(chat.id, 'fork-conflict'), {}); await poly.openChat(made.id); }
      catch (error) { view.fail(error); }
    };
    // The failure can be thousands of records after the request. Retry the original
    // operation, never infer Continue from the absence of a prompt on this page.
    const retry = async () => {
      let original = turn;
      let worked = turn.items.some(item => item.type === 'step' || (item.type === 'message' && item.role === 'assistant'));
      if (!turn.cause || (turn.cause === 'send' && !turn.prompt)) {
        try {
          const saved = await view.turnRecords(chat.id, turn.id, 'prompts');
          const now = view.chat();
          if (now?.id !== chat.id || now.last?.turn !== turn.id || now.status === 'running' || now.archived || composer.busy()) return;
          original = turnsOf(saved.rows, now).find(entry => entry.id === turn.id);
          worked ||= saved.worked;
        } catch (error) { view.fail(error); return; }
      }
      if (!original?.cause || (original.cause === 'send' && !original.prompt) || (original.cause === 'review' && !original.review)) {
        view.fail('The original request could not be read from this chat.');
        return;
      }
      if (original.cause === 'review') {
        return poly.post(view.chatPath(chat.id, 'review'), { target: original.review, delivery: 'inline' }).catch(error => view.fail(error));
      }
      if (original.prompt && original.cause !== 'continue') {
        return composer.send({
          text: original.prompt.text,
          images: original.prompt.images,
          imageNames: original.prompt.imageNames,
          ...(original.clearContext && !worked ? { plan: false, clearContext: true } : {}),
        });
      }
      return composer.send({ continuing: true });
    };
    // While paused on a failed setup script (`waitingFor`), attach Continue anyway and Edit environment to the final
    // error line and omit any running clock until the user chooses.
    const setupWait = running && openSummary()?.waitingFor === 'setup';
    // Attach "View diagnostics" to the last error line when a failed turn includes a diagnosis.
    const lastError = turn.items.filter(item => item.type === 'message' && item.role === 'error').at(-1) || null;
    const diagnosed = failed && turn.end.error?.diagnosis ? { key: `diagnostics:${turn.id}`, node: make('div'), turn, chat } : null;
    const actionAt = retryAt || (setupWait || diagnosed ? lastError : null);
    const actions = retryAt ? [...signInActions, { label: 'Retry', run: retry }] : setupWait ? setupActions(chat, lastError) : [];
    // Suppress duplicate raw CLI error lines when a callout or API-key failover divider (tooltip) already explains them.
    const callout = conflict || archivedThread || gone || Boolean(turn.carried);
    // A task list is shown once: over the box while it is live (`composer.js`, `createTaskList`: the running turn's, and
    // a stopped turn's while the chat keeps it), and in its turn's fold once it is not, a list the agent has finished
    // while its turn goes on among them (the chat keeps no list once every step is done, `log-derive.ts`). The list over
    // the box is tied to the turn that wrote it (`turnsOf`, `lastList`), never to whichever turn is running or last: a
    // stopped turn's list, the chat's own until a newer turn starts, is not drawn in its fold too once one has.
    const pinned = Boolean(turn.lastList) && Boolean(chat?.plan?.length);
    // A message sent while the reply on screen is still being written (`during`, `turnsOf`) follows its words (`liveTail`).
    const trailing = running && live.text ? turn.items.filter(item => item.type === 'message' && item.during === live.text.id) : [];
    // A sub-agent of this turn's that outlived it keeps its call's place, before the turn's last reply, at work
    // (`working`) and once its end is recorded after the turn's, as one that ended within its turn is drawn.
    const late = turn.end ? turn.items.filter(item => item.type === 'step' && item.kind === 'agent' && item.seq > turn.end.seq) : [];
    const rest = late.length ? turn.items.filter(item => !late.includes(item)) : turn.items;
    const reply = late.length || working.length ? rest.findLastIndex(item => item.type === 'message' && item.role === 'assistant') : -1;
    const shown = reply < 0 ? [...rest, ...late, ...working] : [...rest.slice(0, reply), ...late, ...working, ...rest.slice(reply)];
    const items = (callout ? shown.filter(item => item.role !== 'error') : shown).filter(item => !(pinned && item.type === 'step' && item.kind === 'plan') && !trailing.includes(item) && !leading.includes(item));
    const completed = turn.end?.status === 'completed';
    const stoppedWords = endWords(turn);
    // A turn consisting solely of a user `!` shell command (`message.shell`) ends with "Worked for" / "You stopped after"
    // and no Continue action since no agent ran.
    const shellOnly = turn.prompt?.shell === true && !running && !turn.items.some(item => (item.type === 'message' && item.role === 'assistant') || (item.type === 'step' && item.input?.user !== true));
    // Whether the fold's line says how the turn ended ("You stopped after"), so that it is not said again under it.
    let endSaid = false;
    if (turn.cause === 'import' || setupWait) {
      // An imported session's past, and a turn held at its setup, are drawn whole, as before.
      parts.push(...drawItems(items, running ? liveStepLines(live) : null, actionAt, actions, diagnosed));
      if (running) parts.push(...liveTail(live), ...drawItems(trailing, null, null, []));
    } else {
      // Single turn disclosure above the turn's work: shows the active phase/clock while running (open by default unless
      // collapsed by the user) and "Worked for {time}" / "You stopped after {time}" once ended (collapsed unless opened).
      // When expanded, all pre-reply items—steps, intermediate messages, mid-turn user prompts, sub-agents, plans, errors,
      // and live steps—render in strict chronological order inside the fold so replies after a mid-turn prompt stay below
      // it and scroll naturally. When collapsed, persistent items (`outside`) stay visible below the summary, followed by
      // streaming text (`liveTail`).
      const lines = running ? liveStepLines(live) : null;
      const last = items.at(-1);
      const reply = running
        ? (last?.type === 'message' && last.role === 'assistant' && !lines.length && !live.text ? last : null)
        : items.findLast(item => item.type === 'message' && item.role === 'assistant') || null;
      // Keep user `!` shell output and cross-chat `to` messages outside the step fold. While running, all agent actions
      // (steps, live steps, sub-agents, notices, non-fatal errors) stay inside the fold so collapsing hides new activity
      // cleanly, leaving only user steers, plans, and the latest streaming reply (`reply`, `liveTail`) outside; once ended,
      // sub-agents, errors, and reply-less notices remain visible outside the fold.
      // A hook that stopped a turn with no reply says why, in sight, as an error would (`hookLine`); hook lines, like
      // notices, don't count as the reply before a message.
      // A reply the person had before them when they sent a message into the turn (a note, a Steer, one from another
      // device) stays out of the fold too, in its place, as Claude Code's terminal shows it: that reply, the message, then
      // what came after. It is the agent's last item before the message, notices aside, being its words and not a step;
      // tool steps fold as ever, and a turn with no such message folds as before.
      const seen = new Set();
      let latest = null;
      for (const item of items) {
        if (item.type === 'message' && item.role === 'user') { if (latest?.type === 'message' && latest.role === 'assistant' && !latest.plan && !latest.to) seen.add(latest); }
        else if (!(item.type === 'message' && item.role === 'notice') && item.type !== 'hook') latest = item;
      }
      const outside = item => seen.has(item) || sentFiles(item) || (item.type === 'step' && (item.input?.user === true || (item.kind === 'agent' && !running))) || (item.agentEnd && !running)
        || (item.type === 'hook' && (ofMessage(item) || (!running && !reply && item.hook.status === 'stopped')))
        || (item.type === 'message' && (item.role === 'user' || (item.role === 'error' && !completed && !running) || Boolean(item.plan) || Boolean(item.to) || (!running && !reply && item.role === 'notice')));
      const at = reply ? items.indexOf(reply) : items.length;
      const before = items.filter((item, index) => outside(item) && index < at);
      const after = items.filter((item, index) => outside(item) && index > at);
      const folded = items.filter(item => item !== reply && !outside(item));
      const hasWorkAfterReply = Boolean(reply && items.slice(at + 1).some(item => !outside(item)));
      const foldEntry = foldFor(turn, running);
      const { fold, summary, body, words, chevron } = foldEntry;
      const metrics = completed && isLast ? metricsFor(turn.end.usage).map(text => make('p', 'turn-metrics', text)) : [];
      // A sub-agent at work is among `lines`, so a running fold that holds only it opens and shuts as any other does.
      const hasCollapsible = folded.length > 0 || metrics.length > 0 || Boolean(lines?.length);
      const inFold = fold.open && (running || hasCollapsible);
      foldEntry.rebuilds = running || before.length > 0 || hasWorkAfterReply;
      const shownReply = inFold && hasWorkAfterReply ? null : reply;
      const shownBefore = inFold ? [] : before;
      const shownAfter = inFold ? (hasWorkAfterReply ? [] : items.slice(at + 1)) : after;
      const inside = [...metrics, ...(inFold
        ? drawItems(hasWorkAfterReply ? items : items.slice(0, at), lines, actionAt, actions, diagnosed)
        : drawItems(folded, lines, null, []))];
      // Elapsed duration from turn start (falling back to prompt time if the turn record hasn't arrived); minimum 1s.
      const started = turn.at || turn.prompt?.at;
      const worked = started && turn.end ? `Worked for ${span(Math.max(1000, Date.parse(turn.end.at) - Date.parse(started)))}` : 'Worked';
      const userStopped = Boolean(stoppedWords) && turn.end?.error?.message === USER_STOPPED;
      endSaid = userStopped;
      const said = userStopped ? stoppedWords : worked;
      if (running) drawProgress();
      else if (words.textContent !== said) words.textContent = said;
      setChildren(summary, running ? [progressWords, progressTime, chevron] : [words, chevron]);
      setChildren(body, inside);
      // A line with nothing to fold (a turn just begun, or one whose reply is all it gave) does not open.
      fold.classList.toggle('empty', !hasCollapsible);
      if (running || inside.length || completed || userStopped) parts.push(fold);
      parts.push(...drawItems(shownBefore, null, actionAt, actions, diagnosed));
      if (shownReply) parts.push(cached(shownReply, () => messageNode(shownReply)));
      // Fork from here on every agent's finished reply (`dialogs.js` `forkChat`), as its right-click has it.
      const replyActions = !session && completed && shownReply && turn.agent ? parts.at(-1).querySelector(':scope > .message-actions') : null;
      if (replyActions && !replyActions.querySelector('.fork-btn')) {
        const fork = button('copy-btn fork-btn', '', () => import('./projects.js').then(m => m.forkChat(chat.id, { turn: turn.id })).catch(error => view.fail(error)));
        fork.append(svg('branch'));
        fork.title = 'Fork from here';
        fork.setAttribute('aria-label', 'Fork from here');
        replyActions.append(fork);
      }
      // Offer "Compare agents from here" beside Fork on completed non-archived main-chat replies, toggling `.hidden`
      // on cached message nodes if archive state changes: compare mode on in the box, from this reply.
      if (replyActions) {
        const canCompareFrom = !session && !chat?.archived && !shell.chatSummary(chat.id)?.sideParent;
        let compareBtn = replyActions.querySelector('.compare-from-btn');
        if (!compareBtn && canCompareFrom) {
          compareBtn = button('copy-btn compare-from-btn', '', () => compareFromReply(view, composer, chat.id, turn.id).catch(view.fail));
          compareBtn.append(svg('compare'));
          compareBtn.title = 'Compare agents from here';
          compareBtn.setAttribute('aria-label', 'Compare agents from here');
          replyActions.append(compareBtn);
        }
        if (compareBtn) compareBtn.hidden = !canCompareFrom;
      }
      parts.push(...drawItems(shownAfter, null, actionAt, actions, diagnosed));
      // The words being written, after all the turn has given, and what the person sent while they are (`trailing`).
      if (running) parts.push(...liveTail(live), ...drawItems(trailing, null, null, []));
      if (completed && turn.files.size) parts.push(filesNode(turn, isLast));
    }
    // Stop has not ended the turn `STUCK_MS` later: Force restart, as T3 Code offers Force stop to an agent "not responding to Stop".
    if (running && live.stopping?.stuck) {
      parts.push(noteNode({ role: 'error', text: `${view.agentName(live.agent)} isn't responding to Stop.` }, [
        { label: 'Force restart…', run: () => poly.commands.run('chat.restart-session', chat.id) }]));
    }
    if (!completed) {
      if (conflict) parts.push(noteNode({ role: 'error', text: turn.agent === 'codex' ? 'This conversation is open in another client (the Codex app, the Codex CLI or an editor), and Codex lets one write to it at a time. Quit that client, then send your message again.' : turn.end.error.message }, session ? [] : [...(idle && !limit ? [{ label: 'Retry', run: retry }] : []), ...(turn.agent === 'codex' ? [{ label: 'Fork chat', run: fork }] : [])]));
      else if (archivedThread) parts.push(noteNode({ role: 'error', text: 'This conversation is archived in Codex.' }, !session && isLast && idle ? [{ label: 'Unarchive and resume', run: unarchive }] : []));
      // A failure the agent reported no message for still shows its error, as one line (a session gone is said under the head).
      else if (failed && !turn.reported && !gone && !turn.carried) parts.push(noteNode({ role: 'error', text: turn.end.error.message }, !session && isLast && idle && !limit ? [...signInActions, { label: 'Retry', run: retry }] : [], diagnosed));
      // How it ended, unless its fold's line says it already ("You stopped after").
      if (stoppedWords && !endSaid) parts.push(make('div', 'note note-end', stoppedWords));
      // Pre-acceptance CLI refusals (`session-archived`, `session-busy`) show only their callout actions (Unarchive and
      // resume, or Retry/Fork) rather than Continue, which would fail against the same thread.
      if (!session && isLast && idle && turn.end && !limit && !archivedThread && !conflict && !shellOnly) parts.push(continueNode(turn));
    }
    if (turn.generated?.length) {
      // Render any images generated during this turn (`imagesNode`).
      // Drawn once while they stay the same, as `cached` keeps a message: a turn drawn again (each live update) keeps
      // the same elements, so no image is decoded, or on another machine read, again.
      const images = turn.generated.flatMap(record => record.images || []);
      if (images.length) {
        const key = images.join('\n');
        if (generatedBoxes.get(turn.id)?.key !== key) generatedBoxes.set(turn.id, { key, node: imagesNode({ images }, 'Generated image') });
        parts.push(generatedBoxes.get(turn.id).node);
      }
      // An image that could not be kept says so, in its place (the engine's record of it, `keepConversationImage`).
      for (const record of turn.generated) if (!record.images?.length && record.text) parts.push(noteNode({ role: 'error', text: record.text }));
    }
    setChildren(node, parts);
    if (!running && liveTailState && !liveTailState.node.isConnected) clearLiveTail();
    // Rewind targets a send or Continue by id. Its prompt and end need never share a page.
    const own = node.querySelector(':scope > .prompt-pin > .message > .message-actions');
    own?.querySelector('.rewind-btn')?.remove();
    if (!session && own && idle && !chat?.archived) {
      const id = turn.id;
      const offer = cause => {
        if (cause !== 'send' && cause !== 'continue') return;
        const back = button('copy-btn rewind-btn', '', () => rewinding().then(module => module.openRewind(view, back, id)).catch(view.fail));
        back.title = 'Rewind';
        back.setAttribute('aria-label', 'Rewind to before this message');
        back.append(svg('undo'));
        own.insertBefore(back, own.querySelector(':scope > .copy-btn'));
      };
      const cause = turn.cause || (chat.last?.turn === id && chat.last.cause);
      if (cause) offer(cause);
      else view.turnRecords(chat.id, id, 'prompts').then(({ rows }) => {
        if (view.chat()?.id === chat.id && blocks.get(id)?.signature === signature && node.contains(own) && !own.querySelector('.rewind-btn')) {
          offer(rows.find(row => row.type === 'turn')?.cause);
        }
      }).catch(view.fail);
    }
    // Show hook-runs icon in the prompt's actions (or reply's if prompt-less) for ended turns (`later.js`, `hookStats`).
    const row = node.querySelector(':scope > .prompt-pin > .message > .message-actions') || [...node.querySelectorAll(':scope > .message-reply > .message-actions')].at(-1);
    row?.querySelector('.hook-btn')?.remove();
    if (row && hooks.length && !running) {
      const stats = button('copy-btn hook-btn', '', () => later().then(module => module.hookStats(view, hooks)).catch(view.fail));
      stats.classList.toggle('warn', hooks.some(hook => /^(blocked|failed|error)$/.test(hook.status)));
      stats.title = 'Hook stats';
      stats.setAttribute('aria-label', 'Hook stats');
      stats.append(svg('list'));
      row.insertBefore(stats, row.querySelector(':scope > time')?.nextSibling || row.firstChild);
    }
    blocks.set(turn.id, { node, signature, prompt: turn.prompt, promptPin, headCache, switchCache });
    return node;
  }
  // ---- Pending messages not yet recorded in the log (shared by main and side chats) ----------------------------------
  // Render an in-flight user send immediately as "Sending…" with an inline Cancel button until acknowledged.
  function sendingNode(sending) {
    const node = messageNode({ id: 'sending', role: 'user', text: sending.text, at: null });
    if (sending.taken) return node;
    node.classList.add('sending');
    const actions = node.querySelector('.message-actions');
    // Disable Cancel while cancellation is in flight.
    const cancel = typeof sending.cancel === 'function' && !sending.cancelling ? button('link-btn sending-cancel', 'Cancel', () => sending.cancel()) : null;
    if (cancel) cancel.title = 'Cancel sending (Esc)';
    actions.replaceChildren(make('span', 'sending-label', sending.cancelling ? 'Cancelling…' : 'Sending…'), ...(cancel ? [cancel] : []));
    return node;
  }
  // Pending mid-turn message (`ChatSummary.queued`): renders muted under "Waiting" until taken. In Claude chats, hover
  // actions offer Take back (same as ↑ in the composer); in Claude and Codex chats (`sendsNow`), Send now (interrupting
  // the running step to process this message next). Details live in hover tooltips; Send now disables once clicked until the
  // message record arrives or the request declines.
  function waitingNode(item, takeBack, sendNow) {
    const node = messageNode({ id: item.id, role: 'user', text: item.text, steer: true, at: null });
    node.setAttribute('aria-label', 'Your message');
    node.querySelector('.message-label').textContent = 'Waiting';
    node.querySelector('.message-bubble')?.classList.add('muted');
    const tools = [];
    if (takeBack) {
      const back = button('icon-btn', '', () => takeBack());
      back.title = 'Take back ↑';
      back.setAttribute('aria-label', 'Take back');
      back.append(svg('undo'));
      tools.push(back);
    }
    if (sendNow) {
      const now = button('icon-btn waiting-send-now', '', () => {
        now.disabled = true;
        Promise.resolve(sendNow(item.id)).then(answer => { if (!answer?.outcome || answer.outcome === 'nothing_waiting') now.disabled = false; }, () => { now.disabled = false; });
      });
      now.title = 'Interrupt and send now';
      now.setAttribute('aria-label', 'Send now');
      now.append(svg('send'));
      tools.push(now);
    }
    node.querySelector('.message-actions').prepend(...tools);
    return node;
  }
  // Each waiting message's node is kept while its words, its Take back and its Send now stay the same, so that a turn's events, which
  // draw the conversation again many times a second, never take it from under the pointer.
  let waitingNodes = new Map();
  // What stands at a conversation's end, after its turns: the messages given to the running agent and not yet taken
  // (`queued`, the chat's summary's), in the order sent, each until its record is read (the engine writes it, with the
  // same id, when the agent takes it). `sending`, the box's send on its way (`sendingNode`): `listed`, the engine has it
  // among those; `settled`, taken and now drawn by that list or by its record, so that its box lets it go.
  function waitingAtEnd({ records, queued = [], sending = null, takeBack = null, sendNow = null }) {
    const written = new Set(records.filter(record => record.type === 'message').map(record => record.id));
    const waiting = (Array.isArray(queued) ? queued : []).filter(item => item?.id && !written.has(item.id));
    const kept = new Map();
    const out = [];
    for (const item of waiting) {
      const old = waitingNodes.get(item.id);
      const same = old && old.text === item.text && old.takesBack === Boolean(takeBack) && old.sendsNow === Boolean(sendNow);
      const node = same ? old.node : waitingNode(item, takeBack, sendNow);
      kept.set(item.id, { text: item.text, takesBack: Boolean(takeBack), sendsNow: Boolean(sendNow), node });
      out.push(node);
    }
    waitingNodes = kept;
    const listed = Boolean(sending) && waiting.some(item => (sending.id ? item.id === sending.id : item.text === sending.text));
    // A regular send returns a durable turn id. Its prompt may already precede the
    // tail on reopen. A steer has a separate id and remains pending until reconciled.
    const acknowledged = sending?.turn && !sending.id && records[0]?.seq > sending.after + 1;
    const settled = Boolean(sending?.taken) && (listed || acknowledged || records.some(record => record.type === 'message'
      && record.role === 'user' && (sending.id ? record.id === sending.id : sending.turn ? record.turn === sending.turn : record.seq > sending.after)));
    return { nodes: out, listed, settled };
  }
  return {
    turnsOf, drawTurn, failedTurn, noteNode, keyLine, handoffNode, messageNode, cached, drawProgress, tick, opened, folds, sendingNode, waitingAtEnd,
    // Detached Find probes use the same Markdown and labels, without retaining nodes in the
    // transcript caches, loading attachments, or fetching unabridged step outputs.
    findNode(item) {
      if (item.type === 'checkout') return handoffNode(item);
      if (item.type === 'answer') return answerNode(item);
      if (item.type === 'hook') return hookLine(item);
      if (item.type === 'step') {
        if (item.kind === 'agent') return null;
        if (item.kind === 'plan') return steps.tasksLine(item, opened);
        return steps.stepLine({ ...item, outputLength: undefined }, opened);
      }
      if (item.role === 'user' || item.role === 'assistant') return messageNode({ ...item, images: null });
      return item.to ? sentNode(item) : noteNode(item);
    },
    ticking: () => ticking, nodes: () => nodes, blocks: () => blocks,
    // Evict detached DOM caches for turns outside the active rendered window while preserving user toggle state (`opened`).
    prune(usedTurns, usedSeqs) {
      for (const id of blocks.keys()) if (!usedTurns.has(id)) blocks.delete(id);
      for (const id of generatedBoxes.keys()) if (!usedTurns.has(id)) generatedBoxes.delete(id);
      for (const key of folds.keys()) if (!usedTurns.has(key.slice(5))) folds.delete(key);
      for (const seq of nodes.keys()) if (!usedSeqs.has(seq)) nodes.delete(seq);
      for (const [key, box] of runBoxes) if (!box.isConnected) runBoxes.delete(key);
    },
    // Another chat on screen: what was drawn for the last one goes (`mount`'s `route`).
    // The images still coming for the chat left stop coming (`fetchImage`); the object addresses of its images not kept go
    // once its drawing has left the page (`sweep`).
    reset() { clearLiveTail(); nodes = new Map(); blocks = new Map(); generatedBoxes = new Map(); runBoxes = new Map(); liveLines = new Map(); waitingNodes = new Map(); folds.clear(); stopImages(poly.state.chatId); queueMicrotask(sweep); },
    // A tab that closes: its clock stops, its images stop coming, and the images it kept go, with their object addresses.
    dispose() { clearLiveTail(); clearTimeout(ticking); ticking = null; stopImages(); keptImages.clear(); for (const image of [...objectAddresses.keys()]) release(image); },
  };
}

// Scroll-position message rail at the conversation's left edge (shared by main chat and agent-session tabs).
// Each tick sits at its message's proportional scroll position, highlights the current message in view (last message at
// or above the upper third via `aria-current`), shows a rich preview card on hover (`railHover`), and jumps on click.
// Shown when a chat has ≥2 messages and overflows the viewport; unloaded earlier pages distribute proportionally at the
// top until fetched on demand via `reveal(id)`.
//
// Hover card: 320 px wide showing the plain-text prompt (2-line clamp), agent reply (3-line clamp), and up to two output
// files/images with icons plus "+N" for the rest (stripping Markdown syntax via `plainText` so outputs stay readable).
// Shared single popover opens after 150 ms on hover (immediately when moving across ticks or via keyboard `:focus-visible`),
// stays open while traversing the rail column between ticks, and closes 100 ms after leaving, on click/keypress, or on
// Esc (consuming Esc before the chat/editor handlers). Screen readers get the full summary on the tick's `aria-label`.
//
// `plainText` extracts readable single-line text from Markdown using the conversation lexer (first 1,500 chars), keeping
// code spans, link text, and image alt text while dropping formatting markers, cached per source string.
let plainLexer;
let plainDecoder;
const plainSeen = new Map();
const plainDecode = text => {
  plainDecoder ||= document.createElement('textarea');
  plainDecoder.innerHTML = String(text || '').replaceAll('<', '&lt;');
  return plainDecoder.value;
};
const PLAIN_BLOCKS = new Set(['paragraph', 'heading', 'blockquote', 'text']);
function plainWords(tokens, out) {
  for (const token of tokens || []) {
    if (['space', 'def', 'hr', 'br'].includes(token.type)) out.push(' ');
    // A code block's text is as written; every other token's is HTML-escaped by the lexer.
    else if (token.type === 'code') out.push(' ', token.text, ' ');
    else if (token.type === 'html') out.push(token.raw);
    else if (token.type === 'image') out.push(plainDecode(token.text));
    else if (token.type === 'list') for (const item of token.items) { out.push(' '); plainWords(item.tokens, out); }
    else if (token.type === 'table') for (const cells of [token.header, ...token.rows]) for (const cell of cells) { out.push(' '); plainWords(cell.tokens, out); }
    else if (token.tokens) {
      const block = PLAIN_BLOCKS.has(token.type);
      if (block) out.push(' ');
      plainWords(token.tokens, out);
      if (block) out.push(' ');
    } else out.push(plainDecode(token.text ?? token.raw));
  }
  return out;
}
// A rail row's message and reply as plain words, worked out once for each row read (with Marked): a rail put back draws
// the same rows again (`show`), whose words then cost nothing, where `plainSeen` holds too few for a chat of thousands.
const plainRows = new WeakMap();
function plainOfRow(row) {
  let plain = plainRows.get(row);
  if (!plain) {
    plain = { words: plainText(row.text), reply: plainText(row.reply) };
    if (globalThis.marked) plainRows.set(row, plain);
  }
  return plain;
}
function plainText(source) {
  const text = String(source || '').slice(0, 1500);
  if (!globalThis.marked) return text.replace(/\s+/g, ' ').trim();
  let words = plainSeen.get(text);
  if (words === undefined) {
    plainLexer ||= new globalThis.marked.Marked({ gfm: true, breaks: true, tokenizer: { del(from) { if (!from.startsWith('~~')) return undefined; return false; } } });
    try { words = plainWords(plainLexer.lexer(text), []).join(''); } catch { words = text; }
    // Markdown with no words (a rule, an empty fence) as written, so a message never reads as none.
    words = words.replace(/\s+/g, ' ').trim() || text.replace(/\s+/g, ' ').trim();
    if (plainSeen.size >= 2000) plainSeen.clear();
    plainSeen.set(text, words);
  }
  return words;
}
const railHover = { node: null, mark: null, by: '', opening: 0, closing: 0, closedAt: 0 };
// Each mark's own part: its message's id, its card's drawing, its rail, and the conversation's box it stays inside.
const railMarks = new WeakMap();
const railStop = key => { clearTimeout(railHover[key]); railHover[key] = 0; };
function railCardMark(mark) {
  if (railHover.mark !== mark) railHover.mark?.classList.remove('carded');
  railHover.mark = mark;
  mark?.classList.add('carded');
}
function railCardPlace() {
  const { node, mark } = railHover;
  const own = railMarks.get(mark);
  if (!own || !mark.isConnected) { railCardHide(); return; }
  const at = mark.getBoundingClientRect();
  // The conversation's box, the rail's own (its top is the pinned message's bar, over which the rail starts).
  const box = (own.scroller.parentElement || own.scroller).getBoundingClientRect();
  const left = at.right + 6;
  node.style.left = `${Math.round(left)}px`;
  node.style.maxWidth = `${Math.max(160, Math.floor(box.right - left - 8))}px`;
  const height = node.offsetHeight;
  const top = Math.max(box.top + 8, Math.min(box.bottom - height - 8, at.top + at.height / 2 - height / 2));
  node.style.top = `${Math.round(top)}px`;
}
function railCardShow(mark, by) {
  railStop('opening');
  railStop('closing');
  const own = railMarks.get(mark);
  if (!own || !mark.isConnected) return;
  if (!railHover.node?.isConnected) {
    railHover.node = make('div', 'rail-card');
    railHover.node.setAttribute('aria-hidden', 'true');
    railHover.node.hidden = true;
    document.body.append(railHover.node);
  }
  if (railHover.mark !== mark || railHover.node.hidden) own.fill(railHover.node);
  railCardMark(mark);
  railHover.by = by;
  railHover.node.hidden = false;
  railCardPlace();
}
function railCardHide() {
  railStop('opening');
  railStop('closing');
  if (railHover.node && !railHover.node.hidden) { railHover.node.hidden = true; railHover.closedAt = Date.now(); }
  railCardMark(null);
  railHover.by = '';
}
const railCardShown = () => Boolean(railHover.mark && railHover.node && !railHover.node.hidden);
function watchRailHover() {
  if (watchRailHover.done) return;
  watchRailHover.done = true;
  const markOf = target => { const mark = target?.closest?.('.message-rail-jump'); return mark && railMarks.has(mark) ? mark : null; };
  document.addEventListener('pointerover', event => {
    if (event.pointerType === 'touch') return;
    const mark = markOf(event.target);
    if (!mark) { railStop('opening'); return; }
    railStop('closing');
    if (mark === railHover.mark && railCardShown()) return;
    railStop('opening');
    if (railCardShown() || Date.now() - railHover.closedAt < 300) railCardShow(mark, 'pointer');
    else railHover.opening = setTimeout(() => railCardShow(mark, 'pointer'), 150);
  }, true);
  // Off the marks: along the rail's column the card stays; elsewhere it goes 100 ms later.
  document.addEventListener('pointermove', event => {
    if (event.pointerType === 'touch' || railHover.by !== 'pointer' || !railCardShown() || markOf(event.target)) return;
    const rail = railMarks.get(railHover.mark)?.rail.getBoundingClientRect();
    const along = rail && event.clientX >= rail.left && event.clientX <= rail.right + 6 && event.clientY >= rail.top - 8 && event.clientY <= rail.bottom + 8;
    if (along) railStop('closing');
    else if (!railHover.closing) railHover.closing = setTimeout(railCardHide, 100);
  }, { capture: true, passive: true });
  document.addEventListener('pointerout', event => { if (!event.relatedTarget && railHover.by !== 'focus') railCardHide(); }, true);
  document.addEventListener('focusin', event => { const mark = markOf(event.target); if (mark?.matches(':focus-visible')) railCardShow(mark, 'focus'); }, true);
  // Focus moving from mark to mark changes the card in place; leaving the marks, it goes.
  document.addEventListener('focusout', event => { if (railHover.by === 'focus' && event.target === railHover.mark && !markOf(event.relatedTarget)) railCardHide(); }, true);
  document.addEventListener('pointerdown', () => { if (railCardShown()) railCardHide(); }, true);
  document.addEventListener('keydown', event => {
    if (!railCardShown() || ['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(event.key) || (event.key === 'Tab' && railHover.by === 'focus')) return;
    if (event.key === 'Escape') event.preventDefault();
    railCardHide();
  }, true);
  window.addEventListener('blur', railCardHide);
}
export function createRail(view, { scroller, log, rows, reveal }) {
  const { make, button, svg } = view;
  const node = make('nav', 'message-rail');
  node.setAttribute('aria-label', 'Your messages');
  node.hidden = true;
  watchRailHover();
  // The card, where it is one of this rail's marks' (another chat on screen, the rail gone).
  const dropCard = () => { if (railMarks.get(railHover.mark)?.scroller === scroller) railCardHide(); };
  let items = [];
  let lastRows = [];
  let readId = 0;
  let traceMode = false;
  let causalFocus = null;
  let frame = 0;
  let disposed = false;
  let failed = false;
  // The rows of a rail put back (`show`), drawn once the frame that shows its chat is drawn (`place`).
  let waiting = null;
  // Before a chat's rows are read, the messages it is known to have, so that its text is laid out once; null while the
  // chat itself is read, the room then standing as it is.
  let expected = 0;
  const nodeOf = id => {
    if (traceMode) return scroller.querySelector(`[data-trace-msg="${CSS.escape(id)}"]`);
    const target = document.getElementById(`message-${id}`);
    if (!target) return null;
    return log.contains(target) ? target : log.querySelector(`#message-${CSS.escape(id)}`);
  };
  // Reserve 44 px inline padding (`rail-room`, keeping the column centered) so the rail never crowds conversation text;
  // automatically hide the rail on narrow panes (<640 px) so text keeps full width, restoring it when widened.
  const RAIL_ROOM = 44;
  const RAIL_PANE = 640;
  // The conversation's own place, the scroll area's parent (in the main chat, put there after the rail is made).
  const hostOf = () => scroller.parentElement;
  // Trace View's related turns: each tick in its role's colour (read, edited, quoted by a sent note, failed, retried), the
  // rest dimmed; a switch's own turn keeps its ordinary tick. Nothing related, nothing dimmed.
  const RAIL_ROLE = { both: 'write', note: 'match' };
  function applyRailCausal() {
    const active = Boolean(causalFocus && causalFocus.turns?.size);
    for (const item of items) {
      if (!active || item.turn === causalFocus.subject) { delete item.mark.dataset.causal; continue; }
      const role = causalFocus.turns.get(item.turn);
      item.mark.dataset.causal = role ? RAIL_ROLE[role] || role : 'dim';
    }
  }
  function place() {
    frame = 0;
    // A rail put back takes its room in the frame that shows its chat, so the text is laid out once, and is drawn after
    // that frame: working out and laying out thousands of marks does not hold the chat back.
    if (waiting && !disposed) {
      const rows = waiting;
      setTimeout(() => { if (waiting === rows && !disposed) draw(rows); });
    }
    if (disposed || failed || expected === null) return;
    const height = scroller.scrollHeight;
    const wanted = ((waiting ? waiting.filter(r => !r.turnOnly) : items).length || expected) >= 2 && scroller.clientHeight > 0 && (traceMode || height > scroller.clientHeight + 40) && document.documentElement.dataset.jumpRail !== 'off';
    const roomy = wanted && scroller.getBoundingClientRect().width >= RAIL_PANE;
    const host = hostOf();
    if (host && host.classList.contains('rail-room') !== roomy) host.classList.toggle('rail-room', roomy);
    const activeSurface = traceMode ? (scroller.querySelector('.trace-host') || log) : log;
    const room = activeSurface.getBoundingClientRect().left - scroller.getBoundingClientRect().left;
    const shows = roomy && (traceMode || room >= RAIL_ROOM);
    if (node.hidden === shows) node.hidden = !shows;
    const carded = railCardShown() && railMarks.get(railHover.mark)?.scroller === scroller;
    if (!shows) { if (carded) railCardHide(); return; }
    const top = scroller.getBoundingClientRect().top - scroller.scrollTop;
    const at = items.map(item => { const target = nodeOf(item.id); return target ? target.getBoundingClientRect().top - top : null; });
    // Unmounted leading and trailing turns take their proportional shares at the rail's top and bottom while mounted
    // turns map by real scroll position into the span between them.
    const firstDrawn = at.findIndex(y => y !== null);
    let lastDrawn = -1;
    for (let i = at.length - 1; i >= 0; i -= 1) if (at[i] !== null) { lastDrawn = i; break; }
    const startShare = firstDrawn < 0 ? 1 : firstDrawn / items.length;
    const endShare = lastDrawn < 0 ? 1 : (lastDrawn + 1) / items.length;
    const spanShare = Math.max(0, endShare - startShare);
    const fraction = (y, index) => (y === null ? (index + 0.5) / items.length : startShare + spanShare * (y / height));
    // The message being read: the last whose top is at or above the view's upper third (at the true end, its bottom:
    // nothing is left below to read), else the first in view.
    const hasTrailingUnmounted = lastDrawn >= 0 && lastDrawn < items.length - 1;
    const atEnd = !hasTrailingUnmounted && scroller.scrollTop + scroller.clientHeight >= height - 2;
    const reading = scroller.scrollTop + (atEnd ? scroller.clientHeight : scroller.clientHeight / 3);
    let current = -1;
    at.forEach((y, index) => { if (y !== null && y <= reading) current = index; });
    if (current < 0) current = firstDrawn;
    items.forEach((item, index) => {
      item.mark.style.top = `${(fraction(at[index], index) * 100).toFixed(3)}%`;
      if (index === current) item.mark.setAttribute('aria-current', 'true'); else item.mark.removeAttribute('aria-current');
    });
    if (carded) railCardPlace();
  }
  const schedule = () => { if (!frame && !disposed) frame = requestAnimationFrame(place); };
  scroller.addEventListener('scroll', schedule, { passive: true });
  const sizes = new ResizeObserver(schedule);
  sizes.observe(scroller);
  sizes.observe(log);
  // Settings › Appearance's "Show message rail" turned off or on (`theme.js`, the root's `data-jump-rail`): its room too.
  const setting = new MutationObserver(schedule);
  setting.observe(document.documentElement, { attributes: true, attributeFilter: ['data-jump-rail'] });
  // A mark's card (`railHover`): the message, the reply, then what its turn made: its images as one ("Image", "3 images")
  // and its files by name, each with its kind's mark, the first two in all, then "+N"; a file's name with its folder
  // where another shown has the same one.
  const cut = (words, most) => (words.length > most ? `${words.slice(0, most - 1)}…` : words);
  function cardOf(words, reply, files, images, row) {
    return box => {
      const text = make('p', 'rail-card-text');
      if (words) text.textContent = cut(words, 400);
      else { text.classList.add('rail-card-quiet'); text.append(svg('image'), make('span', '', 'Image message')); }
      const said = reply ? make('p', 'rail-card-reply', cut(reply, 400)) : null;
      const parts = [];
      const output = (glyph, name) => { const part = make('span', 'rail-card-output'); part.append(glyph, make('span', '', name)); parts.push(part); };
      if (images) output(svg('image'), images === 1 ? 'Image' : plural(images, 'image'));
      const shown = files.slice(0, 2 - parts.length);
      const names = shown.map(path => path.split('/').filter(Boolean).at(-1) || path);
      shown.forEach((path, index) => output(fileIcon(names[index]), names.filter(name => name === names[index]).length > 1 ? path.split('/').filter(Boolean).slice(-2).join('/') : names[index]));
      if (files.length > shown.length) parts.push(make('span', 'rail-card-more', `+${files.length - shown.length}`));
      const outputs = parts.length ? make('div', 'rail-card-outputs') : null;
      outputs?.append(...parts);
      let traceMeta = null;
      if (traceMode && row) {
        const tok = Number.isFinite(row.tokens) ? (row.tokens >= 1000 ? `${(row.tokens / 1000).toFixed(1)}k tok` : `${row.tokens} tok`) : '';
        const facts = [
          row.agent ? view.agentName(row.agent) : '',
          row.switched ? 'switched' : '',
          row.reasoningCount ? `${row.reasoningCount} ${row.reasoningCount === 1 ? 'thought' : 'thoughts'}` : '',
          row.failed ? 'failed' : '',
          row.retries ? `${row.retries} ${row.retries === 1 ? 'retry' : 'retries'}` : '',
          row.pinned ? 'pinned' : '',
          tok,
        ].filter(Boolean);
        if (facts.length) traceMeta = make('p', 'rail-card-trace', facts.join(' · '));
      }
      box.replaceChildren(...[text, said, outputs, traceMeta].filter(Boolean));
    };
  }
  // A label's parts as sentences: each ends with a full stop unless it ends with its own mark already.
  const sentence = words => (/[.!?…]$/.test(words) ? words : `${words.replace(/[,:;]+$/, '')}.`);
  // The rail drawn again (at each record while a turn runs): each message keeps its mark, so that only what changed is
  // written, a mark holding the keyboard's focus keeps it, and the card stays on its mark. A chat's messages keep their
  // order from one read to the next, so a kept mark is never moved; one whose message is gone (rewound) goes, and its
  // card and focus with it.
  function draw(list) {
    waiting = null;
    expected = 0;
    lastRows = Array.isArray(list) ? list : [];
    const was = railMarks.get(railHover.mark);
    const before = new Map(items.map(item => [item.id, item.mark]));
    // Trace View's rows for turns with no message of the person's (a usage-limit switch, a Continue) number its cards and
    // join its related turns; the rail marks messages only.
    items = lastRows.filter(row => !row.turnOnly).map((row, index) => {
      const { words, reply } = plainOfRow(row);
      // A file as the chat's folder sees it, once (a turn's steps may name one file both ways).
      const files = [...new Set((row.files || []).map(path => view.shortPath(path) || path))];
      const images = row.images?.length || 0;
      // For a screen reader, the card's words in sentences: the message, what the turn made, then its reply.
      const made = [files.length ? `${plural(files.length, 'file')} changed` : '', images ? `${plural(images, 'image')} generated` : ''].filter(Boolean).join(', ');
      const label = `Jump to message ${index + 1}: ${[words ? cut(words, 80) : 'Image message', made, reply ? `Reply: ${cut(reply, 80)}` : ''].filter(Boolean).map(sentence).join(' ')}`;
      // Smooth-scroll only when the target is within one viewport height (otherwise jump immediately; always immediate
      // under Reduce motion).
      const mark = before.get(row.message) || button('message-rail-jump', '', async () => {
        const target = await reveal(row.message, row.seq);
        if (!target) return;
        const far = Math.abs(target.getBoundingClientRect().top - scroller.getBoundingClientRect().top) > scroller.clientHeight;
        target.scrollIntoView({ block: 'start', behavior: far || document.documentElement.hasAttribute('data-reduce-motion') ? 'instant' : 'smooth' });
      });
      // Trace View's marks (its rows carry these only while it is on); none on the rail at rest.
      if (traceMode) {
        mark.dataset.turn = row.turn || '';
        if (row.failed) mark.dataset.failed = 'true'; else delete mark.dataset.failed;
        if (row.switched) mark.dataset.switched = 'true'; else delete mark.dataset.switched;
        if (row.pinned) mark.dataset.pinned = 'true'; else delete mark.dataset.pinned;
      } else for (const key of ['turn', 'failed', 'switched', 'pinned']) delete mark.dataset[key];
      if (mark.getAttribute('aria-label') !== label) mark.setAttribute('aria-label', label);
      const own = railMarks.get(mark);
      const traceSig = `${traceMode}:${row.agent || ''}:${Boolean(row.failed)}:${Boolean(row.switched)}:${Boolean(row.pinned)}:${row.reasoningCount || 0}:${row.retries || 0}:${row.tokens ?? ''}`;
      const same = Boolean(own) && own.words === words && own.reply === reply && own.images === images && own.traceSig === traceSig && own.files.length === files.length && own.files.every((file, at) => file === files[at]);
      if (!same) railMarks.set(mark, { id: row.message, scroller, rail: node, words, reply, files, images, traceSig, fill: cardOf(words, reply, files, images, row) });
      return { id: row.message, turn: row.turn, mark, changed: !same };
    });
    const kept = new Set(items.map(item => item.mark));
    for (const child of [...node.children]) if (!kept.has(child)) child.remove();
    items.forEach((item, index) => { if (node.children[index] !== item.mark) node.insertBefore(item.mark, node.children[index] || null); });
    applyRailCausal();
    // The card of a mark drawn again (a turn added a step) stays on its message, with what the turn has made by now.
    if (was?.scroller === scroller && railCardShown()) {
      const again = items.find(item => item.id === was.id);
      if (!again) railCardHide();
      else if (again.changed || again.mark !== railHover.mark) { railMarks.get(again.mark).fill(railHover.node); railCardMark(again.mark); }
    }
    schedule();
  }
  // The messages again (a turn added one, a page was read); where they cannot be read, a Retry in the rail's place. With
  // them Marked, for their words (`plainText`); where it cannot load, they are drawn as written.
  async function update() {
    const mine = ++readId;
    try {
      const [list] = await Promise.all([rows(), loadMarked().catch(() => null)]);
      if (disposed || mine !== readId) return;
      failed = false;
      draw(list);
    } catch (error) {
      if (disposed || mine !== readId) return;
      lastRows = [];
      dropCard();
      items = [];
      failed = true;
      const again = button('icon-btn', '', () => update().catch(view.fail));
      again.title = 'Retry messages';
      again.setAttribute('aria-label', again.title);
      again.append(svg('refresh'));
      node.replaceChildren(again);
      node.hidden = false;
      throw error;
    }
  }
  return {
    node,
    update,
    // Rows already read (the chat's when it was last on screen), any read under way given up: drawn after the frame that
    // shows the chat, whose rail's room they take in it (`place`, `waiting`).
    show(list) { readId += 1; failed = false; waiting = Array.isArray(list) ? list : []; schedule(); },
    rowsData: () => waiting || lastRows,
    setTraceMode(on) {
      const next = Boolean(on);
      if (traceMode === next) return;
      traceMode = next;
      node.classList.toggle('is-trace', traceMode);
      // Trace View's cards sit beside the hidden transcript in its column: the marks follow the column while it shows.
      const column = log.parentElement && log.parentElement !== scroller ? log.parentElement : null;
      if (column) { if (traceMode) sizes.observe(column); else sizes.unobserve(column); }
      if (lastRows.length) draw(lastRows);
      else schedule();
    },
    setCausal(focus) {
      causalFocus = focus || null;
      applyRailCausal();
    },
    // The marks put again where the conversation's drawing moved them.
    place: schedule,
    // No marks until the next `update` (another chat on screen, of `next` messages: `expected`).
    clear(next) { readId += 1; dropCard(); waiting = null; items = []; lastRows = []; causalFocus = null; failed = false; node.replaceChildren(); node.hidden = true; expected = next; schedule(); },
    dispose() { dropCard(); disposed = true; cancelAnimationFrame(frame); sizes.disconnect(); setting.disconnect(); scroller.removeEventListener('scroll', schedule); },
  };
}

export function mount(poly) {
  // Marked is asked for as the chat is made, not when its first reply is drawn: every chat needs it, and a chat drawn
  // before it comes waits for it (`render`).
  loadMarked().catch(() => {});
  // This chat's own places, in its own tab's body (`poly.column`): the middle's own chat's are `#conversation` and
  // `#composer`; a chat beside it has its own, with no id, since an id is one on a page (shell.js `makeChatTab`).
  const host = poly.column.querySelector(':scope > .conversation');
  const composerHost = poly.column.querySelector(':scope > .composer-place');
  const announcer = make('div', 'sr-only');
  // A `/goal edit` sent and waiting for Codex's words of its goal (`render`).
  let goalEdit = null;
  announcer.setAttribute('role', 'status');
  announcer.setAttribute('aria-live', 'polite');
  // The page's one set of glyphs and its one drawing of one (`poly.ui.icon`, core.js), for the chat's every file.
  const svg = poly.ui.icon;

  const view = {
    poly, make, button, svg, enc, span, setChildren, covered, nameIn,
    // Agents available for the active project's machine (`poly.agentsOf`), falling back to local agents when no project is open.
    agents: () => (poly.state.project ? poly.agentsOf(poly.state.project.id) || [] : poly.state.agents || []),
    // Remote machine owning the active project, or null for this Mac.
    connection: () => poly.state.project?.connection || null,
    // Active project's remote machine metadata when disconnected (name and status).
    away() {
      const id = view.connection();
      if (!id) return null;
      const status = (poly.state.connections || []).find(item => item.id === id) || null;
      return status?.state === 'connected' ? null : { id, name: status?.name || id, status };
    },
    // The chat on screen could not be read: the failure's words, until it is read (core's `openChat`), else null.
    failed: () => (poly.state.chatId && poly.state.failedChat === poly.state.chatId && !view.chat() ? poly.state.failedReason || null : null),
    // Render an agent's logo mark (`marks.js` `agentMark`) titled with its name.
    mark: id => agentMark(id, nameIn(view.agents(), id)),
    // Agent display names from the engine's list, with Claude and Codex available before it loads.
    agentName: id => nameIn(view.agents(), id),
    isAcp: id => view.agents().find(agent => agent.id === id)?.kind === 'acp',
    // Active chat, or null for an unsaved draft chat created on its first send.
    chat: () => (poly.state.chat && poly.state.chat.id === poly.state.chatId ? poly.state.chat : null),
    // The chat on screen is drawn from what the page kept of it and not read since (`core.js` `openChat`, `unconfirmed`):
    // its requests, offers and running turn are as it left the screen, perhaps answered, taken or ended elsewhere since.
    // What is asked of them goes once its read lands (`core.js` `heldForRead`), a typed message at once (`composer.js`).
    unconfirmed: () => Boolean(poly.state.chatId) && poly.state.unconfirmed === poly.state.chatId,
    // The chat whose cards stand under the conversation: an unconfirmed one's only while its live summary says one waits.
    asking(chat) {
      const id = chat && view.unconfirmed() ? shell.chatSummary(chat.id)?.waitingRequestId ?? null : undefined;
      return id === undefined || [...(chat.turn?.requests || []), ...(chat.pending || [])].some(request => request.id === id) ? chat : null;
    },
    chatPath: (id, action = '') => `/api/chats/${enc(id)}${action ? `/${action}` : ''}`,
    folder: () => view.chat()?.cwd || poly.state.project?.path || '',
    // File, Git, and `/api/open` operations target the chat's folder (or project folder before the chat is created).
    scope: () => (poly.state.chatId ? `chatId=${enc(poly.state.chatId)}` : `projectId=${enc(poly.state.project?.id || '')}`),
    announce: text => { announcer.textContent = ''; announcer.textContent = text; },
    fail: failIn(poly),
    copyButton: copyButtonOf(svg, text => view.announce(text)),
    // An agent's plan usage reading (`src/contract.ts`, `PlanUsage`; `used` is a percentage), on the active project's
    // machine unless another is named.
    usage: (agent, connection = view.connection()) => poly.state.usage?.[connection ? `${agent}@${connection}` : agent] || null,
    // Filter quota windows applicable to a specific model (model-specific limits apply only to that model).
    // Antigravity splits quota into Gemini vs Claude/GPT pools; its default model is Gemini when none is chosen.
    // None of the account's windows applies on a maker: Codex on a maker's model (`<model>@<provider id>`, read at the last
    // `@`), Claude Code set to a maker (`ChatState.claudeMaker`); that maker's own limit message says what it says.
    windowsFor(agent, model, connection = view.connection()) {
      if ((agent === 'codex' && String(model || '').lastIndexOf('@') > 0) || (agent === 'claude' && view.chat()?.claudeMaker)) return [];
      const name = String(model || (agent === 'antigravity' ? 'gemini' : '')).toLowerCase();
      return (view.usage(agent, connection)?.windows || []).filter(row => typeof row.used === 'number' && (!row.scope || (name && String(row.scope).toLowerCase().split(',').some(token => token && name.includes(token)))));
    },
    render: () => render({ full: true }),
    // Per-chat in-flight sending state (keyed by chatId or `new:<projectId>`) so sending in Chat A never bleeds
    // "Sending…" into Chat B or survives cancellation.
    sendingByChat: new Map(),
    sendingKey(chatId = poly.state.chatId, projectId = poly.state.project?.id) {
      return chatId || (projectId ? `new:${projectId}` : '');
    },
    sendingFor(key = view.sendingKey()) {
      return key ? view.sendingByChat.get(key) || null : null;
    },
    setSending(key, entry) {
      if (!key) return;
      if (entry) view.sendingByChat.set(key, entry);
      else view.sendingByChat.delete(key);
    },
    rekeySending(fromKey, toKey) {
      if (!fromKey || !toKey || fromKey === toKey || !view.sendingByChat.has(fromKey)) return;
      const entry = view.sendingByChat.get(fromKey);
      view.sendingByChat.delete(fromKey);
      view.sendingByChat.set(toKey, entry);
    },
    deleteSending(key, entry = null) {
      if (!key || !view.sendingByChat.has(key)) return;
      if (!entry || view.sendingByChat.get(key) === entry) view.sendingByChat.delete(key);
    },
  };
  Object.assign(view, createText(view));
  mounted = view;
  // Open chat's summary holding pending states (`waitingFor: 'setup'` and `queued`).
  const openSummary = () => (poly.state.chatId ? shell.chatSummary(poly.state.chatId) : null);
  const steps = createSteps(view);
  view.editDiff = steps.editDiff;
  view.stepView = steps.stepView;
  view.drawStepLine = steps.drawStepLine;

  // ---- The skeleton -----------------------------------------------------------------------------------------------------
  const scroller = make('div', 'chat-scroll');
  // Its place is the chat's to keep, by the message at its top or its end, across a move of its tab too (`tab-moved`,
  // below): the panes leave it alone (core.js `putScrollsBack`).
  scroller.dataset.keepsPlace = '';
  // Shown at the top of the view while an earlier page is read, over the text and taking no room (`chat.css`,
  // `.chat-loading-top`), as the side chat's is: in the column, it pushed the text in sight down as it came and pulled it
  // back up as the page landed, after the place had been put back with it there.
  const loadingTop = make('div', 'chat-loading-top');
  loadingTop.setAttribute('aria-hidden', 'true');
  loadingTop.append(make('div', 'chat-loading'));
  loadingTop.hidden = true;
  const column = make('div', 'chat-column');
  const log = make('div', 'chat-log');
  log.setAttribute('role', 'log');
  log.setAttribute('aria-label', 'Conversation messages');
  log.setAttribute('aria-live', 'off');
  // Theme-matched loading skeleton shown while an uncached chat with conversation history is being fetched so archive
  // swaps and slow-link switches never flash a bare blank viewport.
  const loadingShell = make('div', 'chat-skeleton');
  loadingShell.setAttribute('aria-hidden', 'true');
  loadingShell.hidden = true;
  for (const [bubbleClass, widths] of [['chat-skeleton-bubble', ['w-88', 'w-72', 'w-48']], ['chat-skeleton-bubble chat-skeleton-bubble-short', ['w-82', 'w-60']]]) {
    const turn = make('div', 'chat-skeleton-turn');
    const reply = make('div', 'chat-skeleton-reply');
    for (const width of widths) reply.append(make('div', `chat-skeleton-line ${width}`));
    turn.append(make('div', bubbleClass), reply);
    loadingShell.append(turn);
  }
  const tail = make('div', 'chat-tail');
  const empty = make('h2', 'chat-empty');
  // Empty chat heading ("What should we build in {project}?"), lazy-loading its project picker (`final-conversation/later.js`).
  const chooseProject = anchor => later().then(module => module.chooseProject(view, anchor)).catch(view.fail);
  view.chooseProject = chooseProject;
  const projectName = make('span', '');
  const projectChoice = button('chat-empty-project', '', () => chooseProject(projectChoice));
  projectChoice.title = 'Change the project for this chat';
  projectChoice.setAttribute('aria-haspopup', 'dialog');
  projectChoice.setAttribute('aria-expanded', 'false');
  projectChoice.append(projectName, svg('chevron-down'));
  empty.append('What should we build in ', projectChoice);
  // Expose this column's project picker button so the composer's ⌥⇧⌘O shortcut opens it.
  view.projectChoice = projectChoice;
  // While a turn runs, its next drawing would stop a smooth scroll where it is (holding the message at the top): the end is
  // then gone to and held by `toEnd`'s settle, as T3 Code's `scrollToEnd` settles on the measured end after its scroll.
  const toBottom = button('to-bottom', '', () => {
    if (hasLater() || fromEnd() > scroller.clientHeight * 2 || view.chat()?.status === 'running') toEnd();
    else { stopSettling(); stick.take(); scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' }); }
    composer.focus();
  });
  toBottom.append(svg('arrow-down'));
  toBottom.title = 'Scroll to bottom';
  toBottom.setAttribute('aria-label', 'Scroll to bottom');
  toBottom.hidden = true;
  // The pinned message lies over the top of the view and takes no room, as the loading mark above does: in a row of its
  // own over the area, it pushed the text down as it came and pulled it up as it went, twice in every turn scrolled past.
  const pinHolder = make('div', 'pin-holder');
  pinHolder.setAttribute('aria-hidden', 'true');
  const bar = make('div', 'pin-bar');
  const barColumn = make('div', 'pin-bar-column');
  const barBubble = make('div', 'message-bubble');
  const barText = make('div', 'pin-bar-text');
  barBubble.append(barText);
  barColumn.append(barBubble);
  bar.append(barColumn);
  pinHolder.append(bar);
  // Trace View's place beside the transcript, put in the column only once Trace View is first opened (`ensureTraceView`).
  const traceHost = make('div', 'trace-host');
  traceHost.hidden = true;
  column.append(log, loadingShell, tail);
  scroller.append(pinHolder, loadingTop, empty, column);
  view.log = log;
  view.searchRoot = () => (traceView?.isShown?.() ? traceHost : log);
  view.scroller = scroller;
  // Scroll newly arriving approval/question cards into view (`cards.js`) with minimal scrolling so they stay visible.
  view.reveal = node => {
    const frame = scroller.getBoundingClientRect();
    const box = node.getBoundingClientRect();
    const under = box.bottom + 24 - frame.bottom;
    if (under > 0) scroller.scrollTop += Math.min(under, Math.max(0, box.top - frame.top));
  };
  // Disconnected-machine / load-error placeholder shown in place of the conversation with Connect/Connections or Retry.
  const away = make('div', 'chat-away');
  const awayTitle = make('p', 'chat-away-title');
  const awayLine = make('p', 'chat-away-line');
  const awayActions = make('div', 'chat-away-actions');
  // Re-enable a connection turned Off in Settings before reconnecting; otherwise reconnect directly.
  const connectButton = button('btn btn-primary', 'Connect', () => {
    const off = view.away();
    if (!off) return;
    const asked = off.status?.on === false ? poly.post(`/api/connections/${enc(off.id)}/update`, { on: true }) : poly.post(`/api/connections/${enc(off.id)}/connect`, {});
    Promise.resolve(asked).catch(error => view.fail(error));
  });
  const connectionsButton = button('btn', 'Connections', () => { const off = view.away(); if (off) poly.settings.open('connections', off.id); });
  const retryButton = button('btn btn-primary', 'Retry', () => { if (poly.state.chatId) poly.openChat(poly.state.chatId, { reveal: false }); });
  awayActions.append(connectButton, connectionsButton, retryButton);
  away.append(awayTitle, awayLine, awayActions);
  away.hidden = true;

  const background = createBackground(view);
  view.background = background;
  const cards = createCards(view);
  const composer = createComposer(view);
  view.composer = composer;
  // Right-click in a turn. Words selected under the pointer, of one message or across several: Copy, a reply's Add to chat
  // and Ask in side chat, then Rewind to here and Fork from here (`backItems`). Else a message's own menu
  // (`messageItems`), or those two alone on the rest of its turn.
  log.addEventListener('contextmenu', event => {
    if (event.defaultPrevented) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target || target.closest('img, input, textarea')) return;
    const message = target.closest('.message-user, .message-reply');
    const back = backItems(event);
    const text = shell.rightClickSelection(event, log);
    const items = text.trim() ? [copySelection(text),
      ...(message?.classList.contains('message-reply') ? ['-', { label: 'Add to chat', run: () => composer.insert(text, true) },
        { label: 'Ask in side chat', run: () => side().then(module => module.askInSideConversation(view, text)).catch(view.fail) }] : []),
      ...(back.length ? ['-', ...back] : [])]
      : message ? messageItems(message, back) : back;
    if (!items.length) return;
    event.preventDefault();
    poly.ui.menu(event, items);
  });
  // Fork from here, on anything in a turn: at the message there (a reply with it, one's own before it), else at the turn's
  // end. Null outside a turn.
  function forkItem(target) {
    const chat = view.chat();
    const turn = target instanceof Element && log.contains(target) ? target.closest('section.turn')?.dataset.turn : null;
    if (!chat || !turn) return null;
    const id = target.closest('.message-user, .message-reply')?.id.replace(/^message-/, '');
    const at = id && (id.startsWith('continue-') || currentPage().records.some(item => item.type === 'message' && item.id === id)) ? { message: id } : { turn };
    if (at.turn && chat.turn?.id === turn) return { label: 'Fork from here', reason: 'Wait for this reply to finish' };
    return { label: 'Fork from here', run: () => import('./projects.js').then(module => module.forkChat(chat.id, at)).catch(view.fail) };
  }
  // Rewind to here, beside every Fork from here: on the message that began a turn, back to before it; on the rest of a
  // turn, to the turn's end, what was sent after it leaving. A chat goes back only to where a turn begins
  // (`checkpoints`), so a place partway through one (a note, what comes before a later message of the same turn, or an
  // import, one turn whole) says why it cannot, as does one where it cannot be done now.
  function rewindItem(target, at) {
    const chat = view.chat();
    const section = target instanceof Element && log.contains(target) ? target.closest('section.turn') : null;
    const turn = section?.dataset.turn;
    if (!chat || !turn || chat.archived) return null;
    const label = 'Rewind to here';
    const place = target.closest('.message-user, .message-reply, [data-seq]');
    const after = !place?.matches('.prompt-pin > .message-user');
    if (chat.status === 'running') return { label, reason: 'Wait for this reply to finish' };
    if (after && place && (place.matches('.message-user')
      || [...section.querySelectorAll('.message-user, .message-reply')].some(node => place.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING))) {
      return { label, reason: turn === chat.importedTurn ? 'Can’t go back into imported messages' : 'The agent was still working here' };
    }
    if (after && chat.last?.turn === turn) return { label, reason: 'Nothing comes after this' };
    return { label, run: () => rewinding().then(module => module.openRewind(view, at, turn, { after })).catch(view.fail) };
  }
  // Both, for a right-click (`event`): Rewind's own choices open where it was made.
  const backItems = event => [rewindItem(event.target, { x: event.clientX, y: event.clientY }), forkItem(event.target)].filter(Boolean);
  view.backItems = backItems;
  // A prompt: Copy message, Edit message (the last), Rewind to here, Fork from here, then Compare on this prompt (that
  // prompt in the box, compared from the reply before it). A reply: Copy message, Rewind to here, Fork from here, then
  // Compare from here. Rewind and Fork are on every message; the rest where its hover button is, and the Compare items
  // where a reply offers Compare (`compare-from-btn`).
  function messageItems(message, back) {
    const chat = view.chat();
    const section = message.closest('section.turn');
    const turn = section?.dataset.turn || null;
    const actions = message.querySelector(':scope > .message-actions');
    if (!chat || !turn || !actions) return back;
    const items = [];
    const copy = actions.querySelector(':scope > .copy-btn[aria-label="Copy message"]');
    if (copy) items.push({ label: 'Copy message', run: () => copy.click() });
    if (message.classList.contains('message-reply')) {
      items.push(...back);
      const compareFrom = actions.querySelector(':scope > .compare-from-btn:not([hidden])');
      if (compareFrom) items.push('-', { label: 'Compare from here', run: () => compareFrom.click() });
      return items;
    }
    if (editButton.parentNode === actions) items.push({ label: 'Edit message', run: () => composer.edit() });
    items.push(...back);
    const head = message.parentElement?.classList.contains('prompt-pin') && message.parentElement.parentElement === section;
    if (head && poly.state.project && !chat.archived && !shell.chatSummary(chat.id)?.sideParent) {
      items.push('-', { label: 'Compare on this prompt', run: () => compareOnPrompt(chat.id, turn, message.id.replace(/^message-/, '')).catch(view.fail) });
    }
    return items;
  }
  // "Compare on this prompt": the prompt's words and images in the box (as shown, as Copy message copies them), compare
  // mode on, from the reply before it (`composer.js` `compareOn`, `src/compare.ts` `before`).
  async function compareOnPrompt(chatId, turn, id) {
    const find = rows => rows.find(item => item.type === 'message' && item.id === id);
    const record = find(currentPage().records) || find((await view.turnRecords(chatId, turn, 'prompts')).rows);
    if (!record || view.chat()?.id !== chatId) return;
    await composer.compareOn({ start: { before: turn }, prompt: { text: record.from?.text ?? record.text ?? '', images: record.images, imageNames: record.imageNames } });
  }
  // Edit button moved onto the last editable user message's action row on each render (`composer.edit`).
  const editButton = button('icon-btn', '', () => composer.edit());
  let editTarget = null;
  function placeEdit(chat, records) {
    const turn = chat?.last?.cause === 'send' && chat.status !== 'running' && !chat.archived && !composer.busy() ? chat.last.turn : null;
    const candidate = turn && records.findLast(item => item.type === 'message' && item.turn === turn && item.role === 'user');
    let id = null;
    if (candidate && records.some(item => item.type === 'turn' && item.turn === turn)
        && records.some(item => item.type === 'turn-end' && item.turn === turn)) {
      id = editableMessage(records, chat)?.id;
    } else if (candidate) {
      // A long final turn may straddle the page. Locate its last user message before offering
      // Edit, including any later steers outside this page. Retain only the id.
      if (editTarget?.turn !== turn) {
        const target = { turn, id: null };
        editTarget = target;
        view.turnRecords(chat.id, turn, 'prompts').then(({ rows }) => {
          if (editTarget !== target || view.chat()?.last?.turn !== turn) return;
          target.id = editableMessage(rows, view.chat())?.id;
          placeEdit(view.chat(), currentPage().records);
        }, error => { if (editTarget === target) view.fail(error); });
      }
      id = editTarget.id;
    }
    const row = id && messageInLog(`message-${id}`)?.querySelector(':scope > .message-actions');
    if (!row) editButton.remove();
    else if (editButton.parentNode !== row) row.insertBefore(editButton, row.querySelector(':scope > .copy-btn'));
  }
  editButton.title = 'Edit message';
  editButton.setAttribute('aria-label', 'Edit message');
  editButton.append(svg('pencil'));
  const find = createFind(view);
  const brief = createBrief(view);
  view.brief = brief;
  // Notice bar shown under the header for archived chats with an Unarchive button.
  const archived = make('div', 'archived-chat');
  poly.ui.notice(archived, 'This chat is archived', { close: false, actions: [{ label: 'Unarchive and open', keep: true, run: async () => {
    const id = view.chat()?.id;
    if (!id) return;
    try { await poly.post(view.chatPath(id, 'update'), { archived: false }); await poly.openChat(id); }
    catch (error) { view.fail(error); }
  } }] });
  archived.hidden = true;
  // Message navigation rail (`createRail`) backed by the engine's `navigation` index, jumping the rendered window directly
  // to the target turn (loading earlier pages on demand when needed) without mounting all intermediate turns.
  const messageRail = createRail(view, {
    scroller, log,
    // With Trace View's per-turn facts only while it is on for the chat (`trace=1`); the rail's own read is as before.
    rows: () => poly.get(`${view.chatPath(view.chat().id, 'navigation')}?window=1${page.trace.isOn(view.chat().id) ? '&trace=1' : ''}`),
    reveal: async (id, seq) => {
      const chatId = view.chat()?.id;
      if (!chatId || poly.state.chatId !== chatId) return null;
      stick.letGo();
      if (traceView?.isShown()) {
        stopSettling();
        const existing = traceHost.querySelector(`[data-trace-msg="${CSS.escape(id)}"]`);
        if (existing) return existing;
        const entry = await revealAt(chatId, { id, seq });
        if (poly.state.chatId !== chatId || !entry || !traceView.isShown()) return null;
        traceView.ensureTurnVisible(entry.id);
        return traceCardInHost(entry.id);
      }
      const existing = log.querySelector(`#message-${CSS.escape(id)}`);
      if (existing) { stopSettling(); return existing; }
      stopSettling();
      await revealAt(chatId, { id, seq });
      const target = poly.state.chatId === chatId ? log.querySelector(`#message-${CSS.escape(id)}`) : null;
      if (target) stopSettling();
      return target;
    },
  });
  const rail = messageRail.node;
  let railKey = '';
  let railScan = { chatId: '', firstSeq: 0, len: 0, lastSeq: 0, lastUserSeq: 0, lastTurnEndSeq: 0, lastRewindSeq: 0 };
  // Re-fetch `/navigation` only when chat identity, turn lifecycle, user messages, or rewinds change — never on
  // intermediate streaming ticks, tool steps, or earlier-page scroll loads (`messageRail.place()` handles repositioning).
  function railStateKey(chat, records) {
    if (!chat) return '';
    const list = records || [];
    const firstSeqNow = list[0]?.seq || 0;
    const lastSeqNow = list.at(-1)?.seq || 0;
    if (railScan.chatId !== chat.id || railScan.firstSeq !== firstSeqNow || list.length < railScan.len
        || (railScan.len > 0 && list[railScan.len - 1]?.seq !== railScan.lastSeq)) {
      railScan = { chatId: chat.id, firstSeq: firstSeqNow, len: 0, lastSeq: 0, lastUserSeq: 0, lastTurnEndSeq: 0, lastRewindSeq: 0 };
    }
    for (let i = railScan.len; i < list.length; i += 1) {
      const record = list[i];
      if (record.type === 'message' && record.role === 'user') railScan.lastUserSeq = record.seq;
      else if (record.type === 'turn-end') railScan.lastTurnEndSeq = record.seq;
      else if (record.type === 'rewind' || record.type === 'rewind-undo') railScan.lastRewindSeq = record.seq;
    }
    railScan.len = list.length;
    railScan.lastSeq = lastSeqNow;
    // Trace View reads the rail with its facts, again as pins change; at rest the key is as before Trace View.
    const traced = page.trace.isOn(chat.id) ? `:trace:${(chat.briefPins || []).map(pin => pin.id).join(',')}` : '';
    return `${chat.id}:${chat.status || ''}:${chat.turn?.id || ''}:${railScan.lastUserSeq}:${railScan.lastTurnEndSeq}:${railScan.lastRewindSeq}:${chat.withdrawn?.length || 0}${traced}`;
  }
  // The rail's rows of each of the chats last shown, as they were when it left the screen, with the state they were read at
  // (`railStateKey`, `railDrawn`): a chat on screen again takes its rail's room in the frame that shows its messages (the
  // room narrows the column, so a rail come later moves the text) and draws its rows after it (`show`), and reads them
  // again only where they may have changed, as it would have had it stayed on screen.
  const railRows = new Map();
  let railDrawn = null;
  function updateRail() {
    const chat = view.chat();
    const key = railStateKey(chat, poly.state.records);
    if (railKey === key) { messageRail.place(); return; }
    const another = railKey.split(':')[0] !== (chat?.id || '');
    if (another) {
      if (railDrawn) {
        railRows.delete(railDrawn.id);
        railRows.set(railDrawn.id, { key: railDrawn.key, rows: messageRail.rowsData() });
        if (railRows.size > 12) railRows.delete(railRows.keys().next().value);
      }
      railDrawn = null;
      messageRail.clear(chat ? poly.state.records.filter(record => record.type === 'message' && record.role === 'user').length : poly.state.chatId ? null : 0);
    }
    railKey = key;
    if (!chat) return;
    const known = another ? railRows.get(chat.id) : null;
    if (known) {
      railRows.delete(chat.id);
      messageRail.show(known.rows);
      railDrawn = { id: chat.id, key: known.key };
      // Trace View was drawn just now without them: it is drawn again once this drawing is done.
      if (traceView?.isShown()) queueMicrotask(() => { if (railKey === key) render({ full: true }); });
      if (known.key === key) return;
    }
    const id = chat.id;
    messageRail.update().then(() => {
      if (railKey !== key) return;
      railDrawn = { id, key };
      if (traceView?.isShown()) render({ full: true });
    }, error => { if (railKey === key) { railDrawn = null; view.fail(error); } });
  }
  host.replaceChildren(find.bar, archived, scroller, away, rail, toBottom, announcer);

  // ---- Deterministic Causality Focus & Lazy-Loaded Trace View (`final-conversation/trace.js`) -----------------------
  let causalFocus = null;
  let traceModule = null;
  let traceView = null;
  let traceLoading = null;

  // Trace View's hover or lock on a file, error, retry, sub-agent or switch lights its turns on the cards and the rail.
  function setCausalFocus(focus) {
    causalFocus = focus || null;
    messageRail.setCausal(causalFocus);
    if (traceView?.isShown?.()) traceView.applyCausal(causalFocus);
  }

  async function ensureTraceView() {
    if (traceView) return traceView;
    if (!traceLoading) {
      traceLoading = (traceModule ||= import('./final-conversation/trace.js')).then(mod => {
        traceView = mod.createTraceView(view, {
          onClose: () => { if (poly.state.chatId) page.trace.set(poly.state.chatId, false); },
          onFocus: focus => setCausalFocus(focus),
          // Once rewind.js has loaded, only if the same chat is still in front and no longer running (Stop & Rewind waits
          // for the turn to stop, but the person may have moved on meanwhile).
          onOpenRewind: (anchor, turnId) => {
            const chatId = view.chat()?.id;
            return rewinding().then(m => {
              if (!chatId || poly.state.chatId !== chatId || view.chat()?.status === 'running') return;
              return m.openRewind(view, anchor, turnId);
            }).catch(view.fail);
          },
          onOpenBrief: turnId => brief?.showTurn(turnId),
          onRevealMessage: (seq, text) => { if (poly.state.chatId) revealMessage(poly.state.chatId, seq, text); },
          // A related turn's card, its page read first where it is not in the window (as the rail's `reveal` does).
          onRevealTurn: async turnId => {
            const chatId = view.chat()?.id;
            if (!chatId || poly.state.chatId !== chatId) return null;
            stick.letGo();
            stopSettling();
            const shown = traceCardInHost(turnId);
            if (shown) return shown;
            const row = messageRail.rowsData().find(item => item.turn === turnId);
            if (!row) return null;
            const entry = await revealAt(chatId, row.message && !row.turnOnly ? { id: row.message, seq: row.seq } : { seq: row.seq });
            if (poly.state.chatId !== chatId || !entry || !traceView?.isShown()) return null;
            traceView.ensureTurnVisible(entry.id);
            return traceCardInHost(turnId);
          },
          onCardsDrawn: () => find.refresh(),
          onPage: older => { stopSettling(); goingUp = older; return movePage(older); },
          hasEarlier: () => winStart > 0 || hasEarlierServer(),
          hasLater,
          // The chat's own menu items and words, for Trace View's right-click menu and pinned excerpts.
          menu: {
            selection: (event, node) => shell.rightClickSelection(event, node),
            copy: copySelection,
            addToChat: text => composer.insert(text, true),
            askInSide: text => side().then(module => module.askInSideConversation(view, text)).catch(view.fail),
            record: seq => currentPage().records.find(item => item.seq === seq),
          },
          rangeOf,
        });
        traceHost.replaceChildren(traceView.node);
        // Into the column only now: a chat never put in Trace View has no node of it.
        column.insertBefore(traceHost, tail);
        return traceView;
      }).catch(error => { traceLoading = null; traceModule = null; view.fail(error); return null; });
    }
    return traceLoading;
  }

  view.syncTraceMode = on => {
    stopSettling();
    if (!on) {
      if (causalFocus) setCausalFocus(null);
      render({ full: true });
      return;
    }
    ensureTraceView().then(tv => {
      if (tv && page.trace.isOn(poly.state.chatId)) render({ full: true });
    });
  };
  // Onboarding panel shown beneath a new chat's composer when no agent CLI is installed (`final-conversation/no-agent.js`),
  // lazy-loaded only when needed so users with installed agents pay zero startup cost.
  let noAgent = null;
  let noAgentLoad = null;
  const noAgentHere = () => !empty.hidden && Boolean(poly.state.project) && !poly.state.project.connection;
  const noneInstalled = () => (poly.state.agents || []).length > 0 && !(poly.state.agents || []).some(agent => agent.installed);
  const updateNoAgent = () => {
    if (noAgent) { noAgent.update(noAgentHere()); return; }
    if (noAgentLoad || !noAgentHere() || !noneInstalled()) return;
    noAgentLoad = import('./final-conversation/no-agent.js').then(({ createNoAgent }) => {
      noAgent = createNoAgent();
      composerHost.append(noAgent.node);
      noAgent.update(noAgentHere());
      composer.update();
    }).catch(error => { noAgentLoad = null; view.fail(error); });
  };
  view.noAgent = () => Boolean(noAgent?.shown());
  composerHost.replaceChildren(composer.node);
  // WebKit can drop on entry, before dragover. The transcript and message box share a single attachment hint.
  for (const area of [host, composerHost]) {
    for (const type of ['dragenter', 'dragover']) area.addEventListener(type, composer.dragOver);
    area.addEventListener('drop', event => composer.drop(event));
    area.addEventListener('dragleave', event => {
      if (!host.contains(event.relatedTarget) && !composerHost.contains(event.relatedTarget)) composer.dragEnd();
    });
  }

  // Shared turn renderer (`createTurns`) wired to this chat's composer, Brief, cards, and render callback.
  const turns = createTurns(view, { steps, composer, brief, cards, render: opts => render({ full: true, ...opts }), openSummary });
  const { opened, folds, turnsOf, drawTurn, failedTurn, noteNode, keyLine, handoffNode, cached, tick } = turns;
  document.addEventListener('visibilitychange', tick);

  // Inline notice after a rewind ("Rewound to before “{message}”") with a Redo action until another message is sent.
  let rewoundKept = null;
  function rewoundNode(rewound, records) {
    if (rewoundKept?.rewind === rewound.rewind) return rewoundKept.node;
    const message = records.findLast(record => record.type === 'message' && record.role === 'user' && record.turn === rewound.turn && !record.steer)
      || records.findLast(record => record.type === 'message' && record.role === 'user' && record.turn === rewound.turn);
    const what = rewound.code && rewound.conversation ? 'Code and conversation' : rewound.conversation ? 'Conversation' : 'Code';
    const first = String(message?.text || '').split('\n')[0].trim();
    const node = make('div', 'note rewound-note');
    const words = make('span', '', `${what} rewound to before ${first ? `“${first.length > 80 ? `${first.slice(0, 80)}…` : first}”` : 'a message'}`);
    const redo = button('link-btn', 'Redo', () => rewinding().then(module => module.undoRewind(view, rewound)).catch(view.fail));
    redo.title = 'Put back what the rewind changed';
    node.append(words, redo);
    rewoundKept = { rewind: rewound.rewind, node };
    return node;
  }
  // ---- Bounded live turn window & drawing state -----------------------------------------------------------------------
  // Mount at most `WINDOW_TURNS` entries at the tail during normal following (expanding in `WINDOW_CHUNK` steps up to
  // `WINDOW_MAX` while browsing older turns, trimming the far-offscreen end once content overflows cleanly) so long
  // 200+ turn chats stay bounded in DOM size and memory while preserving seamless scroll, rail jump, search, and copy.
  const WINDOW_TURNS = 30;
  const WINDOW_CHUNK = 20;
  const WINDOW_MAX = 60;
  let winStart = 0;
  let winEnd = 0;
  let winTotal = 0;
  let winAnchorKey = null;
  let winEntries = [];
  // As in Orca, the record page a reader is browsing is independent of the live tail. A route,
  // jump or return to live invalidates outstanding page reads. Only the current page owns its rows.
  let browsing = null;
  let drawn = null;
  let generation = 0;
  let reading = null;
  let failedBefore = null;
  let pausedFill = null;
  const livePage = () => ({ records: poly.state.records, more: poly.state.more });
  const currentPage = () => browsing || livePage();
  const tip = () => poly.state.records.at(-1)?.seq || 0;
  const hasNewer = () => Boolean(browsing && (browsing.records.at(-1)?.seq || 0) < tip());
  const hasEarlierServer = () => Boolean(view.chat() && currentPage().more);
  const pageOf = (id, query) => poly.get(`${view.chatPath(id)}?window=1&${query}`);
  // Read just the user messages or sent notes of a single turn. A remote engine predating
  // the selectors answers ordinary forward pages, so filter every response by turn and kind.
  view.turnRecords = async (chatId, turn, kind) => {
    const rows = [];
    let worked = false;
    let after = 0;
    for (;;) {
      const page = await pageOf(chatId, `${kind}=${enc(turn)}&after=${after}`);
      let ended = false;
      worked ||= Boolean(page.worked);
      for (const row of page.records) {
        if (row.turn !== turn) continue;
        if (row.type === 'step' || (row.type === 'message' && row.role === 'assistant')) worked = true;
        if (row.type === 'turn-end') ended = true;
        if (row.type === 'turn' || row.type === 'turn-end' || (kind === 'briefs' ? row.type === 'brief' : row.type === 'message' && row.role === 'user')) rows.push(row);
      }
      if (ended || !page.more) return { rows, worked };
      const next = page.records.at(-1)?.seq;
      if (!(next > after)) throw new Error('Could not read the complete turn.');
      after = next;
    }
  };
  function cancelPages() {
    generation += 1;
    reading = null;
    failedBefore = null;
    pausedFill = null;
    loadingTop.hidden = true;
  }
  const entryKey = entry => (entry.loose ? `loose:${entry.loose.seq}` : `turn:${entry.id}`);
  const entryHasSeq = (entry, seq) => (entry.loose
    ? entry.loose.seq === seq
    : entry.prompt?.seq === seq || entry.end?.seq === seq
      || entry.items.some(item => item.seq === seq)
      || Boolean(entry.generated?.some(item => item.seq === seq))
      || Boolean(entry.hooks?.some(item => item.seq === seq)));
  const entryHasMessageId = (entry, messageId) => (entry.loose
    ? entry.loose.id === messageId
    : entry.prompt?.id === messageId || entry.items.some(item => item.id === messageId));
  function collectEntrySeqs(entry, set) {
    if (entry.loose) { if (entry.loose.seq) set.add(entry.loose.seq); return; }
    if (entry.prompt?.seq) set.add(entry.prompt.seq);
    for (const item of entry.items) if (item.seq) set.add(item.seq);
    if (entry.generated) for (const item of entry.generated) if (item.seq) set.add(item.seq);
    if (entry.hooks) for (const item of entry.hooks) if (item.seq) set.add(item.seq);
    if (entry.end?.seq) set.add(entry.end.seq);
  }
  const hasLater = () => winEnd < winTotal || hasNewer();
  function entriesOf(records, live = null) {
    const list = turnsOf(records);
    if (live && !list.some(entry => entry.id === live.id)) {
      list.push({ id: live.id, agent: live.agent, model: null, effort: null, cause: null, at: live.startedAt, prompt: null, items: [], end: null, reported: false, files: new Map(), switched: null });
    }
    return list;
  }
  function snapWindowToTail(total = winTotal) {
    winEnd = total;
    winStart = Math.max(0, total - WINDOW_TURNS);
  }
  function focusWindowAt(index, total) {
    const half = Math.floor(WINDOW_TURNS / 2);
    let start = Math.max(0, index - half);
    const end = Math.min(total, start + WINDOW_TURNS);
    start = Math.max(0, end - WINDOW_TURNS);
    winStart = start;
    winEnd = end;
  }
  function reconcileWindow(entries, { nearEnd, sent, preserveWindow }) {
    const total = entries.length;
    const firstKey = total ? entryKey(entries[0]) : null;
    if (!total) {
      winStart = 0; winEnd = 0; winAnchorKey = null;
    } else if (preserveWindow) {
      winAnchorKey = firstKey;
    } else if (winAnchorKey === null || sent) {
      snapWindowToTail(total);
      winAnchorKey = firstKey;
    } else if (firstKey !== winAnchorKey || (nearEnd && winEnd >= winTotal && total > winTotal)) {
      snapWindowToTail(total);
      winAnchorKey = firstKey;
    } else if (winEnd >= winTotal) {
      winEnd = Math.min(total, winStart + WINDOW_MAX);
      if (winStart >= winEnd) snapWindowToTail(total);
    }
    winEnd = Math.max(0, Math.min(winEnd, total));
    winStart = Math.max(0, Math.min(winStart, winEnd));
    winTotal = total;
    winEntries = entries;
  }
  // ---- Drawing, and where the reader is ------------------------------------------------------------------------------
  const fromEnd = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
  let settling = null;
  // Made before the scroll handler below, so its every scroll is read first.
  const stick = stickToEnd(scroller, () => poly.isFocused?.() !== false, () => Boolean(settling?.hold));
  // Whether the reader is following the bottom: no upward navigation and within the 110 px end band.
  const atEnd = (gap = fromEnd()) => !stick.released() && !hasLater() && gap < 110;
  const selectionHeld = () => Boolean(traceView?.isShown?.() && traceView.hasSelectionBar?.());
  // The scroll area's height and width the place was last set for, by `render` or by the observer of its size.
  let placedFor = 0;
  let placedWidth = 0;
  // The reader's place read at the last scroll and not yet kept, and its timer (`keepPlace`).
  let left = null;
  let saving = null;
  // Going to the end, and putting a chat back where it was left, are one settle, T3 Code's (`useTimelinePositionRestore.ts`,
  // `settleListScroll`): scroll to the target, then correct against the page every frame, as what is drawn after it (a
  // diagram, maths) moves the target, until the view holds it for two frames, at most 60. The person's own navigation
  // (a wheel, a touch, a press, a scroll key: `timelineViewport.ts`, `subscribe`) cancels it where it is. A settle that
  // puts a chat back holds its own scrolls from being kept as the place (`holdProgrammaticScroll`).
  // Whether the last scroll moved the reader up, away from the end (a wheel, a key, a rail jump's smooth scroll), and not
  // the browser putting a reader back at a nearer end. Declared here so programmatic scroll restores can sync `lastTop`.
  let lastTop = 0;
  let goingUp = false;
  // Scoped message lookup so forked Compare panes sharing identical `message-<uuid>` DOM ids always target this log.
  const messageInLog = domId => anchorInLog(log, domId);
  const traceCardInHost = turnId => (turnId ? traceHost.querySelector(`.trace-card[data-turn="${CSS.escape(turnId)}"]`) : null);
  const anchorTarget = ({ id, seq, node }) => {
    if (!traceView?.isShown()) return messageInLog(id);
    if (node?.isConnected && traceHost.contains(node)) return node;
    const at = seq || node?.dataset.seq || (id?.startsWith('record:') ? id.slice(7) : null);
    return at ? traceHost.querySelector(`[data-seq="${CSS.escape(String(at))}"]`)
      : id ? traceHost.querySelector(`[data-trace-msg="${CSS.escape(id.replace(/^message-/, ''))}"]`) : null;
  };
  const endOffset = () => scroller.scrollHeight - scroller.clientHeight;
  const settler = createScrollSettler(scroller, {
    // Each move of its own is the reader's place as it is made (`notePlace`), as a scroll of the person's is: the scroll
    // event comes only at the browser's next drawing, and a chat left before it (a send, then another chat at once) kept
    // the place it had before the move (WebKit drew nothing in the 29 ms between a send's move to the end and the switch).
    onScroll: top => { lastTop = top; notePlace(); sight.read(); },
    onEnd: () => { sight.read(); readEarlierAtTop(); },
    onState: run => { settling = run; },
  });
  const settle = (target, hold = false) => settler.settle(target, hold);
  const stopSettling = () => settler.cancel();
  // Active at a settled width; disabled during width rewraps/settles so closing a side-chat split never yanks upward,
  // while still compensating late-loading images or diagrams above the viewport when sitting at the bottom.
  const sight = holdSight(scroller, column, () => { lastTop = scroller.scrollTop; }, () => !restoreFor && !settling && scroller.clientWidth === placedWidth);
  // Another part of the page moving the view (find's jump to a match) is the person's navigation, as T3's `navigate`.
  view.navigate = () => { stopSettling(); stick.letGo(); };
  function toEnd() {
    stopSettling();
    cancelPages();
    stick.take();
    goingUp = false;
    toBottom.hidden = true;
    if (browsing || hasLater()) {
      // A deliberate return to live must not pin the previous page as a rolled-off tail.
      drawn = null;
      browsing = null;
      winAnchorKey = null;
      render({ full: true });
    }
    settle(endOffset);
  }
  bindScrollNav(scroller, stopSettling, {
    keyTarget: document,
    onWheel: (event, nav) => {
      nav();
      // A collapsed turn or a page containing only bookkeeping can be shorter than the viewport.
      // A wheel at that edge must still make progress even when the browser fires no scroll event.
      if (event.deltaY < 0 && scroller.scrollTop <= 1) { goingUp = true; loadEarlier(); }
      if (event.deltaY > 0 && fromEnd() <= 1) { goingUp = false; loadLater(); }
    },
    onKey: (event, nav) => { if (scroller.contains(event.target) || event.target === document.body) nav(); },
  });
  // Restore scroll position on open (or open at the latest message for new / end-positioned chats), anchored by top
  // visible message id, pixel offset, and wrapped text line (`placeIn`) so resizes and incoming text stay stable.
  // Loads earlier pages automatically if the saved message lies above the currently loaded page.
  function placeNow() {
    const held = atEnd() ? null : anchor();
    return held ? { ...placeIn(held.node, scroller.getBoundingClientRect().top), id: held.id, seq: Number(held.node.dataset.seq) || undefined } : 'end';
  }
  async function placeAsLeft(chatId) {
    const saved = poly.store.get(`scroll:${chatId}`, null);
    const id = typeof saved?.id === 'string' ? saved.id : null;
    const target = () => anchorTarget({ id, seq: saved?.seq });
    if (!id) {
      if (hasLater()) { toEnd(); return; }
    } else if (!target()) {
      const loading = settle(null, true);
      const found = await revealAt(chatId, { id: id.startsWith('record:') ? null : id.replace(/^message-/, ''), seq: saved.seq }, () => loading.cancelled);
      if (loading.cancelled || shownChat !== chatId) return;
      if (found && traceView?.isShown()) traceView.ensureSeqVisible(saved.seq, found.id);
      if (!found && hasLater()) { toEnd(); return; }
    }
    // The message is found again at each frame, as T3 finds its row: a redraw can replace its node. Its text at the top is
    // put where it was, as the text wraps now (`placeTop`).
    const at = node => (node ? anchorScrollOffset(scroller, node, saved) : undefined);
    // The end is held by following new text (`follow`), which puts a long reply's first line at the stop line.
    const held = Boolean(target());
    if (held) stick.leave(); else stick.take();
    settle(held ? () => at(target()) : endOffset, true);
  }
  // Fill the pinned message even while it is not shown. One another chat sent shows its sender and its words, as the
  // message itself is drawn (`messageNode`: "From <chat> (<agent>)"), never its record's header for the agent.
  let barFrom = null;
  function barFor(section) {
    const prompt = (section && turns.blocks().get(section.dataset.turn)?.prompt) || null;
    const text = (prompt?.from ? prompt.from.text : prompt?.text) || '';
    const from = prompt?.from && text ? `From ${prompt.from.name}` : '';
    if (barText.textContent !== text) barText.textContent = text;
    if (from && !barFrom) { barFrom = make('div', 'pin-bar-from'); barText.parentElement.before(barFrom); }
    if (barFrom) { if (barFrom.textContent !== from) barFrom.textContent = from; barFrom.hidden = !from; }
    return Boolean(text);
  }
  // The latest turn's reply: the one being written, or the one the turn ended with.
  function latestReply() {
    if (traceView?.isShown?.()) return null;
    const turn = [...log.children].findLast(node => node.classList.contains('turn'));
    return (turn && [...turn.children].findLast(node => node.classList.contains('message-reply'))) || null;
  }
  // Stop line for long replies: the foot of the pinned message, which shows there for the reply's turn, else the view's top.
  function startOf(reply) {
    const first = reply.querySelector('.message-text > *') || reply;
    // Under its turn's line while the turn runs, which stands over the top of the scroll area then (`chat.css`, `.turn-live`).
    const line = reply.parentElement?.classList.contains('turn-live') ? reply.parentElement.querySelector(':scope > .turn-fold > summary') : null;
    const pinned = barFor(reply.closest('.turn')) ? bar.offsetHeight : 0;
    return scroller.scrollTop + first.getBoundingClientRect().top - scroller.getBoundingClientRect().top - (line?.offsetHeight ?? 0) - pinned;
  }
  // Follow incoming text while following the end: scroll to bottom, or stop at the first line of a reply taller
  // than the viewport unless the reader has already scrolled past its stop line.
  function follow(past) {
    const reply = latestReply();
    const end = scroller.scrollHeight - scroller.clientHeight;
    const stop = reply && reply.id !== past ? Math.min(end, startOf(reply)) : end;
    scroller.scrollTop = stop;
    if (stop < end - 1) stick.leave();
  }
  // The latest reply's id where the reader is already past its stop line, else null; read before anything moves.
  function passed() {
    const reply = latestReply();
    return reply && startOf(reply) < scroller.scrollTop - 1 ? reply.id : null;
  }
  const anchor = () => {
    if (!traceView?.isShown()) return transcriptAnchor(log, scroller);
    const frame = scroller.getBoundingClientRect().top;
    const top = traceHost.querySelector('.trace-bar')?.getBoundingClientRect().bottom ?? frame;
    const sel = traceView.selectionAnchor?.();
    if (sel && sel.isConnected) {
      const box = sel.getBoundingClientRect();
      if (box.height && box.bottom > top) return { id: sel.dataset.seq ? `record:${sel.dataset.seq}` : null, offset: box.top - frame, node: sel };
    }
    for (const node of traceHost.querySelectorAll('[data-seq]')) {
      const box = node.getBoundingClientRect();
      if (box.height && box.bottom > top) return { id: `record:${node.dataset.seq}`, offset: box.top - frame, node };
    }
    return null;
  };
  // After a drawing: the message that was at the top of the view, back where it stood. Whether it is still there.
  function stay(held) {
    const kept = held && anchorTarget(held);
    const by = kept ? kept.getBoundingClientRect().top - scroller.getBoundingClientRect().top - held.offset : 0;
    scrollOn(scroller, by);
    lastTop = scroller.scrollTop;
    return Boolean(kept);
  }
  // Pin the active turn's prompt once its bubble has scrolled up to where the pinned copy of it stands, while >60 px of the
  // turn remains visible. A running turn's line, stuck at the view's top, then stands under it.
  let pinFrame = 0;
  function pin() {
    pinFrame = 0;
    if (traceView?.isShown?.()) { bar.classList.remove('shown'); return; }
    const top = scroller.getBoundingClientRect().top;
    let section = null;
    for (const node of log.children) {
      const box = node.getBoundingClientRect();
      if (box.top < top && box.bottom > top + 60) { section = node.classList.contains('turn') ? node : null; break; }
      if (box.top >= top) break;
    }
    const bubble = barFor(section) ? section.querySelector(':scope > .prompt-pin .message-bubble') : null;
    const shown = Boolean(bubble) && bubble.getBoundingClientRect().bottom <= barBubble.getBoundingClientRect().bottom;
    bar.classList.toggle('shown', shown);
    const line = section?.classList.contains('turn-live') ? section.querySelector(':scope > .turn-fold > summary') : null;
    if (line) line.style.top = shown ? `${bar.offsetHeight - 16}px` : '';
  }
  let shownChat = null;
  let restoreFor = null;
  // Marked on its way for a chat being put back (`render`), or failed to come (its replies are then drawn as written).
  let markedWait = null;
  let markedOut = false;
  let firstSeq = null;
  let wasRunning = false;
  let sentWith = null;
  let renderStale = false;
  let cachedRecLen = 0;
  let cachedLastSeq = 0;
  let lastLiveTurnId = null;
  let lastTailSig = '';
  // Fold newly appended records belonging solely to the active turn into `liveEntry` for the incremental streaming path.
  function foldLiveRecords(turn, list) {
    for (const record of list) {
      if (record.type === 'message') {
        if (record.generated) { (turn.generated ||= []).push(record); continue; }
        if (record.hook || record.hooks) { (turn.hooks ||= []).push(record); if (hookShown(record, turn)) turn.items.push(hookItem(record)); continue; }
        turn.items.push(record);
        if (record.role === 'error') turn.reported = true;
      } else if (record.type === 'step') {
        if (record.status === 'ok') for (const file of record.files || []) turn.files.set(file.to || file.path, file);
        if (!(record.sub && record.kind !== 'agent')) turn.items.push(record);
      } else if (record.type === 'answer') {
        turn.items.push(record);
      }
    }
    placeDuring(turn);
  }
  function tailSignature(chat, own, currentSending) {
    const q = own?.queued;
    const qKey = Array.isArray(q) && q.length ? q.map(item => `${item.id}:${item.text}`).join('|') : '';
    const sKey = currentSending ? `${currentSending.text}:${currentSending.taken}:${currentSending.cancelling}` : '';
    // In Trace View a pin's change redraws its cards; at rest the signature is as before Trace View.
    const traced = chat && page.trace.isOn(chat.id) ? `:trace:${(chat.briefPins || []).map(pin => pin.id).join(',')}` : '';
    return `${Boolean(chat?.archived)}:${Boolean(chat?.rewound)}:${chat?.plan?.length || 0}:${own?.waitingFor || ''}:${qKey}:${sKey}:${composer.pending() || ''}${traced}`;
  }
  function render(opts = null) {
    const full = Boolean(opts?.full);
    const keepAnchor = Boolean(opts?.keepAnchor);
    const preserveWindow = Boolean(opts?.preserveWindow);
    // While this chat's tab is hidden behind another tab or a maximized pane, skip expensive conversation DOM/Markdown
    // redraws (`renderStale`) and catch up immediately when shown, while keeping companion state (`composer` indicators
    // read by the status bar, `background` sub-agent/command tabs, and right-panel `brief`) live.
    if (!poly.tabs.isShown('chat')) {
      renderStale = true;
      const chat = view.chat();
      const live = chat?.status === 'running' ? chat.turn : null;
      composer.update();
      background.update();
      brief.update();
      if (wasRunning && !live && chat && !opts?.kept) {
        view.announce(chat.last?.status === 'completed' ? `${view.agentName(chat.last.agent)} finished its response.` : 'The turn stopped. You can continue this chat.');
      }
      wasRunning = Boolean(live);
      return;
    }
    // A chat put back where it was left is placed by the height it is drawn at: its replies' Markdown is drawn with it, not
    // after (the first chat a page opens can come before Marked does), so that no reply redrawn later takes the place away.
    if (restoreFor && restoreFor === poly.state.chatId && view.chat() && poly.state.records.length && !globalThis.marked && !markedOut) {
      markedWait ||= loadMarked().catch(() => { markedOut = true; }).then(() => { markedWait = null; if (restoreFor) render(); });
      return;
    }
    const wasStale = renderStale;
    renderStale = false;
    const { project, chatId } = poly.state;
    const chat = view.chat();
    const pendingNow = composer.pending();
    const sent = (pendingNow === 'send' || pendingNow === 'continue') && pendingNow !== sentWith;
    const tailRecords = chat ? poly.state.records : [];
    if (sent) {
      cancelPages();
      browsing = null;
    } else if (!opts?.preserveWindow && drawn && chat && !restoreFor && placedFor && !wasStale) {
      // Keep a reader's current page when the live cursor rolls past its first row. A reader
      // following the bottom returns to the live page as soon as new content arrives.
      const following = winEnd >= winTotal && drawn.following && !stick.released();
      if (following && hasNewer()) { browsing = null; winAnchorKey = null; }
      else if (!following && !browsing && drawn.records.length && tailRecords[0]?.seq !== drawn.records[0].seq) browsing = drawn;
    }
    drawn = { ...currentPage(), following: !hasNewer() };
    const records = chat ? drawn.records : [];
    const off = view.away();
    const failed = off ? null : view.failed();
    const live = chat?.status === 'running' ? chat.turn : null;
    const own = chat ? openSummary() : null;
    const sKey = view.sendingKey(chatId, project?.id);
    let currentSending = view.sendingFor(sKey);
    const tSig = tailSignature(chat, own, currentSending);
    const traceActive = Boolean(chat && page.trace.isOn(chat.id));

    // Incremental live-turn fast path: when only the active streaming turn changed (live text/steps or newly appended
    // non-user records belonging solely to `live.id`), patch only that turn in place instead of rebuilding the whole log.
    if (!full && !keepAnchor && !preserveWindow && !opts?.kept && !wasStale && project && chat && chatId === shownChat
        && !restoreFor && !off && !failed && placedFor > 0 && live && wasRunning && lastLiveTurnId === live.id
        && !browsing && !hasLater() && tSig === lastTailSig && cachedRecLen > 0 && records.length >= cachedRecLen
        && records[0]?.seq === firstSeq && records[cachedRecLen - 1]?.seq === cachedLastSeq) {
      const liveEntry = winEntries.at(-1);
      const appended = records.length > cachedRecLen ? records.slice(cachedRecLen) : null;
      const simpleAppend = !appended || appended.every(record =>
        record.turn === live.id && (
          (record.type === 'step' && record.kind !== 'plan')
          || (record.type === 'message' && record.role !== 'user')
          || record.type === 'answer'
        ));
      const inTrace = traceActive && traceView?.isShown();
      const current = liveEntry && !liveEntry.loose && liveEntry.id === live.id;
      const liveNode = current && !inTrace ? turns.blocks().get(live.id)?.node : null;
      if (current && simpleAppend && (inTrace || (liveNode && log.contains(liveNode)))) {
        sight.keep();
        const nearEnd = !(inTrace && traceView.hasSelectionBar?.()) && atEnd();
        const top = scroller.scrollTop;
        const held = !nearEnd ? anchor() : null;
        const past = nearEnd ? passed() : null;
        if (appended) {
          foldLiveRecords(liveEntry, appended);
          cachedRecLen = records.length;
          cachedLastSeq = records.at(-1)?.seq ?? 0;
        }
        if (inTrace) traceView.updateLive({ entries: winEntries.slice(winStart, winEnd), chat, records, live, navRows: messageRail.rowsData(), focus: causalFocus });
        else {
          try { drawTurn(liveEntry, chat, live, true); } catch (error) { liveNode.replaceWith(failedTurn(liveEntry, error)); }
        }
        cards.update(view.asking(chat));
        composer.update();
        background.update();
        brief.update();
        if (settling) { /* settle places it at its next frame */ }
        else if (nearEnd) { follow(past); lastTop = scroller.scrollTop; }
        else {
          stay(held);
          if (inTrace && traceView.hasSelectionBar?.()) {
            if (scroller.scrollTop !== top) traceView.noteProgrammaticScroll?.(scroller);
            traceView.syncSelectionBar?.();
          }
        }
        sight.read();
        placedFor = scroller.clientHeight;
        toBottom.hidden = fromEnd() < 240;
        if (!turns.ticking()) tick();
        if (find.isOpen()) find.refresh();
        if (!pinFrame) pinFrame = requestAnimationFrame(pin);
        updateRail();
        return;
      }
    }

    host.hidden = !project;
    composerHost.hidden = !project || Boolean(chat?.archived);
    archived.hidden = !chat?.archived;
    away.hidden = !off && !failed;
    scroller.hidden = Boolean(off || failed);
    if (off || failed) {
      const title = off ? `${off.name} is not connected.` : failed;
      const line = off ? off.status?.line || CONNECTION_WORD[off.status?.state] || '' : '';
      if (awayTitle.textContent !== title) awayTitle.textContent = title;
      if (awayLine.textContent !== line) awayLine.textContent = line;
      awayLine.hidden = !line;
      connectButton.hidden = !off;
      connectionsButton.hidden = !off;
      retryButton.hidden = Boolean(off);
    }
    // Prepend the remote machine's colour dot (`connectionMark`) whenever the disconnected title updates.
    if (off && !awayTitle.querySelector('[data-connection-color]')) awayTitle.prepend(connectionMark(off.id));
    sight.keep();
    const nearEnd = !keepAnchor && !selectionHeld() && atEnd();
    const top = scroller.scrollTop;
    const height = scroller.scrollHeight;
    const held = !nearEnd && !restoreFor ? anchor() : null;
    // Whether a following reader is already past the latest reply's stop line, read before anything moves.
    const past = nearEnd && !restoreFor ? passed() : null;
    const shownLive = hasNewer() ? null : live;
    const entries = entriesOf(records, shownLive);
    reconcileWindow(entries, { nearEnd, sent, preserveWindow });
    const slice = entries.slice(winStart, winEnd);
    const lastTurn = hasNewer() ? null : entries.findLast(entry => !entry.loose) || null;
    const used = new Set();
    const usedSeqs = new Set();
    // A turn's Continue and fork name the agent chosen: the composer takes up the opened chat's selection first.
    composer.syncSelection();
    if (traceActive && !traceView && !traceLoading) view.syncTraceMode(true);
    const showingTrace = Boolean(traceActive && traceView);
    if (!showingTrace) {
      // The transcript, drawn as before Trace View; Trace View's cards, where it shows, are drawn below instead.
      traceHost.hidden = true;
      if (traceView?.isShown()) { traceView.show(false); traceView.resetForChat(); }
      log.hidden = false;
      messageRail.setTraceMode(false);
    }
    const kids = showingTrace ? [] : slice.map(entry => {
      collectEntrySeqs(entry, usedSeqs);
      if (entry.loose) return cached(entry.loose, () => (entry.loose.type === 'checkout' ? handoffNode(entry.loose) : entry.loose.keys ? keyLine(entry.loose, entry.tip) : noteNode(entry.loose)));
      used.add(entry.id);
      try { return drawTurn(entry, chat, shownLive, entry === lastTurn); } catch (error) { return failedTurn(entry, error); }
    });
    // Append pending steered messages and this chat's own in-flight send at the true end (`waitingAtEnd`).
    const takesBack = (live?.agent || own?.agent) === 'claude';
    const sendNow = sendsNow(chat, live) ? id => poly.post(view.chatPath(chatId, 'send-now'), { id }).catch(view.fail) : null;
    const waiting = turns.waitingAtEnd({ records: tailRecords, queued: own?.queued, sending: currentSending, takeBack: takesBack ? () => shell.emit('take-back', chatId) : null, sendNow });
    const { listed } = waiting;
    if (waiting.settled) {
      view.deleteSending(sKey, currentSending);
      currentSending = null;
    }
    // Codex `/goal` replies immediately as a notice without starting a turn, so clear the pending send indicator;
    // `/goal edit` loads "/goal <objective>" back into the composer (`src/engine.ts` `goalWords`).
    if (currentSending?.taken && currentSending.turnless) {
      if (/^\s*\/goal\s+edit\s*$/i.test(currentSending.text)) goalEdit = { key: sKey, after: currentSending.after };
      view.deleteSending(sKey, currentSending);
      currentSending = null;
      announcer.textContent = '';
    }
    const goalNotice = goalEdit?.key === sKey ? tailRecords.find(record => record.type === 'message' && record.role === 'notice' && record.seq > goalEdit.after) : null;
    if (goalNotice) {
      goalEdit = null;
      const objective = /^Objective: (.+)$/m.exec(goalNotice.text || '')?.[1]?.trim();
      if (objective) composer.fill(`/goal ${objective}`);
    }
    if (!hasLater()) {
      kids.push(...waiting.nodes);
      if (currentSending && !listed) kids.push(turns.sendingNode(currentSending));
      // Show the undoable rewind notice with Redo at the end of the conversation.
      if (chat?.rewound && !live) kids.push(rewoundNode(chat.rewound, records));
    }
    if (showingTrace) {
      traceHost.hidden = false;
      traceView.show(true);
      log.hidden = true;
      messageRail.setTraceMode(true);
      traceView.render({ entries: slice, chat, records, live, navRows: messageRail.rowsData(), focus: causalFocus });
    } else {
      setChildren(log, kids);
      turns.prune(used, usedSeqs);
      // Keep timestamp and Copy visible on the final reply (never on intermediate messages folded inside steps).
      log.querySelector('.last-reply')?.classList.remove('last-reply');
      if (!hasLater()) [...log.querySelectorAll('.message-reply')].filter(node => !node.closest('.turn-fold, .turn-live')).at(-1)?.classList.add('last-reply');
      // Position the Edit button on the last editable user message (`Engine.editLast`) when idle with no send in flight.
      placeEdit(chat, records);
    }
    cards.update(view.asking(chat));
    // In Trace View the waiting messages and the send in flight stand under its cards.
    setChildren(tail, showingTrace ? [...kids, cards.node] : [cards.node]);
    // Withdrawn turns do not count as started conversation content.
    const started = entries.some(entry => !entry.loose || entry.loose.type === 'message') || Boolean(currentSending);
    const loadingChat = Boolean(project && chatId && !chat && !off && !failed && holdsConversation(openSummary()));
    loadingShell.hidden = !loadingChat;
    if (loadingChat) host.setAttribute('aria-busy', 'true');
    else host.removeAttribute('aria-busy');
    // A chat rewound to its first message is non-empty while Redo is available, and a chat with unloaded earlier pages
    // may still have visible content above (`readEarlierAtTop`). A chat still being read whose summary says it holds a
    // conversation shows the themed loading placeholder rather than the empty-chat heading or a bare blank frame.
    empty.hidden = !project || started || Boolean(live) || Boolean(chat?.rewound) || hasEarlierServer() || hasLater() || loadingChat;
    if (project && projectName.textContent !== `${project.name}?`) projectName.textContent = `${project.name}?`;
    // While those are read with nothing drawn, the empty chat's layout stays, its heading held back: the box does not
    // drop to the pane's foot and come back up for a chat that turns out to hold no message.
    host.classList.toggle('is-empty', !empty.hidden || (Boolean(project) && !view.searchRoot().childElementCount && hasEarlierServer()));
    updateNoAgent();
    // Draw cards and footer controls before restoring scroll so viewport height is finalized first.
    composer.update();
    background.update();
    brief.update();
    // Scroll to the end immediately when the user sends a message or clicks Continue.
    sentWith = pendingNow;
    const first = records[0]?.seq ?? null;
    if (restoreFor && restoreFor === chatId && records.length) {
      restoreFor = null;
      placeAsLeft(chatId);
    } else if (restoreFor && restoreFor === chatId) {
      // Wait for records to arrive before following so the saved scroll position restores accurately.
      stopSettling();
    } else if (!placedFor && scroller.clientHeight && shownChat && records.length && !settling?.hold) {
      // Coming back from a `display: none` pane or hidden tab before the scroller's ResizeObserver runs.
      placeAsLeft(shownChat);
    } else if (sent) toEnd();
    else if (nearEnd && (opts?.kept || opts?.replace)) {
      goingUp = false;
      toBottom.hidden = true;
      if (shownChat) left = { chat: shownChat, place: 'end' };
      settle(endOffset, true);
    }
    else if (settling) { /* the settle places it, at its next frame */ }
    else if (nearEnd) { follow(past); lastTop = scroller.scrollTop; }
    else if (held) {
      if (!stay(held) && first !== null && firstSeq !== null && first < firstSeq) scroller.scrollTop = top + (scroller.scrollHeight - height);
      lastTop = scroller.scrollTop;
      if (showingTrace && traceView.hasSelectionBar?.()) {
        if (scroller.scrollTop !== top) traceView.noteProgrammaticScroll?.(scroller);
        traceView.syncSelectionBar?.();
      }
    } else if (first !== null && firstSeq !== null && first < firstSeq) {
      scroller.scrollTop = top + (scroller.scrollHeight - height);
      lastTop = scroller.scrollTop;
    }
    sight.read();
    placedFor = scroller.clientHeight;
    if (!placedWidth && scroller.clientWidth) placedWidth = scroller.clientWidth;
    firstSeq = first;
    cachedRecLen = records.length;
    cachedLastSeq = records.at(-1)?.seq ?? 0;
    lastLiveTurnId = live?.id ?? null;
    lastTailSig = tailSignature(chat, own, currentSending);
    toBottom.hidden = Boolean(off || loadingChat) || (!hasLater() && fromEnd() < 240);
    if (wasRunning && !live && chat && !opts?.kept) {
      view.announce(chat.last?.status === 'completed' ? `${view.agentName(chat.last.agent)} finished its response.` : 'The turn stopped. You can continue this chat.');
    }
    wasRunning = Boolean(live);
    if (live && !turns.ticking()) tick();
    find.refresh();
    pin();
    updateRail();
    readEarlierAtTop();
  }

  // Grow the DOM in either direction. At the record boundary fetch one adjacent page, evict
  // the opposite end, and find the old edge by turn key. A single long turn can span many pages:
  // its key stays put while its step/message seqs (and the cursor) move in both directions.
  function grow(older, total) {
    if (older) {
      winStart = Math.max(0, winStart - WINDOW_CHUNK);
      winEnd = Math.min(total, winStart + WINDOW_MAX, Math.max(winEnd, winStart + WINDOW_CHUNK));
    } else {
      winEnd = Math.min(total, winEnd + WINDOW_CHUNK);
      winStart = Math.max(0, winEnd - WINDOW_MAX, Math.min(winStart, winEnd - WINDOW_CHUNK));
    }
    render({ full: true, keepAnchor: true, preserveWindow: true });
  }
  const shortView = () => scroller.scrollHeight <= scroller.clientHeight + 1 && view.searchRoot().getBoundingClientRect().height > 0;
  // The last turn in sight, by its place in `winEntries`.
  function lastInSight() {
    const foot = scroller.getBoundingClientRect().bottom;
    return Math.min(winEnd - 1, winStart + [...log.children].findLastIndex(node => node.getBoundingClientRect().top < foot));
  }
  // `ahead`: read before the reader is at the edge, and only where the far end this lets go of is not in sight.
  async function movePage(older, automatic = false, ahead = false) {
    if (reading || settling || restoreFor || !view.chat() || !poly.tabs.isShown('chat')) return;
    if (automatic && traceView?.isShown() && traceView.filtered()) return;
    if (older ? winStart > 0 : winEnd < winTotal) {
      if (!ahead || lastInSight() < Math.max(0, winStart - WINDOW_CHUNK) + WINDOW_MAX) grow(older, winTotal);
      return;
    }
    if (older ? !hasEarlierServer() : !hasNewer()) return;
    const chatId = poly.state.chatId;
    const page = currentPage();
    const cursor = page.records.at(older ? 0 : -1)?.seq;
    if (!cursor || (automatic && failedBefore === cursor)) return;
    if (pausedFill?.cursor === cursor && pausedFill.older === older && (ahead || (automatic && shortView()))) return;
    const mine = ++generation;
    reading = mine;
    loadingTop.hidden = !older;
    try {
      const limit = view.searchRoot().childElementCount ? 200 : 1000;
      const next = await pageOf(chatId, `${older ? 'before' : 'after'}=${cursor}&limit=${limit}`);
      if (mine !== generation || chatId !== poly.state.chatId || !poly.tabs.isShown('chat')) return;
      if (cursor !== currentPage().records.at(older ? 0 : -1)?.seq) return;
      const fresh = next.records || [];
      if (!fresh.length || (older ? fresh.at(-1).seq >= cursor : fresh[0].seq <= cursor)) {
        throw new Error('Could not read the next page of this conversation.');
      }
      const base = currentPage();
      const rows = older ? fresh.concat(base.records) : base.records.concat(fresh);
      let records = trimChatRecords(rows, older ? 'older' : 'newer');
      // Read ahead, what is in sight is never let go of: all of it is kept, up to twice the usual count.
      const seqs = new Set();
      if (ahead && records !== rows) collectEntrySeqs(winEntries[lastInSight()], seqs);
      const cuts = Math.max(...seqs) > records.at(-1).seq;
      if (cuts && rows.length <= 2048) records = rows;
      // Auto-fill short views, and read ahead, without paging the visible reply away under a collapsed fold.
      // A deliberate scroll to the edge can always continue in either direction.
      if (records !== rows && (cuts || (automatic && shortView()))) {
        pausedFill = { cursor, older };
        return;
      }
      pausedFill = null;
      const oldEdge = winEntries.at(older ? 0 : -1);
      const count = winEnd - winStart;
      browsing = { records, more: older ? Boolean(next.more) : base.more || rows !== records };
      const chat = view.chat();
      const entries = entriesOf(records, !hasNewer() && chat?.status === 'running' ? chat.turn : null);
      const edge = oldEdge ? entries.findIndex(entry => entryKey(entry) === entryKey(oldEdge)) : -1;
      if (older) {
        winStart = edge < 0 ? entries.length : edge;
        winEnd = Math.min(entries.length, winStart + count);
      } else {
        winEnd = edge + 1;
        winStart = Math.max(0, winEnd - count);
      }
      if (hasNewer() && chat?.turn && folds.get(`fold:${chat.turn.id}`)?.fold.open) opened.set(`fold:${chat.turn.id}`, true);
      failedBefore = null;
      grow(older, entries.length);
      if (!older) readLaterAtBottom();
    } catch (error) {
      if (generation !== mine) return;
      failedBefore = cursor;
      view.fail(error, () => { if (generation === mine) movePage(older); });
    } finally {
      if (reading === mine) { reading = null; loadingTop.hidden = true; }
    }
  }
  const loadEarlier = () => movePage(true);
  const loadLater = () => movePage(false);

  // Jump by stable identity without reading or mounting intervening pages. Retain a little
  // context on either side of the target. An older connected engine may lack id lookups.
  async function revealAt(chatId, { id, seq }, cancelled = () => false) {
    cancelPages();
    const mine = generation;
    const stale = () => generation !== mine || poly.state.chatId !== chatId || cancelled();
    const matches = entry => id ? entryHasMessageId(entry, id) : entryHasSeq(entry, seq);
    const locate = rows => entriesOf(rows).findIndex(matches);
    reading = mine;
    try {
      let page = currentPage();
      if (locate(page.records) < 0) {
        page = livePage();
        if (locate(page.records) < 0) {
          const bySeq = Number.isSafeInteger(seq);
          const query = bySeq ? `before=${seq + 1}` : `messageId=${enc(id)}`;
          page = await pageOf(chatId, query);
          if (stale()) return null;
          while (!bySeq && page.firstSeq == null && page.more && page.records.length && locate(page.records) < 0) {
            const before = page.records[0].seq;
            page = await pageOf(chatId, `before=${before}`);
            if (stale() || page.records[0]?.seq >= before) return null;
          }
          if (locate(page.records) < 0) return null;
          const after = page.records.at(-1).seq;
          if (after < tip()) {
            const next = await pageOf(chatId, `after=${after}`);
            if (stale()) return null;
            if (next.records?.[0]?.seq > after) page.records = trimChatRecords(page.records.concat(next.records), 'older');
          }
        }
      }
      if (stale()) return null;
      browsing = page.records === poly.state.records ? null : { records: page.records, more: Boolean(page.more) };
      const chat = view.chat();
      const entries = entriesOf(page.records, !hasNewer() && chat?.status === 'running' ? chat.turn : null);
      const index = entries.findIndex(matches);
      if (index < 0) return null;
      const target = entries[index];
      // A saved step can lie inside a fold which has not yet been opened in this run.
      if (!id && !target.loose && target.items.some(item => item.seq === seq)) opened.set(`fold:${target.id}`, true);
      focusWindowAt(index, entries.length);
      render({ full: true, keepAnchor: true, preserveWindow: true });
      return target;
    } catch (error) {
      if (!stale()) view.fail(error, () => revealAt(chatId, { id, seq }));
      return null;
    } finally {
      if (reading === mine) reading = null;
    }
  }
  const nearTop = () => !settling && !reading && scroller.clientHeight > 0 && scroller.scrollTop < 120;
  // Whether the first turn drawn is four views above the reader or nearer, what a hard flick passes while a page is read and
  // drawn (0.2 s). Read only at the top, a flick reached it before the page was there and stopped as at a wall; and a page
  // can cut that turn in two, whose files and steps then change as its earlier half comes: not where they are in sight.
  const nearFirst = () => !traceView?.isShown() && log.firstElementChild?.getBoundingClientRect().bottom > scroller.getBoundingClientRect().top - 4 * scroller.clientHeight;
  const readable = () => winStart > 0 || (hasEarlierServer() && currentPage().records[0]?.seq !== failedBefore);
  let topFrame = 0;
  function readEarlierAtTop() {
    if (topFrame) return;
    topFrame = requestAnimationFrame(() => {
      topFrame = 0;
      if (nearTop() && readable() && (goingUp || !hasLater())) movePage(true, true);
    });
  }
  let bottomFrame = 0;
  function readLaterAtBottom() {
    if (bottomFrame) return;
    bottomFrame = requestAnimationFrame(() => {
      bottomFrame = 0;
      if (!goingUp && !settling && !restoreFor && scroller.clientHeight > 0 && hasLater() && fromEnd() < Math.max(240, scroller.clientHeight * 0.5)) {
        movePage(false, true);
      }
    });
  }
  // Stream one page at a time without disturbing the on-screen page or the live cursor. Used
  // by Find and Copy Last Code Block, including the unmounted part of a very large single turn.
  async function scan(chatId, direction, cursor, stop, visit, cancelled) {
    const older = direction < 0;
    while (!cancelled() && poly.state.chatId === chatId && (older ? cursor > stop + 1 : cursor < stop - 1)) {
      const page = await pageOf(chatId, `${older ? 'before' : 'after'}=${cursor}`);
      if (cancelled() || poly.state.chatId !== chatId) break;
      const next = page.records.at(older ? 0 : -1)?.seq;
      if (!next || (older ? next >= cursor : next <= cursor)) {
        if (page.more) throw new Error('Could not read the complete conversation.');
        break;
      }
      const entries = turnsOf(page.records);
      if (older) entries.reverse();
      for (const entry of entries) {
        const items = entry.loose ? [entry.loose] : [entry.prompt, ...entry.items];
        if (older) items.reverse();
        for (const item of items) {
          if (!item || (older ? item.seq <= stop : item.seq >= stop)) continue;
          const found = visit(item, entry);
          if (found != null) return found;
        }
      }
      if (!page.more) break;
      cursor = next;
    }
    return null;
  }
  view.findElsewhere = async (direction, matches, cancelled, wrap) => {
    const chatId = view.chat()?.id;
    if (!chatId || (!hasLater() && !hasEarlierServer() && !winStart)) return null;
    const covered = new Set();
    for (const entry of winEntries.slice(winStart, winEnd)) collectEntrySeqs(entry, covered);
    const low = covered.size ? Math.min(...covered) : currentPage().records[0]?.seq;
    const high = covered.size ? Math.max(...covered) : currentPage().records.at(-1)?.seq;
    const end = tip() + 1;
    if (!low || !high) return null;
    await loadMarked();
    const test = (item, entry) => {
      const node = traceView?.isShown() ? traceView.findNode(item, entry) : turns.findNode(item);
      return node && matches(node) ? item.seq : null;
    };
    const before = () => scan(chatId, -1, low, 0, test, cancelled);
    const after = () => scan(chatId, 1, high, end, test, cancelled);
    let seq = await (direction < 0 ? before() : after());
    if (!seq && !cancelled()) {
      if (!wrap) seq = await after();
      else seq = await (direction < 0 ? scan(chatId, -1, end, high, test, cancelled) : scan(chatId, 1, 0, low, test, cancelled));
    }
    if (!seq || cancelled() || chatId !== poly.state.chatId) return null;
    stopSettling();
    const target = await revealAt(chatId, { seq }, cancelled);
    if (target && traceView?.isShown()) traceView.ensureSeqVisible(seq, target.id);
    return target ? seq : null;
  };
  // Jump to a specific search-matched record (`seq`, invoked by `final-sidebar/palette.js`): loads the target if not
  // present, expands its fold if collapsed, centers it in view, and highlights the matched text (or the message if
  // Markdown altered the wording) until clicked or replaced.
  let revealed = 0;
  const clearRevealed = () => { revealed += 1; if (typeof CSS !== 'undefined' && CSS.highlights) CSS.highlights.delete('chat-revealed'); };
  // A press anywhere in the chat's column (its messages, Trace View's cards, the cards at its end) ends the highlight.
  column.addEventListener('pointerdown', () => { if (CSS.highlights?.has('chat-revealed')) clearRevealed(); });
  // The first place `text` stands in `root`'s text, whatever its case and however its spaces run, as a Range.
  function rangeOf(root, text) {
    const wanted = String(text || '').trim().replace(/\s+/g, ' ').toLowerCase();
    if (!wanted) return null;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const places = [];
    let flat = '';
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      for (let at = 0; at < node.data.length; at++) {
        const char = /\s/.test(node.data[at]) ? ' ' : node.data[at].toLowerCase();
        if (char === ' ' && flat.endsWith(' ')) continue;
        flat += char;
        places.push([node, at]);
      }
    }
    const found = flat.indexOf(wanted);
    if (found < 0) return null;
    const [startNode, startAt] = places[found];
    const [endNode, endAt] = places[found + wanted.length - 1];
    const range = document.createRange();
    range.setStart(startNode, startAt);
    range.setEnd(endNode, endAt + 1);
    return range;
  }
  async function revealMessage(chatId, seq, text = '') {
    if (poly.state.chatId !== chatId || !Number.isSafeInteger(seq)) return false;
    // Jumping to a specific message (e.g. from Search) brings the Chat tab to front even when another tab was remembered.
    poly.tabs.front('chat');
    restoreFor = null;
    stopSettling();
    const entry = await revealAt(chatId, { seq });
    if (poly.state.chatId !== chatId || !entry) return false;
    // Opened on its element too: a turn whose records have not changed is not drawn again (`drawTurn`'s signature).
    let inTrace = Boolean(traceView?.isShown());
    if (inTrace) {
      traceView.ensureSeqVisible(seq, entry.id);
      // Trace summarizes a turn. A note or an intermediate message might only appear in the transcript.
      if (!traceHost.querySelector(`[data-seq="${seq}"]`)) {
        page.trace.set(chatId, false);
        inTrace = false;
      }
    }
    if (!inTrace && !entry.loose && entry.items.some(item => item.seq === seq)) {
      opened.set(`fold:${entry.id}`, true);
      const kept = folds.get(`fold:${entry.id}`);
      if (kept) kept.fold.open = true;
      render({ full: true, keepAnchor: true, preserveWindow: true });
    }
    // In Trace View, never fall back to `turns.nodes()` inside hidden `log`.
    const node = inTrace ? traceHost.querySelector(`[data-seq="${seq}"]`) : turns.nodes().get(seq);
    if (!node || !(inTrace ? traceHost : log).contains(node)) return false;
    stopSettling();
    stick.letGo();
    clearRevealed();
    if (node.classList.contains('step')) node.querySelector('.step-line[aria-expanded="false"]')?.click();
    const words = node.querySelector('.message-text') || node;
    const match = rangeOf(words, text);
    // Expand any collapsed long user message ("Show more") before highlighting matched text inside it.
    if (match && node.classList.contains('long') && !node.classList.contains('expanded')) node.querySelector(':scope > .message-bubble > .link-btn')?.click();
    if (match) {
      // The match in the middle of the view, as a find puts the match in hand.
      const box = match.getBoundingClientRect();
      const area = scroller.getBoundingClientRect();
      scroller.scrollTop += box.top + box.height / 2 - (area.top + area.height / 2);
    } else node.scrollIntoView({ block: 'center', behavior: 'instant' });
    if (typeof Highlight === 'function' && CSS.highlights) {
      const range = match || document.createRange();
      if (!match) range.selectNodeContents(words);
      CSS.highlights.set('chat-revealed', new Highlight(range));
      const mine = revealed;
      if (!match) setTimeout(() => { if (mine === revealed) CSS.highlights.delete('chat-revealed'); }, 2000);
    }
    return true;
  }
  view.revealMessage = revealMessage;
  // ⌘K's "Selected text": this chat's Trace View's actions for a selection in one of its cards (`trace.js` `selectionActions`).
  view.traceSelection = () => (traceView?.isShown() ? traceView.selectionActions() : null);
  view.providerWords = providerWords;
  page.conversation ||= { reveal: (chatId, seq, text = '') => [...chatViews].find(item => item.alive() && item.poly.state.chatId === chatId)?.revealMessage(chatId, seq, text) ?? false };
  // Persist scroll position (`placeAsLeft`: "end" or top message + offset + wrapped line anchor) shortly after scrolling
  // stops or on chat switch (`route`). Never sample during `route` itself (re-parenting resets `scrollTop` to 0) or
  // while a restore is still loading records (which would overwrite the saved spot with an empty log).
  function keepPlace() {
    clearTimeout(saving);
    if (left) poly.store.set(`scroll:${left.chat}`, left.place);
    left = null;
  }
  // The reader's place, read now and kept shortly after, at a scroll or at a move of the page's own settle. Not while a
  // chat is put back where it was left (`restoreFor`, a holding settle), nor at a width the observer below has not seen
  // yet: that scroll is the browser's, clamping a text the new width made shorter, and the place is the one read before
  // it (`placedWidth`, below).
  function notePlace() {
    clearTimeout(saving);
    if (restoreFor || settling?.hold || !shownChat || !view.chat() || !scroller.clientHeight || scroller.clientWidth !== placedWidth) return;
    left = { chat: shownChat, place: placeNow() };
    saving = setTimeout(keepPlace, 300);
  }
  scroller.addEventListener('scroll', () => {
    const moved = scroller.scrollTop !== lastTop;
    if (moved) goingUp = stick.released() && scroller.scrollTop < lastTop && fromEnd() > 1;
    lastTop = scroller.scrollTop;
    toBottom.hidden = !hasLater() && fromEnd() < 240;
    // A move up tries again a place whose read failed (`failedBefore`); a scroll of the page's own, following new text
    // down, does not.
    if (goingUp) failedBefore = null;
    if (moved && goingUp && readable()) { if (nearTop()) loadEarlier(); else if (nearFirst()) movePage(true, false, true); }
    if (moved && !goingUp && hasLater() && fromEnd() < Math.max(240, scroller.clientHeight * 0.5)) readLaterAtBottom();
    if (!pinFrame) pinFrame = requestAnimationFrame(pin);
    notePlace();
  }, { passive: true });
  // Keep scroll position stable across viewport resizes (composer growth, banners, window/pane resize, Maximize/Restore,
  // side-chat split open/close, and `.tab-body.behind` `display: none` hide/show):
  // - When hidden (`clientHeight === 0`), flush any pending scroll save and mark `placedFor = 0`.
  // - When width changes (rewrap) or coming back from hidden, restore the saved place (`'end'` or top message anchor).
  // - When height shrinks while already in the end band (`atEnd(before)`), keep following the end; never yank a reader
  //   who expanded a fold/step or scrolled up.
  new ResizeObserver(() => {
    if (!scroller.clientHeight) {
      if (placedFor) { keepPlace(); placedFor = 0; }
      return;
    }
    const width = scroller.clientWidth;
    const rewrapped = Boolean(placedFor && scroller.clientHeight && placedWidth && width && width !== placedWidth);
    if (width) placedWidth = width;
    if (rewrapped) {
      placedFor = scroller.clientHeight;
      if (!restoreFor && shownChat && !settling?.hold) { keepPlace(); placeAsLeft(shownChat); }
      return;
    }
    if (scroller.clientHeight === placedFor) return;
    if (!placedFor) {
      placedFor = scroller.clientHeight;
      // Not while a restore is reading earlier pages: a second would cancel it and open the chat at its end.
      if (!restoreFor && shownChat && !settling?.hold) placeAsLeft(shownChat);
      return;
    }
    const shorter = scroller.clientHeight < placedFor;
    const before = fromEnd() + scroller.clientHeight - placedFor;
    placedFor = scroller.clientHeight;
    if (shorter && atEnd(before) && !goingUp && !selectionHeld()) follow(passed());
  }).observe(scroller);
  // The observer above is called when the box inside the padding changes, the text's width; the scroll handler's guard
  // compares the whole width. The rail's room (`createRail`, `rail-room`) is padding, and a pane widened by as much in the
  // frame it comes on changes the whole width and not that box: the guard then read no place again, and the next change
  // of height took the reader back to the last one read. This observer of the whole box, made after the one above and so
  // called after it, takes that width.
  new ResizeObserver(() => { if (scroller.clientWidth) placedWidth = scroller.clientWidth; }).observe(scroller, { box: 'border-box' });
  // The chat's tab moved to another pane (core.js `putScrollsBack`, once it is laid out there): reparenting resets
  // `scrollTop` to 0, so restore the saved place (`'end'` or top message anchor).
  scroller.addEventListener('tab-moved', () => {
    if (restoreFor || !shownChat) return;
    keepPlace();
    placeAsLeft(shownChat);
  });

  // Another chat or project on screen: what was drawn for the last one goes, and the new one opens where it was left.
  function route() {
    keepPlace();
    stopSettling();
    stick.take();
    shownChat = poly.state.chatId;
    restoreFor = shownChat;
    cancelPages();
    browsing = null;
    drawn = null;
    editTarget = null;
    turns.reset();
    clearRevealed();
    if (causalFocus) setCausalFocus(null);
    traceView?.resetForChat?.();
    firstSeq = null;
    failedBefore = null;
    wasRunning = false;
    goingUp = false;
    winStart = 0;
    winEnd = 0;
    winTotal = 0;
    winAnchorKey = null;
    winEntries = [];
    cachedRecLen = 0;
    cachedLastSeq = 0;
    lastLiveTurnId = null;
    lastTailSig = '';
    railScan = { chatId: '', firstSeq: 0, len: 0, lastSeq: 0, lastUserSeq: 0, lastTurnEndSeq: 0, lastRewindSeq: 0 };
    log.replaceChildren();
    find.close(false);
    composer.route();
    cards.route();
    background.route();
    brief.route();
    render({ full: true });
  }

  // ---- Esc handling priority -----------------------------------------------------------------------------------------
  // Close open menu/popover/dialog first, then find bar, then pass to focused terminal/editor; if Chat is the active tab,
  // deny any waiting approval, skip a focused question card, or stop a running turn. Ignored when Chat is behind another tab.
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented || event.isComposing || covered() || poly.isFocused?.() === false) return;
    if (find.isOpen()) { event.preventDefault(); find.close(); return; }
    if (causalFocus?.locked && poly.tabs.isShown('chat')) { event.preventDefault(); setCausalFocus(null); return; }
    if (event.target?.closest?.('.xterm, .cm-editor')) return;
    if (!poly.state.project || !poly.tabs.isShown('chat')) return;
    if (cards.deny() || cards.skipFocused()) { event.preventDefault(); return; }
    if (view.chat()?.status === 'running' || composer.canCancelSend?.()) { event.preventDefault(); composer.stop(); }
  });

  // A command that does not apply where the focus is answers false, so that `keys.js` tries the next with that key: find
  // and the composer need a project on screen, find's steps an open find bar, Stop a running turn.
  const here = () => Boolean(poly.state.project);
  // Side chat commands (`openSideChat` ⌥⌘S, `focusSideChat`), enabled for unarchived started chats; `/side` explains why
  // when unavailable while shortcuts/palette stay silent.
  let sideModule = null;
  const side = () => (sideModule ||= import('./final-conversation/side.js').catch(error => { sideModule = null; throw error; }));
  // Side chats can target any agent (`{ agent }` from `/side`, or the chat's active agent via shortcut) once started.
  const started = () => Object.values(view.chat()?.agents || {}).some(held => held?.session)
    || Boolean((poly.state.records || []).findLast(record => record.type === 'turn'));
  const sideAvailable = () => Boolean(view.chat() && !view.chat().archived && started());
  // Installed, visible agents eligible for a side chat (active chat's agent first).
  view.sideAgents = () => {
    const own = view.chat()?.turn?.agent || view.chat()?.last?.agent || composer.selection().agent;
    const hidden = settingsForHost(view.connection())?.hidden || [];
    const list = view.agents().filter(agent => agent.installed && (agent.id === own || !hidden.includes(agent.id)));
    return [...list].sort((a, b) => Number(b.id === own) - Number(a.id === own)).map(agent => ({ id: agent.id, name: agent.name }));
  };
  // A side chat with `agent` (the chat's own where none is named); where none can be had yet, says why where `from` asks.
  // `question` (`/side <question>`): asked in it at once, as Orca's `/btw <question>` forks and asks in one step
  // (`native-chat/messages/actions/use-native-chat-side-chat.ts`).
  view.openSide = (agent = null, from = null, question = null, where = null) => {
    if (!sideAvailable()) {
      if (from === 'slash') view.fail(new Error(view.chat()?.archived ? 'Side chats are not available here' : '/side is unavailable until the current chat has started'));
      return false;
    }
    return side().then(module => module.openSideIn(view, { agent: agent || null, send: question || null, where: where || null })).catch(view.fail);
  };
  // Restore persisted open side-chat tabs (`side-tabs.<chat>`) when reopening a chat, matching open file tab restoration.
  poly.on('chat', () => {
    const id = view.chat()?.id;
    if (id && id === poly.state.chatId && (poly.store.get(`side-tabs.${id}`, []) || []).length) side().then(module => module.restoreSides(view)).catch(view.fail);
  });
  view.alive = () => host.isConnected;
  chatViews.add(view);
  poly.commands.register('openSideChat', { title: 'Open Side Chat', key: '⌥⌘S', enabled: sideAvailable, run: arg => view.openSide(arg?.agent || null, typeof arg === 'string' ? arg : arg?.from, null, arg?.where || null) });
  poly.commands.register('focusSideChat', { title: 'Focus Side Chat', enabled: () => Boolean(sideModule && poly.tabs.list().some(tab => tab.id.startsWith('side:'))),
    run: () => (sideModule ? sideModule.then(module => module.focusSideConversation(view)) : false) });
  const exportChat = (action, full) => async arg => {
    const id = typeof arg === 'string' && arg ? arg : poly.state.chatId;
    if (!id) return false;
    await (await later())[action](view, id, turnsOf, { full, stepView: steps.stepView }).catch(view.fail);
    return true;
  };
  poly.commands.register('copyConversationMarkdown', { title: 'Copy Chat as Markdown', run: exportChat('copyMarkdown', false) });
  poly.commands.register('downloadConversationMarkdown', { title: 'Download Chat as Markdown…', run: exportChat('downloadMarkdown', false) });
  poly.commands.register('copyConversationTranscript', { title: 'Copy Full Transcript as Markdown', run: exportChat('copyMarkdown', true) });
  poly.commands.register('downloadConversationTranscript', { title: 'Download Full Transcript as Markdown…', run: exportChat('downloadMarkdown', true) });
  // Toggle Trace View: opt-in reasoning/causality lens + Live Reasoning Monitor. No `enabled`: View › Toggle Trace View
  // reads it once at load (`keys.js` `off`), when no chat is open yet, and would stay disabled; with no chat it does nothing.
  poly.commands.register('chat.trace', {
    title: 'Toggle Trace View', key: '⌥⌘T',
    run: () => { if (!here() || !view.chat()) return false; page.trace.toggle(view.chat().id); return true; },
  });
  // Open the checkpoint rewind timeline (also triggered by `/rewind`).
  poly.commands.register('chat.rewind', { title: 'Rewind…', enabled: () => Boolean(view.chat() && !view.chat().archived && view.chat().status !== 'running'),
    run: () => (here() && view.chat() ? rewinding().then(module => module.openTimeline(view)).catch(view.fail) : false) });
  poly.commands.register('chat.find', {
    title: 'Find in Chat', key: '⌘F',
    run: () => {
      if (!here()) return false;
      find.open();
      return true;
    },
  });
  // With find closed, the same keys step Trace View's related turns while they are locked (its bar's up and down).
  const stepsRelated = () => Boolean(!find.isOpen() && causalFocus?.locked && traceView?.isShown() && poly.tabs.isShown('chat'));
  poly.commands.register('chat.find-next', { title: 'Find Next', key: '⌘G', run: () => (find.isOpen() ? find.step(1) : stepsRelated() ? (traceView.stepRelated(1), true) : false) });
  poly.commands.register('chat.find-prev', { title: 'Find Previous', key: '⇧⌘G', run: () => (find.isOpen() ? find.step(-1) : stepsRelated() ? (traceView.stepRelated(-1), true) : false) });
  poly.commands.register('chat.stop', { title: 'Stop', key: '⌘.', run: () => (view.chat()?.status === 'running' || composer.canCancelSend?.() ? composer.stop() : false) });
  function lastCodeInMarkdown(text) {
    let last = null;
    const { marked } = globalThis;
    marked.walkTokens(marked.lexer(text, { gfm: true, breaks: true }), token => { if (token.type === 'code') last = token.text; });
    return last;
  }
  poly.commands.register('copyLastCodeBlock', {
    title: 'Copy Last Code Block', key: '⇧⌘;',
    run: async () => {
      if (!here()) return false;
      const id = view.chat()?.id;
      const writing = view.chat()?.turn?.text;
      try {
        await loadMarked();
        let code = writing?.text ? lastCodeInMarkdown(writing.text) : null;
        if (id && code === null) {
          code = await scan(id, -1, tip() + 1, 0, item => item.type === 'message' && item.role === 'assistant' && item.text
            ? lastCodeInMarkdown(item.text) : null, () => false);
        }
        if (id !== view.chat()?.id) return false;
        if (code === null) view.fail('This chat has no code block.');
        else { await navigator.clipboard.writeText(code); view.announce('Copied code'); }
      } catch (error) { view.fail(error); }
      return true;
    },
  });
  poly.commands.register('composer.addFiles', {
    title: 'Attach Files and Folders', key: '⌘U',
    run: () => {
      const attach = composer.node.querySelector('button[title="Attach files and folders"]');
      if (!here() || !attach || attach.disabled) return false;
      attach.click();
      return true;
    },
  });
  poly.commands.register('focusMainChat', {
    title: 'Focus Main Chat',
    run: () => {
      if (!here() || covered() || (poly.tabs.isShown('chat') && [host, composerHost].some(area => area.contains(document.activeElement)))) return false;
      poly.tabs.front('chat');
      composer.focus();
      return true;
    },
  });
  // ⌘L brings the Chat tab to the front of its pane and focuses the composer.
  poly.commands.register('composer.focus', {
    title: 'Focus the Composer', key: '⌘L',
    run: () => {
      if (!here()) return false;
      poly.tabs.front('chat');
      composer.focus();
      return true;
    },
  });
  poly.commands.register('model.pick', { title: 'Select Model', key: '⌃⇧M', run: () => (here() ? composer.picker.open() : false) });
  poly.composer = {
    insert: (...args) => composer.insert(...args),
    submit: () => composer.submit(),
    fill: text => composer.fill(text),
    put: message => composer.put(message),
    comment: note => composer.comment(note),
    focus: () => composer.focus(),
    take: moving => composer.take(moving),
    holds: chatId => composer.holds(chatId),
    exportDraft: () => composer.exportDraft(),
    clearDraft: draft => composer.clearDraft(draft),
    setCompareFooter: node => composer.setCompareFooter(node),
    setBroadcastHandler: handler => composer.setBroadcastHandler(handler),
    update: () => composer.update(),
    picker: composer.picker,
    memories: chatId => composer.memories(chatId),
    // Compare mode on in this box (`compare.js` `compareInBox`: ⌥⌘C, the header's Compare, the chat menus).
    compareOn: options => composer.compareOn(options),
  };

  // Export shared page controls (model/effort pickers used in Settings, and `poly.usage` from the composer).
  Object.assign(poly.models, { control: createModelControl(view) });

  poly.on('route', route);
  // A chat drawn from what the page kept of it, brought up to date (`core.js` `openChat`, `kept`): drawn as a chat being
  // opened is, not as one being watched (`render`'s `kept`).
  poly.on('chat', detail => {
    // Read, and as it was drawn (`same`): only what waited for the read is drawn, as on a chat opened anew (its cards, the
    // first blocking one taking the focus; the message box's Stop).
    if (detail?.same) { if (poly.tabs.isShown('chat')) { cards.update(view.chat()); composer.update(); } else render(); return; }
    render(detail?.kept || detail?.replace ? { kept: Boolean(detail?.kept), replace: Boolean(detail?.replace) } : null);
  });
  // Track visibility transitions for `.tab-body.behind` (`display: none`): flush any pending scroll save on hide so
  // returning from a hidden tab restores immediately without waiting for ResizeObserver, and refresh composer/rail sizing.
  let wasShown = poly.tabs.isShown('chat');
  const onVisibility = () => {
    const shown = poly.tabs.isShown('chat');
    if (wasShown && !shown) {
      keepPlace();
      placedFor = 0;
    } else if (!wasShown && shown) {
      composer.resize?.();
      if (renderStale) render({ full: true });
      else if (!placedFor && scroller.clientHeight && shownChat && (poly.state.records || []).length && !restoreFor && !settling?.hold) {
        placedFor = scroller.clientHeight;
        placeAsLeft(shownChat);
      }
      messageRail.place();
    }
    // Trace View's pinned excerpts are painted only while its chat shows (`trace.js` `syncPins`).
    if (wasShown !== shown) traceView?.syncPins();
    wasShown = shown;
  };
  poly.on('tabs', onVisibility);
  poly.on('layout', onVisibility);
  poly.on('connection', () => render({ full: true }));
  // Re-render once model lists or the provider catalogue load so reply headers show display names and switch lines show
  // provider names (`providerWords`).
  poly.on('models', () => render({ full: true }));
  readCatalogue().then(() => render({ full: true }), () => {});
  // Re-render when Settings › Prompts toggles (`prefs` with `{ key: 'prompts' }`) so same-agent Continue updates immediately.
  poly.on('prefs', ({ key } = {}) => { if (key === 'prompts') render({ full: true }); });
  // Refresh the composer's worktree/restore controls on worktree updates (viewport ResizeObserver maintains scroll position).
  poly.on('worktree', () => composer.update());
  // Update the no-agent onboarding panel first so composer layout reflects its current visibility.
  poly.on('agents', updateNoAgent);
  for (const type of ['settings', 'agents', 'usage', 'keys']) poly.on(type, () => composer.update());
  // A failed turn's Sign in… waits for its agent's entry (`AgentInfo.signIn`).
  poly.on('agents', () => render({ full: true }));
  route();
}
