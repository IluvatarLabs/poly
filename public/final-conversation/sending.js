// Pending-send bubble rendering, host-status labeling, and durable in-flight draft helpers shared by
// `composer.js` and `conversation.js` (and indirectly by `side.js` via `turns.sendingNode`).

export function keptForm(item) {
  const of = item.of ? { of: item.of } : {};
  if (item.file && item.savedFor) return { name: item.name, file: item.file, chat: item.savedFor, ...of };
  if (item.path) return { name: item.name, path: item.path, ...of };
  if (typeof item.url === 'string' && item.url.startsWith('data:')) return { name: item.name, type: item.type || '', url: item.url, ...of };
  return null;
}

export function stripPrefix(list, count) {
  const rows = Array.isArray(list) ? list : [];
  return count > 0 ? rows.slice(count) : rows;
}

export function stripDraftText(store, head) {
  const kept = String(store.get(head.key, '') || '');
  return kept.startsWith(head.text) ? kept.slice(head.text.length).replace(/^\n/, '') : kept;
}

export function stripFlightDraft(store, head) {
  store.set(head.key, stripDraftText(store, head));
  store.set(`${head.key}:texts`, stripPrefix(store.get(`${head.key}:texts`, []), head.items?.length || 0));
  const images = stripPrefix(store.get(`${head.key}:images`, []), head.images?.length || 0);
  store.set(`${head.key}:images`, images.length ? images : undefined);
}

export function restoreFlightImages(store, head, images) {
  const tail = stripPrefix(store.get(`${head.key}:images`, []), head.images?.length || 0);
  const next = [...images.map(keptForm).filter(Boolean), ...tail];
  store.set(`${head.key}:images`, next.length ? next : undefined);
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
