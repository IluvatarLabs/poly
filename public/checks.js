// Register the existing surfaces without fetching their implementation until one is opened.
// Same dynamic import mechanism as Files' Markdown preview and Settings' review instructions.
let implementation;
const load = () => (implementation ||= import('./final-checks/panel.js').catch(error => { implementation = null; throw error; }));
export const createPullRequest = (...args) => load().then(module => module.createPullRequest(...args));
export const editReviewInstructions = (...args) => load().then(module => module.editReviewInstructions(...args));

// Whether Checks has anything to show for a folder based on Changes' reading: a Git repository with at least one remote
// (`remotes !== false`, checking all `git remote` entries rather than `origin` alone). Shared with `final-checks/panel.js`.
export const repoChecks = repo => Boolean(repo?.available) && repo.remotes !== false;

export function checks(poly, kit) {
  const panel = poly.panels.right;
  const host = kit.make('div', 'wb-fill');
  const repos = new Map();
  let surface;
  const fail = error => { host.textContent = error.message; poly.ui.toast(error.message, { error: true }); };
  const open = () => (surface ||= load().then(module => { host.replaceChildren(); return module.checks(poly, kit, host, repos); }).catch(error => { surface = null; throw error; }));
  const isRepo = () => {
    const scope = kit.scope();
    return Boolean(scope && (poly.worktree.place()?.words || (repos.has(scope.folder) ? repos.get(scope.folder) : poly.state.project?.repo)));
  };
  const sync = () => panel.setHidden('checks', !isRepo());
  panel.add({ id: 'checks', title: 'Checks', order: 50, command: 'view.checks', closable: false, hidden: true, mount: node => {
    node.append(host);
    open().catch(fail);
  } });
  kit.on('git', ({ folder, repo }) => { if (repo) repos.set(folder, repoChecks(repo)); sync(); });
  kit.on('route', sync);
  kit.on('route', () => {
    const key = poly.state.chatId || `new:${poly.state.project?.id || ''}`;
    const draft = String(poly.store.get(`draft:${key}`, '') || '');
    if (poly.store.get(`pr-message:${key}`, []).some(item => draft.includes(item.text))) open().catch(fail);
  });
  poly.on('index', sync);
  poly.on('worktree', sync);
  sync();
  return { show() {
    sync();
    if (!isRepo()) return false;
    panel.open('checks');
    open().then(checks => checks.show()).catch(fail);
    return true;
  } };
}
