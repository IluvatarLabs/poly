// Find in the chat: ⌘F opens the bar over the conversation, ⌘G and ⇧⌘G or Return and ⇧Return step, Esc closes. Matches
// are painted with the CSS Custom Highlight API, so the conversation's elements stay as they were drawn. The interface's
// own text (buttons, times, the running line) is not searched. When nothing loaded matches, or the first match is passed
// going back, earlier records load a page at a time until one does or the chat's start is reached. Loaded on the first
// ⌘F from `find.js`.
export function createFind(view) {
  const { make, button, svg } = view;
  const bar = make('div', 'find-bar');
  bar.setAttribute('role', 'search');
  bar.hidden = true;
  const input = make('input', 'find-input');
  // Its words and the names its marks are painted under: the chat's, or a file's drawn page's (`final-files/pane.js`).
  const { label = 'Find in chat', paint: [allName, currentName] = ['chat-find', 'chat-find-current'] } = view.findAs || {};
  Object.assign(input, { type: 'search', placeholder: label, autocomplete: 'off', spellcheck: false });
  input.setAttribute('aria-label', label);
  const counter = make('span', 'find-count');
  counter.setAttribute('role', 'status');
  const previous = button('icon-btn', '', () => { step(-1); input.focus(); });
  previous.append(svg('chevron-up'));
  previous.title = 'Previous ⇧⌘G';
  previous.setAttribute('aria-label', 'Previous match');
  const next = button('icon-btn', '', () => { step(1); input.focus(); });
  next.append(svg('chevron-down'));
  next.title = 'Next ⌘G';
  next.setAttribute('aria-label', 'Next match');
  const close = button('icon-btn', '', () => hide());
  close.append(svg('close'));
  close.title = 'Close Esc';
  close.setAttribute('aria-label', 'Close search');
  bar.append(input, counter, previous, next, close);

  // The highlight's copy of a running step's words is not found twice, and the line over a reply that names who answered
  // is not found, as a message's time is not.
  const INTERFACE = ['message-actions', 'code-head', 'running-line', 'card-actions', 'key-hint', 'shine', 'reply-head'];
  const INLINE = new Set(['A', 'ABBR', 'B', 'CODE', 'DEL', 'EM', 'I', 'KBD', 'MARK', 'S', 'SMALL', 'SPAN', 'STRONG', 'SUB', 'SUP', 'U']);
  const canPaint = typeof Highlight === 'function' && typeof CSS !== 'undefined' && Boolean(CSS.highlights);
  const every = canPaint ? new Highlight() : null;
  const current = canPaint ? new Highlight() : null;
  if (current) current.priority = 1;
  let ranges = [];
  let at = -1;
  let generation = 0;
  let searchedEarlier = null;

  const isInterface = node => node.tagName === 'BUTTON' || node.tagName === 'SUMMARY' || INTERFACE.some(name => node.classList.contains(name));
  // Runs of adjacent text nodes, each with its combined text and where every node starts in it.
  function collectRuns() {
    const runs = [];
    let run = null;
    const walk = parent => {
      for (const node of parent.childNodes) {
        if (node.nodeType === Node.TEXT_NODE) {
          if (!run) { run = { nodes: [], text: '' }; runs.push(run); }
          run.nodes.push({ node, start: run.text.length });
          run.text += node.data;
        } else if (node.nodeType === Node.ELEMENT_NODE) {
          const skip = isInterface(node);
          const breaks = skip || !INLINE.has(node.tagName);
          if (breaks) run = null;
          if (!skip) walk(node);
          if (breaks) run = null;
        }
      }
    };
    walk(view.log);
    return runs;
  }
  function locate(run, offset, isEnd) {
    let index = 0;
    while (index < run.nodes.length - 1) {
      const nextNode = run.nodes[index + 1];
      const node = run.nodes[index];
      if (isEnd ? node.start + node.node.data.length >= offset : nextNode.start > offset) break;
      index += 1;
    }
    return [run.nodes[index].node, offset - run.nodes[index].start];
  }
  function findRanges(query) {
    const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
    const found = [];
    for (const run of collectRuns()) {
      for (const match of run.text.matchAll(pattern)) {
        const range = document.createRange();
        range.setStart(...locate(run, match.index, false));
        range.setEnd(...locate(run, match.index + match[0].length, true));
        found.push(range);
      }
    }
    return found;
  }
  // A match inside something folded is shown by opening what holds it: a fold, a group, a step's output.
  function reveal(range) {
    // A jump to a match is the user's own move: the place a chat was opened at is no longer held (`findActive`).
    view.navigate?.();
    for (let node = range.startContainer.parentNode; node && node !== view.log; node = node.parentNode) {
      if (node.tagName === 'DETAILS' && !node.open) node.open = true;
      if (node.hidden) node.hidden = false;
    }
    // Walk scrollable ancestors from innermost to `view.scroller`, centering vertically and horizontally through any
    // nested scrollports (code blocks, wide tables, bounded tool output) as well as the main conversation scroller.
    const start = range.startContainer.nodeType === Node.ELEMENT_NODE ? range.startContainer : range.startContainer.parentElement;
    for (let node = start; node; node = node.parentElement) {
      const style = getComputedStyle(node);
      const canY = (node === view.scroller || /auto|scroll/.test(style.overflowY)) && node.scrollHeight > node.clientHeight + 1;
      const canX = (node === view.scroller || /auto|scroll/.test(style.overflowX)) && node.scrollWidth > node.clientWidth + 1;
      if (canY || canX) {
        const box = range.getClientRects()[0] || range.getBoundingClientRect();
        const frame = node.getBoundingClientRect();
        if (canY) {
          const top = frame.top + node.clientTop;
          const bottom = top + node.clientHeight;
          if (box.top < top || box.bottom > bottom) node.scrollTop += box.top - top - (node.clientHeight - box.height) / 2;
        }
        if (canX) {
          const left = frame.left + node.clientLeft;
          const right = left + node.clientWidth;
          if (box.left < left || box.right > right) node.scrollLeft += box.left - left - (node.clientWidth - box.width) / 2;
        }
      }
      if (node === view.scroller) break;
    }
  }
  function nearestToView() {
    const top = view.scroller.getBoundingClientRect().top;
    const index = ranges.findIndex(range => range.getBoundingClientRect().bottom >= top);
    return index < 0 ? ranges.length - 1 : index;
  }
  function select(index, scroll = true) {
    at = index;
    if (current) { current.clear(); if (ranges[at]) current.add(ranges[at]); }
    counter.textContent = ranges.length ? `${at + 1} of ${ranges.length}` : input.value.trim() ? 'No results' : '';
    previous.disabled = !ranges.length;
    next.disabled = !ranges.length;
    if (scroll && ranges[at]) reveal(ranges[at]);
  }
  const paint = () => { if (every) { every.clear(); for (const range of ranges) every.add(range); } };
  // Earlier records load until a match appears above the ones found; the nearest of those is selected.
  async function searchUnloaded(query, mine) {
    const had = ranges.length;
    while (mine === generation && view.hasEarlier()) {
      if (!(await view.loadEarlier()) || mine !== generation) return false;
      view.render();
      ranges = findRanges(query);
      paint();
      if (ranges.length > had) { select(ranges.length - had - 1); return true; }
    }
    return false;
  }
  function run(keep = false) {
    const before = at;
    const query = input.value.trim();
    if (query !== searchedEarlier) searchedEarlier = null;
    ranges = query ? findRanges(query) : [];
    paint();
    if (keep && before >= 0) select(Math.min(before, ranges.length - 1), false);
    else select(ranges.length ? nearestToView() : -1, !keep);
    if (query && !ranges.length && view.hasEarlier() && searchedEarlier !== query) {
      searchedEarlier = query;
      searchUnloaded(query, ++generation);
    }
  }
  async function step(direction) {
    if (bar.hidden) { open(); return; }
    if (!ranges.length) return;
    if (direction < 0 && at === 0 && view.hasEarlier() && (await searchUnloaded(input.value.trim(), ++generation))) return;
    select((at + direction + ranges.length) % ranges.length);
  }
  function open() {
    const opening = bar.hidden;
    bar.hidden = false;
    input.focus();
    input.select();
    if (!opening) return;
    if (canPaint) { CSS.highlights.set(allName, every); CSS.highlights.set(currentName, current); }
    run();
  }
  function hide(focusComposer = true) {
    if (bar.hidden) return;
    bar.hidden = true;
    ranges = [];
    at = -1;
    searchedEarlier = null;
    generation += 1;
    counter.textContent = '';
    if (canPaint) { CSS.highlights.delete(allName); CSS.highlights.delete(currentName); every.clear(); current.clear(); }
    if (focusComposer) view.composer.focus();
  }
  input.addEventListener('input', () => run());
  input.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if (event.key === 'Escape') { event.preventDefault(); hide(); }
    else if (event.key === 'Enter') { event.preventDefault(); step(event.shiftKey ? -1 : 1); }
  });
  // A redraw of the conversation detaches the old ranges, so an open search runs again, keeping its place.
  const refresh = () => { if (!bar.hidden) run(true); };
  return { bar, open, step, close: hide, isOpen: () => !bar.hidden, refresh };
}
