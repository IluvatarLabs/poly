// Subtle FLIP settle glide (140 ms) for reordered sidebar rows/groups; tracks active animations by stable key so an
// intervening `render()` (e.g. `saveOrder` -> `index`) continues each unit's remaining glide smoothly without snapping.
// A glide's time runs from its first frame, not from the drop: what the drop draws before any frame (the first reorder's
// switch to Manual order draws every group again, `toManualOrder`) is no part of it. Counted from the drop, with 90
// projects of 8 chats open that took 100 ms of the 140 in WebKit, and the first reorder after load landed in one frame.
const still = () => document.documentElement.hasAttribute('data-reduce-motion');
const activeFlips = new Map();
const FLIP_MS = 140;
function unitKey(node) {
  if (!node?.dataset) return null;
  if (node.dataset.pinnedProject) return `pp:${node.dataset.pinnedProject}`;
  if (node.dataset.folder) return `pf:${node.dataset.folder}`;
  if (node.dataset.id) return `p:${node.dataset.id}`;
  if (node.dataset.chat) return node.closest('.pinned-group') ? `pin:${node.dataset.inTag ?? ''}\u0001${node.dataset.chat}` : `c:${node.dataset.chat}`;
  return null;
}
function findUnitByKey(list, key) {
  if (key.startsWith('pp:')) return list.querySelector(`.pinned-project-group[data-pinned-project="${CSS.escape(key.slice(3))}"]`);
  if (key.startsWith('pf:')) return list.querySelector(`.pinned-folder[data-folder="${CSS.escape(key.slice(3))}"]`);
  if (key.startsWith('p:')) return list.querySelector(`.project[data-id="${CSS.escape(key.slice(2))}"]`);
  if (key.startsWith('pin:')) {
    const [tag, chat] = key.slice(4).split('\u0001');
    return [...list.querySelectorAll(`.pinned-group .chat-row[data-chat="${CSS.escape(chat)}"]:not(.side-chat-row)`)].find(node => (node.dataset.inTag ?? '') === tag) || null;
  }
  if (key.startsWith('c:')) return [...list.querySelectorAll(`.chat-row[data-chat="${CSS.escape(key.slice(2))}"]:not(.side-chat-row)`)].find(node => !node.closest('.pinned-group')) || null;
  return null;
}
function applyFlip(unit, dy, duration) {
  if (duration <= 0 || Math.abs(dy) < 0.5) return;
  unit.animate([{ transform: `translateY(${dy}px)` }, { transform: 'translateY(0)' }], { duration, easing: 'cubic-bezier(0.2, 0, 0, 1)' });
}
export function startFlip(beforeRects, units) {
  if (still()) return;
  for (const unit of units) {
    const key = unitKey(unit);
    const prevTop = beforeRects.get(unit);
    if (!key || prevTop === undefined) continue;
    const dy = prevTop - unit.getBoundingClientRect().top;
    if (Math.abs(dy) < 0.5) continue;
    activeFlips.set(key, { dy, start: null, duration: FLIP_MS });
    applyFlip(unit, dy, FLIP_MS);
  }
  requestAnimationFrame(time => { for (const entry of activeFlips.values()) entry.start ??= time; });
}
export function resumeFlips(list) {
  if (!activeFlips.size || still()) { activeFlips.clear(); return; }
  const now = performance.now();
  for (const [key, entry] of [...activeFlips]) {
    const dt = entry.start === null ? 0 : now - entry.start;
    if (dt >= entry.duration) { activeFlips.delete(key); continue; }
    const eased = 1 - Math.pow(1 - dt / entry.duration, 3);
    const node = findUnitByKey(list, key);
    if (node) applyFlip(node, entry.dy * (1 - eased), entry.duration - dt);
  }
}
// A drag held within 36 px of the list's top or bottom edge scrolls it, faster the nearer (`moved`: each time it did).
const EDGE_ZONE = 36;
const EDGE_MAX_SPEED = 14;
export function edgeScroll(list, moved) {
  let frame = 0, at = null;
  const speed = () => {
    const box = list.getBoundingClientRect();
    const near = distance => Math.ceil(Math.min(1, Math.max(0, distance / EDGE_ZONE)) ** 2 * EDGE_MAX_SPEED);
    return near(at.clientY - (box.bottom - EDGE_ZONE)) || -near(box.top + EDGE_ZONE - at.clientY);
  };
  function tick() {
    frame = 0;
    const before = list.scrollTop;
    list.scrollTop = before + speed();
    if (list.scrollTop === before) return;
    moved(at);
    frame ||= requestAnimationFrame(tick);
  }
  const stop = () => { cancelAnimationFrame(frame); frame = 0; };
  return { stop, follow({ clientX, clientY }) { at = { clientX, clientY }; if (!speed()) stop(); else frame ||= requestAnimationFrame(tick); } };
}
