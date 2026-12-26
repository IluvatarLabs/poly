// Rewind, undo and redo, with a timeline, loaded on first use. Mirrors Claude Code's `/rewind`: pick a message, then
// "Restore code and conversation", "Restore conversation", or "Restore code", restoring the chat's files and/or
// conversation to before that message (putting the message back in the composer when rewinding conversation).
// Nothing is written until the file-by-file preview is confirmed, and the last rewind can be undone (Redo) until the
// next message. Backed by the engine (`GET …/checkpoints`, `POST …/rewind`, `POST …/rewind-undo`; `src/contract.ts`
// `Checkpoint`, `RewindPreview`, `RewindAnswer`, `Rewound`).
import { plural, shell } from '../core.js';

const ACTION = { restore: 'Restore', remove: 'Remove', recreate: 'Bring back' };
const short = (view, path) => {
  const root = String(view.folder() || '').replace(/\/+$/, '');
  return root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
};
// Preview file path relative to the chat's folder (full path if outside), truncated from the left so the filename
// remains visible, matching the Changes pane (`final-review/pane.js`, `wb-path`).
function pathNode(view, path) {
  const shown = short(view, path);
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

// Whether a point is a message of the person's; else the agent went on by itself there (`Checkpoint`).
const sent = point => Boolean(point.message || point.text);

// The three choices of Claude Code's `/rewind`; the preview says what each does to the files.
const CHOICES = [
  { label: 'Restore code and conversation', code: true, conversation: true },
  { label: 'Restore conversation', code: false, conversation: true },
  { label: 'Restore code', code: true, conversation: false },
];

// The preview, then the rewind: the files that change, each with what happens to it, and how many messages leave the
// conversation; Rewind does it.
async function confirm(view, chatId, point, choice, initialPreview = null) {
  const { poly, make } = view;
  const ask = { turn: point.turn, code: choice.code, conversation: choice.conversation };
  let preview = initialPreview;
  if (!preview) {
    try { preview = await poly.post(view.chatPath(chatId, 'rewind'), { ...ask, preview: true }); }
    catch (error) { view.fail(error); return; }
  }
  const files = Array.isArray(preview?.files) ? preview.files : [];
  const others = Array.isArray(preview?.others) ? preview.others : [];
  const picks = others.map(file => ({ file, box: poly.ui.el('input', { type: 'checkbox' }) }));
  // Nothing goes back unless one of the others is ticked.
  const idle = !choice.conversation && !files.length;
  let submit = null;
  const body = [];
  const rows = list => {
    const node = make('ul', 'rewind-files');
    for (const { path, label, action } of list) {
      const row = make('li', 'rewind-file');
      row.append(make('span', `rewind-action${action ? ` rewind-${action}` : ''}`, label), pathNode(view, path));
      node.append(row);
    }
    return node;
  };
  // What else differs from then, each to tick, and with more than one, all of a list at once.
  const pickRows = list => {
    const all = list.length > 1 ? poly.ui.el('input', { type: 'checkbox' }) : null;
    const node = make('ul', 'rewind-files');
    const add = (box, ...rest) => { const row = make('label', 'rewind-file rewind-pick'); row.append(box, ...rest); const item = make('li'); item.append(row); node.append(item); };
    if (all) add(all, make('span', '', `All ${list.length} files`));
    for (const { file, box } of list) add(box, make('span', `rewind-action rewind-${file.action}`, ACTION[file.action] || file.action), pathNode(view, file.path));
    node.addEventListener('change', event => {
      if (event.target === all) for (const { box } of list) box.checked = all.checked;
      const count = list.filter(({ box }) => box.checked).length;
      if (all) { all.checked = count === list.length; all.indeterminate = count > 0 && count < list.length; }
      if (submit) submit.disabled = idle && !picks.some(({ box }) => box.checked);
    });
    return node;
  };
  if (choice.conversation) {
    // Every message sent from this one on, notes sent while the agent worked among them (`messagesIn`), and every reply.
    const messages = Number(preview?.messages) || 0;
    const leave = messages > 1 ? `, the ${messages === 2 ? 'message' : plural(messages - 1, 'message')} sent after it, and every reply leave` : ' and every reply after it leave';
    body.push(make('p', 'dialog-body', sent(point)
      ? `${point.text ? `“${point.text}”` : 'This message'}${leave} the conversation.${point.message ? ' It goes back in the message box.' : ''}`
      : `Everything after this leaves the conversation${messages ? `, ${plural(messages, 'message')} of yours included` : ''}.`));
  }
  if (choice.code) {
    // Claude Code's own refusal for a session's files, in its words; the rest goes back without them.
    for (const words of Array.isArray(preview?.refused) ? preview.refused : []) body.push(make('p', 'dialog-body', `Claude Code won’t restore its files from then: ${words}`));
    const lost = Array.isArray(preview?.lost) ? preview.lost : [];
    const own = Array.isArray(preview?.own) ? preview.own : [];
    const few = (list, many) => (list.length <= 3 ? new Intl.ListFormat('en').format(list.map(path => short(view, path))) : `${many} ${list.length} files`);
    if (lost.length) {
      body.push(make('p', 'dialog-body', `No copy from then was kept of ${few(lost, 'these')}, so ${lost.length === 1 ? 'it is' : 'they are'} left as ${lost.length === 1 ? 'it is' : 'they are'} now.`));
      if (lost.length > 3) body.push(rows(lost.map(path => ({ path, label: 'Keep' }))));
    }
    if (files.length) body.push(rows(files.map(file => ({ path: file.path, label: ACTION[file.action] || file.action, action: file.action }))));
    if (preview?.unseen) body.push(make('p', 'dialog-body', 'Git has no snapshot of this folder from then, so only Claude’s own edits can go back.'));
    else if (own.length) body.push(make('p', 'dialog-body', `Git has no copy of ${few(own, '').trim()} from then, so only Claude’s own edits there go back.`));
    else if (!files.length && !lost.length && !others.length) body.push(make('p', 'dialog-body', 'No files changed since then, other than any Git ignores.'));
    if (preview?.working) body.push(make('p', 'dialog-body', 'A sub-agent of this chat is still working and may change files after this.'));
    // Those that changed during this chat's turns first: its own commands' are among them.
    const [during, apart] = [picks.filter(({ file }) => file.during), picks.filter(({ file }) => !file.during)];
    if (during.length) body.push(make('p', 'dialog-body', 'Also changed during this chat’s turns, by a command, by you or in another chat. Tick what should go back too.'), pickRows(during));
    if (apart.length) body.push(make('p', 'dialog-body', `${during.length ? 'Changed' : 'Also changed'} outside this chat’s turns, by you, in another chat or by work it left running. Tick what should go back too.`), pickRows(apart));
  }
  const done = await shell.dialog({
    title: choice.label, body, ...(idle && !others.length ? { submit: 'OK', cancel: null, onSubmit: () => null } : {
      submit: 'Rewind',
      onOpen: node => {
        submit = node.querySelector('button[type="submit"]');
        submit.disabled = idle;
        if (idle) node.querySelector('input').focus();
      },
      onSubmit: () => poly.post(view.chatPath(chatId, 'rewind'), {
        ...ask,
        also: picks.filter(({ box }) => box.checked).map(({ file }) => file.path),
        ...(choice.code ? { expected: files.map(file => file.path) } : {}),
      }),
    }),
  });
  if (!done) return;
  if (choice.conversation) view.composer.restoreMessage({ chatId, rewind: done.rewind, text: done.text, images: done.images, imageNames: done.imageNames });
  view.announce(choice.conversation ? 'Rewound' : 'Files restored');
}

// The choices for one message, at `anchor`: back to before the message that began `turnId`, or, with `after`, to that
// turn's end, which is before whatever came next, the agent's own turn too. `before` runs before the preview opens (e.g. closing the timeline
// so the preview does not overlap it).
export async function openRewind(view, anchor, turnId, { after = false, before = null } = {}) {
  const chatId = view.poly.state.chatId;
  if (!chatId) return;
  let point;
  try {
    const points = await checkpoints(view, chatId);
    if (after) {
      const at = points.findIndex(item => item.turn === turnId);
      if (at >= 0) point = points[at + 1];
      else {
        const { rows } = await view.turnRecords(chatId, turnId, 'prompts');
        if (rows.some(row => row.type === 'turn' && row.cause === 'import')) point = points[0];
      }
    } else point = points.find(item => item.turn === turnId);
  } catch (error) { view.fail(error); return; }
  if (!point) { view.fail(after ? 'Nothing comes after this.' : 'This message can’t be rewound.'); return; }
  let preview = null;
  let noCodeTitle = 'No code changes to rewind';
  if (point.ready) {
    try {
      preview = await view.poly.post(view.chatPath(chatId, 'rewind'), { turn: point.turn, code: true, conversation: true, preview: true });
      if (preview?.lost?.length) noCodeTitle = 'No restorable code changes from then';
    } catch (error) {
      if (error?.status === 404 || error?.status === 409) { view.fail(error); return; }
      noCodeTitle = error?.message || 'Code can’t be rewound';
    }
  }
  const hasCode = Boolean(preview?.files?.length || preview?.others?.length);
  view.poly.ui.menu(anchor, CHOICES.map(choice => {
    const disabled = !point.ready || (choice.code && !hasCode);
    const title = !point.ready ? 'Not while the agent works' : (choice.code && !hasCode ? noCodeTitle : '');
    return {
      label: choice.label, disabled, title,
      run: () => { before?.(); return confirm(view, chatId, point, choice, preview); },
    };
  }));
}

// The timeline: every message the chat can go back to, newest first, each with its time, its first line and the files
// its turn changed, and its Rewind; as Claude Code's `/rewind` lists the conversation's messages to pick from.
export async function openTimeline(view) {
  const { poly, make, button, svg } = view;
  const chatId = poly.state.chatId;
  if (!chatId) return;
  let list;
  try { list = await checkpoints(view, chatId); } catch (error) { view.fail(error); return; }
  list = list.filter(sent);
  if (!list.length) { view.fail('Nothing to rewind to yet.'); return; }
  const rows = make('ol', 'rewind-timeline');
  let close = null;
  for (const point of [...list].reverse()) {
    const row = make('li');
    const go = button('rewind-point', '', () => openRewind(view, go, point.turn, { before: () => close?.() }));
    const time = make('time', 'rewind-time', poly.ui.time(point.at));
    time.dateTime = point.at;
    const text = make('span', 'rewind-text', point.text || 'Message');
    text.title = point.text || '';
    const files = make('span', 'rewind-count', point.files ? plural(point.files, 'file') : '');
    go.setAttribute('aria-label', `Rewind to before ${point.text ? `“${point.text}”` : 'this message'}`);
    go.append(time, text, files, svg('undo'));
    row.append(go);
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
