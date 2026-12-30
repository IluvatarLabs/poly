// Composer dialogs and actions loaded on demand: hand-off prompts, queued-message Edit/Delete/Steer, and New branch.
import { keptImages } from '../composer.js';
import { shell } from '../core.js';

export function composerDialogs({ view, poly, running, handoff, onFollowUp, backInto, focus, followUpPath, setKept, keptOf, branchMoved }) {
  const RUNNING_HANDOFF = 'This chat is running, so handing it off will interrupt the current response';
  // Branch chosen for a move, prompted during the move; returns `null` if the user cancels.
  function askBranch({ title, value, label, line = '' }) {
    const field = poly.ui.el('input', { class: 'input', value, placeholder: 'new-branch', autocomplete: 'off', 'aria-label': label });
    field.spellcheck = false;
    const body = [
      line ? poly.ui.el('p', { class: 'dialog-body' }, line) : null,
      poly.ui.el('label', { class: 'field' }, poly.ui.el('span', null, 'Branch name'), field),
      running() ? poly.ui.el('p', { class: 'dialog-body' }, RUNNING_HANDOFF) : null,
    ].filter(Boolean);
    return shell.dialog({
      title, body, submit: 'Hand off',
      onSubmit: () => {
        const name = field.value.trim();
        if (!name) throw new Error('Enter a branch name');
        if (name.endsWith('/')) throw new Error('Branch name cannot end with “/”');
        return name;
      },
    });
  }
  async function toWorktree() {
    const { chatId } = poly.state;
    if (await poly.ui.confirm({ title: 'Hand off chat to worktree', body: running() ? RUNNING_HANDOFF : '', confirm: 'Hand off' })) {
      handoff(chatId, { to: 'worktree' }, { done: 'Moved chat to worktree', failed: 'Hand-off to worktree failed', going: 'Handing off to worktree' });
    }
  }
  async function toLocal(summary) {
    const { chatId } = poly.state;
    const branch = await askBranch({ title: 'Bring changes back to local checkout', value: summary.checkout.branch || '', label: 'Local branch name' });
    if (branch) handoff(chatId, { to: 'local', branch }, { done: 'Moved chat to local workspace', failed: 'Hand-off to local failed', going: 'Handing off to local' });
  }
  // Edit message, and ⇧←: its text and images into the box, ahead of what is typed, then off the queue, as the Codex
  // app's Edit takes it off and its Undo puts it back ("Queued message restored", `appUndo.queuedMessageEdited`), and as
  // Codex's ⇧← does. Into the box first, so that a reload before the engine's answer leaves it in the box, at worst in
  // both places, never in neither.
  const editFollowUp = item => onFollowUp(item, async chatId => {
    backInto(chatId, [item.text].filter(Boolean), keptImages(view, chatId, item.images, item.imageNames));
    if (chatId === poly.state.chatId) focus();
    await poly.post(followUpPath(chatId, item.id, 'delete'), {});
  });
  const deleteFollowUp = item => onFollowUp(item, async chatId => {
    let id = item.id;
    const remove = () => poly.post(followUpPath(chatId, id, 'delete'), {});
    await remove();
    // Record undo only after deletion succeeds. Edit and Steer also remove this id; a failed redo drops the entry in
    // `poly.undo`.
    poly.undo.push({ location: { chatId },
      label: 'Queued message restored',
      undo: async () => {
        const restored = await poly.post(view.chatPath(chatId, 'follow-ups'), { restore: id });
        id = restored.id;
      },
      redo: remove,
    });
  });
  // Steer into the running turn, or Retry as a new turn: the engine responds like a send, and a message handed to the
  // running turn is tracked the same way so it returns to the composer if the agent never consumes it.
  const sendFollowUp = item => onFollowUp(item, async chatId => {
    const after = poly.state.records?.at(-1)?.seq ?? 0;
    const result = await poly.post(followUpPath(chatId, item.id, 'send'), {});
    if (result?.steered && result.message && item.text && !item.from) setKept(chatId, [...keptOf(chatId), { id: result.message, text: item.text, turn: result.turn, after }]);
  });
  // "Create and checkout branch" dialog: suggests Settings' branch prefix plus the first five words of the chat title
  // (treating the prefix alone as empty), strips spaces and characters Git disallows, and rejects names ending in "/" or
  // already present in the repository. Submits via `/api/git/branch` (`create`, running `git switch -c`); any Git error
  // stays shown in the dialog.
  async function createBranch(project, known) {
    const prefix = String(poly.store.get('branch-prefix', '') || '').trim();
    const words = String(shell.chatSummary(poly.state.chatId)?.title || '').trim().toLowerCase().split(/\s+/).slice(0, 5)
      .map(word => word.replace(/[^a-z0-9]/g, '')).filter(Boolean).join('-');
    const field = poly.ui.el('input', { class: 'input', value: `${prefix}${words}`, placeholder: 'new-branch', autocomplete: 'off', 'aria-label': 'Branch name' });
    field.spellcheck = false;
    let typed = false, said = null, submit = null, close = null;
    const name = () => (!typed && field.value === prefix ? '' : field.value.trim());
    const check = () => {
      const value = name();
      const wrong = value.endsWith('/') ? 'Branch name cannot end with “/”.' : known.names.includes(value) ? 'Branch already exists.' : '';
      said.textContent = wrong;
      said.hidden = !wrong;
      submit.disabled = !value || Boolean(wrong);
    };
    field.addEventListener('input', () => {
      typed = true;
      const kept = Array.from(field.value).filter(character => !/\s/u.test(character) && !'~^:?*[]\\'.includes(character)).join('');
      if (kept !== field.value) field.value = kept;
      check();
    });
    const setPrefix = poly.ui.el('button', { type: 'button', class: 'btn', onclick: () => { close(null); poly.settings.open('worktrees', 'branch-prefix'); } }, 'Set prefix');
    const made = await shell.dialog({
      title: 'Create and checkout branch', body: poly.ui.el('label', { class: 'field' }, poly.ui.el('span', null, 'Branch name'), field),
      submit: 'Create and checkout', cancel: 'Close', extra: setPrefix,
      onOpen: (node, finish) => {
        close = finish;
        said = node.querySelector('.dialog-error');
        submit = node.querySelector('button[type="submit"]');
        check();
        // After the dialog's own focus, which selects the field: the caret at the end, as "New branch" of Changes has it.
        queueMicrotask(() => field.setSelectionRange(field.value.length, field.value.length));
      },
      onSubmit: async () => {
        const value = name();
        try { await poly.post('/api/git/branch', { name: value, create: true }); }
        catch (error) { throw new Error(`Failed to create branch: ${error.message}`); }
        return value;
      },
    });
    if (!made) return;
    try { await branchMoved(project); } catch (error) { view.fail(error); }
  }
  return { toWorktree, toLocal, editFollowUp, deleteFollowUp, sendFollowUp, createBranch };
}
