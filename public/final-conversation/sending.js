// What is sent from a box: its saved draft and the message on its way at the draft's head (`createDraft`), the same for the
// chat's box (`composer.js`) and a side chat's (`side.js`); messages given to a running turn; and how one on its way is drawn.

export function keptForm(item) {
  const of = item.of ? { of: item.of } : {};
  if (item.file && item.savedFor) return { name: item.name, file: item.file, chat: item.savedFor, ...of };
  if (item.path) return { name: item.name, path: item.path, ...of };
  if (typeof item.url === 'string' && item.url.startsWith('data:')) return { name: item.name, type: item.type || '', url: item.url, ...of };
  return null;
}

// Pending mid-turn steers kept alongside drafts (`waiting:<chatId>`) until their record arrives or their turn ends.
export function keptSteersOf(store, chatId) {
  const list = store.get(`waiting:${chatId}`, []);
  return Array.isArray(list) ? list.filter(entry => typeof entry?.text === 'string' && entry.text && typeof entry.id === 'string' && entry.id) : [];
}
export function setKeptSteers(store, chatId, list) {
  store.set(`waiting:${chatId}`, list.length ? list : undefined);
}
export function keepSteer(store, chatId, entry) {
  if (!chatId || !entry?.id || !entry?.text) return;
  setKeptSteers(store, chatId, [...keptSteersOf(store, chatId), entry]);
}

// Taken by a turn or by the running turn, sent or from the queue (`follow-up:<id>`), or waiting in the queue.
export function isUnsentDelivered(unsent, records, queue = []) {
  if (!unsent?.id) return false;
  const ids = [unsent.id, `follow-up:${unsent.id}`];
  return queue.some(item => item.id === unsent.id)
    || (Array.isArray(records) ? records : []).some(record => (record.type === 'turn' || record.type === 'message') && ids.includes(record.requestId));
}

export const joined = (head, rest) => [head, rest].filter(Boolean).join('\n');
const pasted = items => items.filter(item => typeof item.text === 'string');
const pictures = items => items.filter(item => typeof item.text !== 'string');
const after = (list, count) => (Array.isArray(list) ? list : []).slice(count);
// The messages on their way, by the draft they stand at the head of, and the boxes open now: one page's, so that a box
// closed, left for another chat or opened again meanwhile loses nothing and doubles nothing.
const flights = new Map();
const boxes = new Set();
// A box's draft, kept as it changes: its words under `key()` (null: none kept), its pasted texts and files under `:texts`,
// its pictures under `:images`. A message sent leaves the box at once (`takeOff`) and stands at the draft's head until the
// engine has it (`landed`) or it comes back (`giveBack`), ahead of what was typed since. `unsent`: one whose answer was not
// heard, by its id and its words, and by that id on its attachments (`of`), kept under `:unsent`: sent again as it is, it
// goes under that id, so that its agent gets it once; changed, it is a new one; found in the chat, it leaves the box.
// The box: `text()`, `items()`, `set(text, items)`, `restore(text, items)` (ahead of what it holds), `records()`, `followUps()`,
// and `done(answer, error)`, told when the message on its way from its chat has its answer, whichever box sent it.
export function createDraft({ store, key, text, items, set, restore, records, followUps, done = () => {} }) {
  let unsent = null;
  const write = (at, words, texts, images) => {
    store.set(at, words || undefined);
    store.set(`${at}:texts`, texts.length ? texts : undefined);
    store.set(`${at}:images`, images.length ? images : undefined);
  };
  const keptPictures = list => pictures(list).filter(item => !item.refused).map(keptForm).filter(Boolean);
  const shownBy = at => (boxes.has(self) && key() === at ? self : [...boxes].find(box => box.key() === at) || null);
  const typedSince = () => {
    if (!unsent || (!unsent.text && !items().some(item => item.of === unsent.id))) return null;
    const head = unsent.text && `${unsent.text}\n`;
    return text() === unsent.text ? '' : text().startsWith(head) ? text().slice(head.length) : null;
  };
  // What the store holds of a draft beside the message on its way.
  const beside = (at, head) => {
    const words = String(store.get(at, '') || '');
    return [head && words.startsWith(head.text) ? words.slice(head.text.length).replace(/^\n/, '') : words,
      after(store.get(`${at}:texts`, []), head?.items.length || 0).filter(item => typeof item?.text === 'string'), after(store.get(`${at}:images`, []), head?.images.length || 0)];
  };
  const self = {
    key, write, restore, done,
    flight: () => flights.get(key()) || null,
    hear(kept) { unsent = kept; },
    save() {
      const at = boxes.has(self) ? key() : null, head = at && flights.get(at);
      if (at) write(at, head ? joined(head.text, text()) : text(), [...(head?.items || []), ...pasted(items())], [...(head?.images || []), ...keptPictures(items())]);
    },
    // What the box opens with: its draft, without a message still on its way. The pictures are as kept (`draftImages`).
    open() {
      const at = key(), head = flights.get(at);
      unsent = head ? null : store.get(`${at}:unsent`, null);
      const [words, texts, images] = beside(at, head);
      return { text: words, texts, images };
    },
    id: () => (unsent && text() === unsent.text && items().every(item => item.of === unsent.id) ? unsent.id : null),
    takeOff(id = undefined, at = key()) {
      for (const item of items()) item.of = id;
      const head = { key: at, id, again: Boolean(id) && unsent?.id === id, text: text(), items: pasted(items()), images: keptPictures(items()) };
      flights.set(at, head);
      unsent = null;
      store.set(`${at}:unsent`, id ? { id, text: head.text } : undefined);
      set('', []);
      self.save();
      return head;
    },
    // The engine took it: its log, its follow-ups or, for a message given to the running turn, `waiting:` hold it now.
    landed(head, answer = null) {
      if (!head) return;
      if (flights.get(head.key) === head) flights.delete(head.key);
      store.set(`${head.key}:unsent`, undefined);
      const box = shownBy(head.key);
      if (box) { box.save(); box.done(answer); } else write(head.key, ...beside(head.key, head));
    },
    // The new chat its first message began is made: the message waits in that chat's draft, where a reload finds it, and New
    // chat's box is free. What was typed since goes with it, unless New chat's box is on screen again.
    carry(head, to) {
      const from = head.key;
      const kept = [store.get(from, '') || '', store.get(`${from}:texts`, []) || [], store.get(`${from}:images`, []) || []];
      if (flights.get(from) === head) flights.delete(from);
      flights.set(to, head);
      head.key = to;
      store.set(`${to}:unsent`, store.get(`${from}:unsent`, null) || undefined);
      store.set(`${from}:unsent`, undefined);
      if (key() === from) { self.save(); write(to, head.text, head.items, head.images); return; }
      write(from, '', [], []);
      if (key() === to) self.save(); else write(to, ...kept);
    },
    // Refused, cancelled, or lost: back as it was typed, ahead of what was typed since. With no answer heard, now or the time
    // before where its machine was then not there to ask, the agent may have it (`unsent`).
    giveBack(head, sent, error = null) {
      if (!head) return;
      const lost = error && error.code !== 'cancelled' && (error.code === 'uncertain' || !(error.status > 0) || (head.again && error.code === 'unavailable'));
      if (flights.get(head.key) === head) flights.delete(head.key);
      const kept = lost && head.id ? { id: head.id, text: head.text } : null;
      const images = pictures(sent || []).filter(item => !item.refused);
      const box = shownBy(head.key);
      if (box) { box.restore(head.text, [...head.items, ...images]); box.hear(kept); }
      else {
        const [words, texts, since] = beside(head.key, head);
        write(head.key, joined(head.text, words), [...head.items, ...texts], [...keptPictures(images), ...since]);
      }
      store.set(`${head.key}:unsent`, kept || undefined);
      box?.done(null, error);
    },
    renew() { if (unsent) { unsent = null; store.set(`${key()}:unsent`, undefined); } },
    edited() { if (typedSince() === null) self.renew(); self.save(); },
    // It was taken after all: it leaves the box, and what was typed or added after it stays. Known only by its id, so that
    // the same words typed again are never dropped. Answers whether it was so.
    dropSent() {
      if (!isUnsentDelivered(unsent, records(), followUps())) return false;
      const { id } = unsent, rest = typedSince();
      self.renew();
      if (rest !== null) set(rest, items().filter(item => item.of !== id));
      self.save();
      return true;
    },
    close() { boxes.delete(self); },
  };
  boxes.add(self);
  return self;
}

