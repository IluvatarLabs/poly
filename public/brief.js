// The Brief tab of the right panel: previews what a send to the next message's agent would carry (`GET /api/chats/:id/brief`,
// `previewBrief`): one sentence summarizing the session and switch note (with the session reason in its tooltip), then
// the note itself with its size and Copy button. Clicking a switch divider in the conversation shows the brief that turn
// actually carried (from the log's `brief` record). Each heading displays the target agent's logo mark.
// The next note can be edited in place before sending (`POST /api/chats/:id/brief` `{ agent, text }`; Reset restores the
// generated note), and per-chat user notes (`/api/chats/:id/notes`) are included in every switch note. A message sent
// while the target agent's turn is already running joins that turn without sending a switch note.
const WHY = { 'no-session': 'no session in this chat yet', 'same-agent': 'it ran the last turn', return: 'it worked in this chat before', provider: 'it runs on another provider now', account: 'the account changed', 'no-resume': 'it cannot resume its earlier session', 'own-settings': 'back to its own settings' };
const NOTE = { none: '; nothing is added.', delta: ' and is told what it missed.', full: ' and is told the whole chat.' };
const size = text => `${Math.max(0.1, new TextEncoder().encode(text).length / 1024).toFixed(1)} KB`;

export function createBrief(view) {
  const { poly, make, button, enc } = view;
  let element = null;
  let turnShown = null;
  let preview = null;
  let failure = '';
  let key = null;
  let ticket = 0;
  let front = false;

  // Copy as the page's icon, its outcome said by the announcer.
  function copy(text) {
    const control = button('icon-btn', '', async () => {
      try { await navigator.clipboard.writeText(typeof text === 'function' ? text() : text); } catch { view.announce('Copy failed'); return; }
      view.announce('Copied');
      control.replaceChildren(poly.ui.icon('check'));
      setTimeout(() => control.replaceChildren(poly.ui.icon('copy')), 1500);
    });
    control.type = 'button';
    control.title = 'Copy';
    control.setAttribute('aria-label', 'Copy');
    control.append(poly.ui.icon('copy'));
    return control;
  }
  // Render the note as readable text under section headings rather than raw XML tags; falls back to raw text if the
  // structured parse does not round-trip identically.
  function note(text) {
    const meta = make('div', 'brief-meta');
    meta.append(make('span', '', size(text)), copy(text));
    const read = readNote(text);
    return [meta, read ? noteView(read, null) : make('pre', 'brief-note', text)];
  }
  // The parts drawn under their headings: each body a paragraph, or, with `edit` (called as a field changes), a field
  // that reads as the paragraph does until it is pointed at or typed in.
  function noteView(items, edit) {
    const doc = make('div', 'brief-doc');
    const body = (owner, key, extra = '') => {
      if (!edit) return make('p', `brief-body${extra}`, owner[key]);
      const field = make('textarea', `brief-body brief-field${extra}`);
      field.value = owner[key];
      field.spellcheck = false;
      field.rows = 1;
      field.addEventListener('input', () => { owner[key] = field.value; fitField(field); edit(); });
      field.addEventListener('keydown', event => { if (event.key === 's' && event.metaKey) { event.preventDefault(); edit.save?.(); } });
      field.addEventListener('blur', () => queueMicrotask(update));
      return field;
    };
    for (const item of items) {
      // Where the edited note ends and the note of what happened since begins: a rule between them.
      if (item.apart) { doc.append(make('hr', 'brief-apart')); continue; }
      if (item.text !== undefined) { doc.append(body(item, 'text')); continue; }
      const part = make('section', 'brief-part');
      part.append(make('h4', 'brief-part-title', partTitle(item)));
      if (item.messages) {
        if (item.lead !== null) part.append(body(item, 'lead', ' brief-aside'));
        for (const message of item.messages) {
          const box = make('div', 'brief-message');
          box.append(make('span', 'brief-from', messageTitle(message)), body(message, 'body'));
          part.append(box);
        }
      } else part.append(body(item, 'body'));
      doc.append(part);
    }
    if (edit) refit.observe(doc);
    return doc;
  }
  // ---- The next note, edited before it goes ---------------------------------------------------------------------------
  // Unsaved edits keyed by chat and agent, preserved while the window stays open regardless of navigation so user edits
  // are never dropped silently.
  const drafts = new Map();
  function editor(chatId, agent) {
    const key = `${chatId}:${agent}`;
    const start = drafts.has(key) ? drafts.get(key) : preview.text;
    // The note read into its parts, each edited where it stands; a note that does not read back to itself exactly is
    // edited as written, so that what goes is always what shows.
    const items = readNote(start);
    const field = items ? null : make('textarea', 'input brief-note brief-edit');
    const text = () => (items ? writeNote(items) : field.value);
    if (field) {
      field.value = start;
      field.spellcheck = false;
      field.setAttribute('aria-label', `Next note to ${view.agentName(agent)}`);
    }
    const fit = () => { if (!field) return; field.style.height = 'auto'; field.style.height = `${Math.max(160, field.scrollHeight + 2)}px`; };
    const meta = make('div', 'brief-meta');
    // A saved edit stays in place until a switch sends it or Reset clears it; if turns have elapsed since it was saved,
    // show how long ago beside Reset ("Edited 3 turns ago") from `editTurns`.
    const since = preview.edited ? Number(preview.editTurns) || 0 : 0;
    const editedWords = changed => (changed ? 'Edited' : preview.edited ? (since ? `Edited ${since === 1 ? '1 turn' : `${since} turns`} ago` : 'Edited') : '');
    const facts = make('span', '', size(start));
    const edited = make('span', 'brief-facts', editedWords(false));
    const save = button('btn btn-small', 'Save', () => send(chatId, agent, text()));
    const reset = button('btn btn-small', 'Reset', () => send(chatId, agent, null));
    reset.title = 'The note Poly builds';
    const sync = () => {
      const now = text();
      const changed = now !== preview.text;
      if (changed) drafts.set(key, now); else drafts.delete(key);
      save.disabled = !changed;
      reset.hidden = !preview.edited && !changed;
      facts.textContent = size(now);
      edited.textContent = editedWords(changed);
    };
    // ⌘S saves it, as a file's tab saves.
    const saveNow = () => { if (!save.disabled) save.click(); };
    let shown;
    if (field) {
      field.addEventListener('input', () => { sync(); fit(); });
      field.addEventListener('keydown', event => { if (event.key === 's' && event.metaKey) { event.preventDefault(); saveNow(); } });
      field.addEventListener('blur', () => queueMicrotask(update));
      shown = field;
    } else {
      const edit = () => sync();
      edit.save = saveNow;
      shown = noteView(items, edit);
      shown.setAttribute('aria-label', `Next note to ${view.agentName(agent)}`);
    }
    const tools = make('span', 'brief-tools');
    tools.append(edited, reset, save, copy(text));
    meta.append(facts, tools);
    sync();
    requestAnimationFrame(fit);
    return [meta, shown];
  }
  async function send(chatId, agent, text) {
    try {
      const next = await poly.post(view.chatPath(chatId, 'brief'), { agent, text });
      drafts.delete(`${chatId}:${agent}`);
      if (poly.state.chatId === chatId && next && typeof next === 'object') { preview = next; draw(); }
      else load();
    } catch (error) { view.announce(error.message); poly.ui.toast(error.message, { error: true }); }
  }
  // ---- User notes, kept with the chat ---------------------------------------------------------------------------------
  let notes = { chatId: null, text: '', loaded: false, timer: 0, saving: null };
  async function readNotes(chatId) {
    if (notes.chatId === chatId && notes.loaded) return;
    notes = { chatId, text: typeof preview?.notes === 'string' ? preview.notes : '', loaded: typeof preview?.notes === 'string', timer: 0, saving: null };
    if (notes.loaded) return;
    try {
      const answer = await poly.get(view.chatPath(chatId, 'notes'));
      if (notes.chatId !== chatId) return;
      notes.text = String(answer?.text || '');
      notes.loaded = true;
      if (notes.draft === undefined) draw();
    } catch { /* the field stays empty; a save says why it failed */ }
  }
  // The pins made in Trace View, listed while any stand, Trace View on or off (they go with the next note); none, none.
  // Their words, toasts and sheet (`final-compose/pins.js`) load with the first chat that has pins; drawn once loaded.
  let pinsKit = null;
  let pinsKitLoad = null;
  function pinsPart(chatId) {
    const pins = Array.isArray(view.chat()?.briefPins) ? view.chat().briefPins : Array.isArray(preview?.pins) ? preview.pins : [];
    if (!pins.length) return null;
    if (!pinsKit) {
      pinsKitLoad ||= import('./final-compose/pins.js').then(module => { pinsKit = module; draw(); }, error => { pinsKitLoad = null; view.fail(error); });
      return null;
    }
    const { PIN, pinFrom, unpinWithUndo, loadPinsSheet } = pinsKit;
    loadPinsSheet();
    const part = make('section', 'brief-pins');
    const head = make('div', 'brief-meta');
    const title = make('h4', 'brief-subheading', PIN.head);
    const count = make('span', 'brief-pins-count', PIN.of24(pins.length));
    count.title = PIN.limitsTip;
    head.append(title, count);
    const list = make('ul', 'brief-pins-list');
    for (const pin of pins) {
      const row = make('li', `brief-pin-item${pin.fits === false ? ' is-out' : ''}`);
      // A side chat's pin of its main chat's names a record of that log, not this one: no jump from here.
      const reach = !pin.parent && typeof view.revealMessage === 'function';
      const jump = reach ? button('brief-pin-body', '', () => view.revealMessage(chatId, pin.recordSeq, pin.quote.slice(0, 60))) : make('div', 'brief-pin-body');
      jump.title = reach ? `${PIN.jump}\n\n${pin.quote}` : pin.quote;
      const badge = make('span', 'brief-pin-badge', pinFrom(view, pin));
      const quote = make('span', 'brief-pin-quote', pin.quote.replace(/\s+/g, ' ').trim());
      jump.append(badge, quote);
      if (pin.fits === false) jump.append(make('span', 'pins-out', PIN.wontFitRow));
      const remove = button('icon-btn brief-pin-remove', '', async () => {
        remove.disabled = true;
        if (await unpinWithUndo(view, chatId, pin)) load();
        else remove.disabled = false;
      });
      remove.title = PIN.unpin;
      remove.setAttribute('aria-label', PIN.unpin);
      remove.append(poly.ui.icon('close'));
      row.append(jump);
      if (!view.chat()?.archived) row.append(remove);
      list.append(row);
    }
    part.append(head, list);
    return part;
  }
  function notesPart(chatId) {
    const part = make('section', 'brief-notes');
    const title = make('h4', 'brief-subheading', 'Your notes');
    const status = make('span', 'brief-meta-words');
    const field = make('textarea', 'input brief-notes-field');
    field.value = notes.chatId === chatId ? notes.draft ?? notes.text : '';
    field.placeholder = 'What every agent this chat switches to should know';
    field.setAttribute('aria-label', 'Your notes');
    const fit = () => { field.style.height = 'auto'; field.style.height = `${Math.max(88, field.scrollHeight + 2)}px`; };
    const store = async () => {
      clearTimeout(notes.timer);
      const text = field.value;
      if (text === notes.text) return;
      try {
        await poly.post(view.chatPath(chatId, 'notes'), { text });
        if (notes.chatId === chatId) { notes.text = text; if (notes.draft === text) notes.draft = undefined; }
        status.textContent = 'Saved';
      } catch (error) { status.textContent = error.message; }
    };
    field.addEventListener('input', () => { notes.draft = field.value; fit(); status.textContent = ''; clearTimeout(notes.timer); notes.timer = setTimeout(store, 800); });
    field.addEventListener('blur', () => { store(); queueMicrotask(update); });
    const head = make('div', 'brief-meta');
    head.append(title, status);
    part.append(head, field);
    requestAnimationFrame(fit);
    return part;
  }
  // "Next message to Claude", showing the agent's logo mark (`marks.js` `agentMark`) before its name.
  let marks = null;
  function heading(words, agent) {
    const node = make('h3', 'brief-heading');
    const mark = make('span', `agent-mark agent-${String(agent || '').replace(/[^\w-]/g, '')} wb-mark`);
    // Keep a space on each side of the logo so it reads cleanly inline (e.g. "to <logo> Claude").
    node.append(`${words} `, mark, ` ${view.agentName(agent)}`);
    (marks ||= import('./marks.js').catch(() => null)).then(module => {
      const drawn = module?.agentMark?.(agent);
      if (drawn && mark.parentNode) mark.replaceWith(drawn);
    });
    return node;
  }
  const sentenceOf = (next, agent) => `${view.agentName(agent)} ${next?.session === 'resume' ? 'resumes its own session' : 'starts a new session'}${NOTE[next?.brief] || '.'}`;
  function draw() {
    if (!element) return;
    const agent = view.composer.selection().agent;
    if (turnShown) {
      const ticketForTurn = ++ticket;
      const turn = turnShown;
      element.replaceChildren();
      view.turnRecords(poly.state.chatId, turn, 'briefs').then(({ rows: records }) => {
        if (ticketForTurn !== ticket || turnShown !== turn || !element) return;
        const header = records.find(record => record.type === 'turn');
        // A remote-control turn can carry both a startup note and a later addendum.
        const sent = records.filter(record => record.type === 'brief');
        element.replaceChildren(heading('Sent to', header?.agent || agent), ...(sent.length ? sent.flatMap(record => note(record.text)) : [make('p', 'brief-sentence', 'Nothing was added.')]));
      }, error => {
        if (ticketForTurn === ticket && turnShown === turn && element) element.replaceChildren(make('p', 'brief-sentence', error.message));
      });
      return;
    }
    // Not under the person's hands: a field being typed in is drawn again once it is left (`update` on its blur).
    if (element.contains(document.activeElement) && document.activeElement.matches('textarea')) { key = null; return; }
    const head = heading('Next message to', agent);
    const chatId = poly.state.chatId;
    const pinned = chatId ? pinsPart(chatId) : null;
    const mine = chatId ? [...(pinned ? [pinned] : []), notesPart(chatId)] : [];
    if (chatId) readNotes(chatId);
    const show = (...nodes) => { element.replaceChildren(head, ...nodes, ...mine); landOnPins(pinned); };
    // A message sent while its agent's turn runs goes into that turn (a steer, or the queue after it): no note goes.
    const chat = view.chat();
    if (chat?.status === 'running' && chat.turn?.agent === agent) {
      show(make('p', 'brief-sentence', `${view.agentName(agent)} takes it in its running turn; nothing is added.`));
      return;
    }
    if (!started()) { show(make('p', 'brief-sentence', 'A new chat sends no brief.')); return; }
    if (failure || !preview) { show(make('p', 'brief-sentence', failure)); return; }
    const sentence = make('p', 'brief-sentence', sentenceOf(preview, agent));
    sentence.title = WHY[preview.why] || preview.why;
    show(sentence, ...(preview.brief !== 'none' && typeof preview.text === 'string' ? editor(chatId, agent) : []));
  }
  // Opened at its pins (Trace View's count, the pins list's and toasts' Open Brief): scrolled to them once they are drawn.
  let toPins = false;
  function landOnPins(pinned) {
    if (!toPins) return;
    if (!pinned) {
      // None to land on (their words still loading draws again).
      if (!pinsKitLoad || pinsKit) toPins = false;
      return;
    }
    toPins = false;
    // A frame later than the note's fields take their heights (`refit`, on the frame they are drawn), which moves the pins.
    requestAnimationFrame(() => requestAnimationFrame(() => { if (pinned.isConnected) pinned.scrollIntoView({ block: 'start' }); }));
  }
  // Fetch only while the tab is visible, since previewing a brief inspects Git: refresh when brought to front, when a
  // turn starts or ends, when switching chats, or when selecting another agent while visible.
  // A pin's change changes the note (`<pinned-context>`): read again then. A chat without pins keys as before Trace View.
  const pinKey = () => (view.chat()?.briefPins || []).map(pin => `:${pin.id}`).join('');
  const keyNow = () => `${poly.state.chatId}:${view.chat()?.last?.turn || ''}:${view.chat()?.status || ''}:${view.composer.selection().agent}${pinKey()}`;
  // A chat with no messages yet sends no brief, even if the chat record already exists (e.g. created by a terminal).
  const started = () => Boolean(poly.state.chatId) && (Boolean(view.chat()?.last) || view.chat()?.status === 'running'
    || (poly.state.records || []).some(record => record.type === 'turn'));
  async function load() {
    key = keyNow();
    const mine = ++ticket;
    const chatId = poly.state.chatId;
    const agent = view.composer.selection().agent;
    preview = null;
    failure = '';
    if (!chatId || !started()) { draw(); return; }
    try {
      const next = await poly.get(`${view.chatPath(chatId, 'brief')}?agent=${enc(agent)}`);
      if (mine === ticket) preview = next;
    } catch (error) {
      if (mine === ticket) failure = error.message;
    }
    if (mine === ticket) draw();
  }
  // Ordered right after Changes and before Checks and Ports so the switch brief stays immediately accessible even when a
  // narrow panel overflows secondary tabs into More.
  poly.panels.right.add({
    id: 'brief', title: 'Brief', order: 45,
    mount(node) {
      element = node;
      element.classList.add('brief-tab');
      // In front is shown: the tab's own body on screen, as the browser reports it.
      const seen = new IntersectionObserver(entries => {
        front = entries[entries.length - 1].isIntersecting;
        if (front) update();
      });
      seen.observe(element);
      if (turnShown) draw();
      return () => { seen.disconnect(); front = false; element = null; };
    },
  });
  function update() {
    if (!element || !front) return;
    // Not under the person's hands: a field being typed in is drawn again once it is left.
    if (element.contains(document.activeElement) && document.activeElement.matches('textarea')) return;
    const now = keyNow();
    if (now === key) return;
    turnShown = null;
    load();
  }
  function showTurn(turnId) {
    turnShown = turnId;
    key = keyNow();
    poly.panels.right.open('brief');
    draw();
  }
  function route() { turnShown = null; preview = null; key = null; toPins = false; }
  // Opens the Brief tab on the next note (the status bar's context item, `status-bar.js` `openBrief`), read again even
  // where the tab already shows an earlier switch's note (`showTurn` keyed it as current); `{ pins: true }` (Trace View's
  // count, Open Brief in the pins list and toasts) lands on the pinned section.
  Object.assign(poly.brief, {
    open({ pins = false } = {}) { turnShown = null; key = null; toPins = Boolean(pins); poly.panels.right.open('brief'); update(); },
  });
  return { update, route, showTurn };
}

