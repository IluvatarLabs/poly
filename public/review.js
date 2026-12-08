// Changes: the chat folder's uncommitted changes (staged and unstaged), the files the chat's last turn changed, and the
// latest commits in the right panel; a file opens its diff in a middle tab, where a line takes a comment for the next
// message. Stage, unstage, revert, commit, push, pull, sync, force push, aborting a merge or rebase, and pull requests
// run the user's own Git and `gh` in the engine; their own messages show when they refuse. Git is read when the tab
// comes into view, when a turn ends, when the window comes to the front, and after a write — never on a timer. While
// Changes is in view the reading also asks for the upstream, base, merge/rebase state (`view`), and the project's other
// folders' changes; while Commits is in front, it reads the branch's commits since the chosen base and supports opening
// a commit's diff, expanding hunk context or the whole file, staging/unstaging/reverting individual hunks, viewing all
// files of a source in one tab, and showing findings from the agent's last review inline.
// Changes' own code (`final-review/pane.js`) loads lazily on first use: showing the tab, ⌃⇧G, opening a step's files,
// restoring a chat with open diff tabs, or the first Git refresh (at a turn's end, a save, or window focus), which feeds
// the Changes count and Files' colours. Until then the panel lists the tab, as `checks.js` lists Checks.
let implementation = null;
const load = () => (implementation ||= import('./final-review/pane.js').catch(error => { implementation = null; throw error; }));

export function review(poly, kit) {
  const panel = () => poly.panels.right;
  const say = error => poly.ui.toast(error?.message || String(error));
  let pane = null;
  const open = () => load().then(module => (pane ||= module.review(poly, kit)));
  // Asked of the pane once it has arrived: the page takes this function once (`core.js` `adopt`), not the pane's.
  Object.assign(poly.review, { reading: chatId => (pane ? pane.reading(chatId) : null) });
  const first = () => { if (!pane && kit.scope()) open().then(changes => changes.changed()).catch(say); };
  kit.on('disk', first);
  kit.on('saved', first);
  // Read the active chat's changes as it comes on screen so the Changes tab count is accurate even before Changes is
  // opened; once loaded, the pane tracks route changes itself (`onRoute`).
  kit.on('route', () => {
    if (!pane && kit.scope()) open().catch(say);
  });
  panel().add({ id: 'changes', title: 'Changes', order: 40, command: 'view.review', closable: false, mount: el => { open().then(changes => changes.mount(el)).catch(say); } });
  return {
    open: () => open().then(changes => changes.open()).catch(say),
    show: (...args) => open().then(changes => changes.show(...args)).catch(say),
  };
}