export function connectionForSending(sending, connections) {
  const id = sending?.connection;
  if (!id || !Array.isArray(connections)) return null;
  return connections.find(item => item?.id === id) || null;
}

export function sendingStatusLabel(sending, connections) {
  if (sending?.cancelling) return 'Cancelling…';
  if (sending?.taken) return 'Saving…';
  const conn = connectionForSending(sending, connections);
  if (conn && (conn.silent || conn.state === 'reconnecting')) return `Waiting for ${conn.name || conn.id}…`;
  return 'Sending…';
}

export function sendingSignature(sending, connections) {
  if (!sending) return '';
  const conn = connectionForSending(sending, connections);
  const host = conn ? `${conn.name || conn.id}:${conn.state || ''}:${Boolean(conn.silent)}` : '';
  return `${sending.text || ''}:${sending.images?.length || 0}:${Boolean(sending.taken)}:${Boolean(sending.cancelling)}:${host}`;
}

export function buildSendingNode({ sending, connections, messageNode, make, button }) {
  const node = messageNode({ id: 'sending', role: 'user', text: sending.text || '', at: null });
  node.classList.add('sending');
  if (sending.taken) node.classList.add('sending-saving');
  const actions = node.querySelector('.message-actions');
  const imageCount = Array.isArray(sending.images) ? sending.images.length : 0;
  if (imageCount > 0) {
    let bubble = node.querySelector(':scope > .message-bubble');
    if (!bubble) {
      bubble = make('div', 'message-bubble');
      node.insertBefore(bubble, actions);
    }
    const pill = make('span', 'sending-attachments', `${imageCount} ${imageCount === 1 ? 'image' : 'images'}`);
    const names = sending.images.filter(Boolean).join(', ');
    if (names) pill.title = names;
    bubble.append(pill);
  }
  const label = make('span', 'sending-label');
  const spin = make('span', 'spinner');
  spin.setAttribute('aria-hidden', 'true');
  label.append(spin, document.createTextNode(sendingStatusLabel(sending, connections)));
  const cancel = !sending.taken && typeof sending.cancel === 'function' && !sending.cancelling
    ? button('link-btn sending-cancel', 'Cancel', () => sending.cancel())
    : null;
  if (cancel) cancel.title = 'Cancel sending (Esc)';
  actions.replaceChildren(label, ...(cancel ? [cancel] : []));
  return node;
}