// ---- The note read back into its parts (src/brief.ts `part`: `<tag attrs>`, a line break, the body, a line break,
// `</tag>`; the parts and the opening's words apart by a blank line; the conversation's messages one under another) ---
const OPEN = /^<([a-z][a-z-]*)((?: [a-z-]+="[^"]*")*)>\n/;
const NOTE_HEAD = '<poly-note>\n', NOTE_TAIL = '\n</poly-note>';
// An edited note is sent followed by an addendum covering what happened since it was saved (`noteText`): two notes
// separated by a blank line.
const NOTES_APART = `${NOTE_TAIL}\n\n${NOTE_HEAD}`;
// [{ text }, or { open, name, body }, or for the conversation { open, name, lead, messages: [{ open, attrs, body }] }, or
// { apart } where one note ends and the next begins], or null where the text is not a note, or does not read back to
// itself exactly.
function readNote(text) {
  if (typeof text !== 'string' || !text.startsWith(NOTE_HEAD) || !text.endsWith(NOTE_TAIL)) return null;
  const inner = text.slice(NOTE_HEAD.length, -NOTE_TAIL.length);
  const items = [];
  const ends = at => at === inner.length || inner.startsWith('\n\n', at) || inner.startsWith(NOTES_APART, at);
  for (let at = 0; at < inner.length;) {
    const open = OPEN.exec(inner.slice(at));
    if (open) {
      const close = `\n</${open[1]}>`;
      let end = inner.indexOf(close, at + open[0].length);
      while (end >= 0 && !ends(end + close.length)) end = inner.indexOf(close, end + 1);
      if (end < 0) return null;
      const item = { open: open[0].slice(1, -2), name: open[1], attrs: attrsOf(open[2]), body: inner.slice(at + open[0].length, end) };
      if (item.name === 'conversation') Object.assign(item, messagesOf(item.body));
      items.push(item);
      at = end + close.length;
      if (inner.startsWith(NOTES_APART, at)) { items.push({ apart: true }); at += NOTES_APART.length; } else at += 2;
    } else {
      let next = at;
      do { next = inner.indexOf('\n\n', next + 1); } while (next >= 0 && !OPEN.test(inner.slice(next + 2)));
      items.push({ text: inner.slice(at, next < 0 ? inner.length : next) });
      at = next < 0 ? inner.length : next + 2;
    }
  }
  return writeNote(items) === text ? items : null;
}
function messagesOf(body) {
  const lead = body.startsWith('(') && body.includes('\n<message ') ? body.slice(0, body.indexOf('\n<message ')) : null;
  const messages = [];
  let at = lead === null ? 0 : lead.length + 1;
  while (at < body.length) {
    const open = OPEN.exec(body.slice(at));
    if (!open || open[1] !== 'message') return { lead: null, messages: null };
    const close = '\n</message>';
    let end = body.indexOf(close, at + open[0].length);
    while (end >= 0 && end + close.length !== body.length && !body.startsWith('\n<message ', end + close.length)) end = body.indexOf(close, end + 1);
    if (end < 0) return { lead: null, messages: null };
    messages.push({ open: open[0].slice(1, -2), attrs: attrsOf(open[2]), body: body.slice(at + open[0].length, end) });
    at = end + close.length + 1;
  }
  return { lead, messages };
}
const attrsOf = words => Object.fromEntries([...String(words || '').matchAll(/ ([a-z-]+)="([^"]*)"/g)].map(match => [match[1], match[2]]));
function writeNote(items) {
  const tagged = (open, body) => `<${open}>\n${body}\n</${open.split(' ')[0]}>`;
  const written = item => {
    if (item.text !== undefined) return item.text;
    if (!item.messages) return tagged(item.open, item.body);
    const messages = item.messages.map(message => tagged(message.open, message.body)).join('\n');
    return tagged(item.open, item.lead === null ? messages : `${item.lead}\n${messages}`);
  };
  let out = NOTE_HEAD;
  let first = true;
  for (const item of items) {
    if (item.apart) { out += NOTES_APART; first = true; continue; }
    out += `${first ? '' : '\n\n'}${written(item)}`;
    first = false;
  }
  return `${out}${NOTE_TAIL}`;
}
// Each part by what it holds, in words; a part this page does not know by its tag, its dashes read as spaces.
const TITLES = { 'owner-notes': 'Your notes', 'pinned-context': 'Pinned for agent switch', conversation: 'The conversation', 'work-done': 'Work done', 'unfinished-task': 'The unfinished task',
  'files-the-request-names': 'Files the request names', 'workspace-now': 'The folder now', 'full-record': 'The whole record' };
function partTitle(item) {
  const title = TITLES[item.name] || item.name.replace(/-/g, ' ').replace(/^./, letter => letter.toUpperCase());
  return item.attrs.on ? `${title} on ${item.attrs.on}` : title;
}
const messageTitle = message => [message.attrs.from || 'Message', message.attrs.matched ? `matched ${message.attrs.matched}` : null].filter(Boolean).join(' · ');
// One pass of reads then one of writes, so that a long note's fields are sized with one layout.
function fitField(field) { field.style.height = 'auto'; field.style.height = `${field.scrollHeight + 2}px`; }
function fitFields(root) {
  const fields = [...root.querySelectorAll('.brief-field')];
  for (const field of fields) field.style.height = 'auto';
  const heights = fields.map(field => field.scrollHeight + 2);
  fields.forEach((field, index) => { field.style.height = `${heights[index]}px`; });
}
// The note's fields are sized as it is drawn and again whenever its width changes (the panel's divider, the window, the
// sidebar giving way to the panel), since a field shows no more lines than its height and hides the rest.
const fittedWidth = new WeakMap();
const refit = new ResizeObserver(entries => {
  for (const { target, contentRect } of entries) {
    if (!target.isConnected) { refit.unobserve(target); continue; }
    if (fittedWidth.get(target) === contentRect.width) continue;
    fittedWidth.set(target, contentRect.width);
    fitFields(target);
  }
});
