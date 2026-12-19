// Rewind, undo and redo, with a timeline, loaded on first use. Mirrors Claude Code's `/rewind`: pick a message, then
// "Restore code and conversation", "Restore conversation", or "Restore code", restoring the chat's files and/or
// conversation to before that message (putting the message back in the composer when rewinding conversation).
// Nothing is written until the file-by-file preview is confirmed, and the last rewind can be undone (Redo) until the
// next message. Backed by the engine (`GET …/checkpoints`, `POST …/rewind`, `POST …/rewind-undo`; `src/contract.ts`
// `Checkpoint`, `RewindPreview`, `RewindAnswer`, `Rewound`).
import { shell } from '../core.js';

const ACTION = { restore: 'Restore', remove: 'Remove', recreate: 'Bring back' };
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
// Preview file path relative to the chat's folder (full path if outside), truncated from the left so the filename
// remains visible, matching the Changes pane (`final-review/pane.js`, `wb-path`).
function pathNode(view, path) {
  const root = String(view.folder() || '').replace(/\/+$/, '');
  const shown = root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
  const node = view.make('span', 'rewind-path');
  const cut = shown.lastIndexOf('/');
  if (cut > 0) node.append(view.make('span', 'rewind-dir', `\u200e${shown.slice(0, cut + 1)}\u200e`));
  node.append(view.make('span', 'rewind-name', shown.slice(cut + 1)));
  node.title = path;
  return node;
}

async function checkpoints(view, chatId) {
  const list = await view.poly.get(view.chatPath(chatId, 'checkpoints'));
  return Array.isArray(list) ? list : [];
}

// The three choices of Claude Code's `/rewind`, each where the engine says it can be done for this message.
function choices(point) {
  return [
    { label: 'Restore code and conversation', code: true, conversation: true, ok: point.code && point.conversation },
    { label: 'Restore conversation', code: false, conversation: true, ok: point.conversation },
    { label: 'Restore code', code: true, conversation: false, ok: point.code },
  ];
}

// The preview, then the rewind: the files that change, each with what happens to it, and how many messages leave the
// conversation; Rewind does it.
async function confirm(view, chatId, point, choice) {
  const { poly, make } = view;
  const ask = { turn: point.turn, code: choice.code, conversation: choice.conversation };
  let preview;
  try { preview = await poly.post(view.chatPath(chatId, 'rewind'), { ...ask, preview: true }); }
  catch (error) { view.fail(error); return; }
  const files = Array.isArray(preview?.files) ? preview.files : [];
  const body = [];
  if (choice.conversation) {
    // Every message sent from this one on, notes sent while the agent worked among them (`messagesIn`), and every reply.
    const messages = Number(preview?.messages) || 0;
    const leave = messages > 1 ? `This message, the ${plural(messages - 1, 'message')} sent after it, and every reply leave` : 'This message and every reply after it leave';
    body.push(make('p', 'dialog-body', `${leave} the conversation, and “${point.text}” goes back in the message box.`));
  }
  if (choice.code) {
    // Claude Code's own refusal for a session's files, in its words; the rest goes back without them.
    for (const words of Array.isArray(preview?.refused) ? preview.refused : []) body.push(make('p', 'dialog-body', `Claude Code won’t restore its files from before this message: ${words}`));
    if (!files.length) body.push(make('p', 'dialog-body', 'No files changed since this message.'));
    else {
      const list = make('ul', 'rewind-files');
      for (const file of files) {
        const row = make('li', 'rewind-file');
        row.append(make('span', `rewind-action rewind-${file.action}`, ACTION[file.action] || file.action), pathNode(view, file.path));
        list.append(row);
      }
      body.push(list);
    }
  }
  const done = await shell.dialog({
    title: choice.label, body, submit: 'Rewind',
    onSubmit: () => poly.post(view.chatPath(chatId, 'rewind'), ask),
  });
  if (!done) return;
  if (choice.conversation) view.composer.restoreMessage({ chatId, rewind: done.rewind, text: done.text, images: done.images, imageNames: done.imageNames });
  view.announce(choice.conversation ? 'Rewound' : 'Files restored');
}

// Choices for one message at its Rewind button; `before` runs before the preview opens (e.g. closing the timeline so
// the preview does not overlap it).
export async function openRewind(view, anchor, turnId, before = null) {
  const chatId = view.poly.state.chatId;
  if (!chatId) return;
  let point;
  try { point = (await checkpoints(view, chatId)).find(item => item.turn === turnId); }
  catch (error) { view.fail(error); return; }
  if (!point) { view.fail('This message can’t be rewound.'); return; }
  view.poly.ui.menu(anchor, choices(point).map(choice => ({
    label: choice.label, disabled: !choice.ok,
    title: choice.ok ? '' : choice.code && !point.code ? 'The files from before this message were not kept' : 'Not while the agent works',
    run: () => { before?.(); return confirm(view, chatId, point, choice); },
  })));
}

// The timeline: every message the chat can go back to, newest first, each with its time, its first line and the files
// its turn changed, and its Rewind; as Claude Code's `/rewind` lists the conversation's messages to pick from.
export async function openTimeline(view) {
  const { poly, make, button, svg } = view;
  const chatId = poly.state.chatId;
  if (!chatId) return;
  let list;
  try { list = await checkpoints(view, chatId); } catch (error) { view.fail(error); return; }
  if (!list.length) { view.fail('Nothing to rewind to yet.'); return; }
  const rows = make('ol', 'rewind-timeline');
  let close = null;
  for (const point of [...list].reverse()) {
    const row = make('li', 'rewind-point');
    const time = make('time', 'rewind-time', poly.ui.time(point.at));
    time.dateTime = point.at;
    const text = make('span', 'rewind-text', point.text || 'Message');
    text.title = point.text || '';
    const files = make('span', 'rewind-count', point.files ? plural(point.files, 'file') : '');
    const go = button('icon-btn', '', () => openRewind(view, go, point.turn, () => close?.()));
    go.append(svg('undo'));
    go.title = 'Rewind to before this message';
    go.setAttribute('aria-label', `Rewind to before “${point.text}”`);
    row.append(time, text, files, go);
    rows.append(row);
  }
  await shell.dialog({ title: 'Rewind', className: 'rewind-dialog', body: rows, submit: 'Done', cancel: null, onOpen: (_node, finish) => { close = () => finish(null); } });
}

// Redo: restores the last rewind (files and conversation) while no message has been sent since. Any message the rewind
// restored to the composer is cleared back out as it returns to the conversation.
export async function undoRewind(view, rewound) {
  const chatId = view.poly.state.chatId;
  if (!chatId) return;
  try { await view.poly.post(view.chatPath(chatId, 'rewind-undo'), { rewind: rewound.rewind }); }
  catch (error) { view.fail(error); return; }
  view.composer.unrestoreMessage(chatId, rewound.rewind);
}
