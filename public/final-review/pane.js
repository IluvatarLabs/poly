// Changes implementation loaded lazily by `review.js` on first use or first Git read.
import { keepSame, preserveScroll, shell } from '../core.js';
import { otherFolders, fileIcon } from '../files.js';
import { createPullRequest } from '../checks.js';

let reviewSheet = null;

const STATE = { M: 'modified', A: 'added', D: 'deleted', R: 'renamed', C: 'copied', T: 'modified', U: 'conflict', '?': 'added' };
const WORD = { M: 'Modified', A: 'Added', D: 'Deleted', R: 'Renamed', C: 'Copied', T: 'Type changed', U: 'Conflict', '?': 'New' };
// Reading granularity levels: base status, `view=changes`, and `view=commits` (`GitView`).
const RANK = { '': 0, changes: 1, commits: 2 };

export function review(poly, kit) {
  const home = kit;
  const repositories = () => {
    const scope = home.scope();
    return scope ? [{ path: scope.folder, name: scope.name }, ...otherFolders(poly, scope.folder)] : [];
  };
  const repositoryKey = () => `review-repository.${home.scope()?.key}`;
  const selectedScope = () => {
    const scope = home.scope();
    if (!scope) return null;
    const selected = poly.store.get(repositoryKey(), scope.folder);
    const repo = repositories().find(item => item.path === selected);
    return { ...scope, folder: repo?.path || scope.folder, name: repo?.name || scope.name };
  };
  kit = { ...home, scope: selectedScope,
    api: (path, params = {}, scope = selectedScope()) => home.api(path, { folder: scope?.folder, ...params }, scope),
    openFile: (path, options = {}) => home.openFile(path, { folder: selectedScope()?.folder, ...options }),
  };
  const { make, iconButton, button } = kit;
  const panel = () => poly.panels.right;

  const root = make('div', 'wb-changes');
  const head = make('div', 'wb-bar wb-changes-head');
  const headItems = make('div', 'wb-head-items');
  const refreshBtn = iconButton('refresh', 'Refresh', () => read());
  head.append(headItems, refreshBtn);
  // Dedicated compact Sync bar for remote git actions (Pull / Push / Sync + Fetch + Create PR), separated from the
  // Commit split button.
  const syncBar = make('div', 'wb-sync-bar');
  syncBar.hidden = true;
  // Under the header: branch vs. base summary and any merge or rebase in progress.
  const under = make('div', 'wb-changes-under');
  const views = make('div', 'wb-segments');
  views.setAttribute('role', 'tablist');
  const body = make('div', 'wb-scroll');
  const foot = make('div', 'wb-commit');
  // Folder picker shown when the project has multiple folders (rendered with the custom menu control); Last turn adds
  // "All repos".
  let allLastRepositories = true;
  const repositoryButton = button(null, 'wb-branch wb-repo-pick', () => chooseRepository(repositoryButton));
  repositoryButton.setAttribute('aria-haspopup', 'menu');
  root.append(head, syncBar, under, views, body, foot);
  let view = 'changes';
  for (const [id, label] of [['changes', 'Uncommitted'], ['last', 'Last turn'], ['commits', 'Commits']]) {
    const tab = button(label, 'wb-segment', () => choose(id));
    tab.dataset.view = id;
    tab.setAttribute('role', 'tab');
    views.append(tab);
  }
  // Commit area: message field + focused Commit split button (commit actions only; remote sync lives in syncBar).
  const message = make('textarea', 'input wb-message');
  message.rows = 1;
  message.placeholder = 'Message';
  message.setAttribute('aria-label', 'Commit message');
  const commitButton = button(null, 'btn btn-primary wb-commit-main', () => commitNow());
  const commitMenu = iconButton('chevron-down', 'More commit actions', () => gitMenu(commitMenu));
  commitMenu.className = 'btn btn-primary wb-commit-more';
  commitMenu.setAttribute('aria-haspopup', 'menu');
  const commitGroup = make('div', 'split-btn wb-commit-actions');
  commitGroup.append(commitButton, commitMenu);
  // Each folder's message being written, and whether it amends the last commit, as VS Code keeps one per repository.
  const drafts = new Map();
  const draft = () => drafts.get(folder()) || drafts.set(folder(), { text: '', amending: false }).get(folder());
  const commitNow = () => commit({ amend: draft().amending });
  message.addEventListener('input', () => { draft().text = message.value; drawPrimary(); grow(); });
  message.addEventListener('keydown', event => { if (event.key === 'Enter' && event.metaKey) { event.preventDefault(); commitNow(); } });
  // The field grows with its message, up to six lines, as the composer's does; out of sight it has no height to read.
  const grow = () => { message.style.height = 'auto'; if (message.scrollHeight) message.style.height = `${Math.min(message.scrollHeight + 2, 140)}px`; };
  foot.append(message, commitGroup);
  // What Checks last read of a folder's pull request (`kit` event `pr`): a branch with one is offered no new one.
  const requests = new Map();
  kit.on('pr', ({ folder: where, url }) => { requests.set(where, url || null); renderSyncBar(); drawPrimary(); });

  const readings = new Map();   // a folder's last reading of Git, by folder: { result, error, view }
  const landed = new Map();     // the latest ask that landed for a folder, so that an older answer never replaces it
  const chatFolders = new Map(); // a chat's folder, learned while the chat is on screen (`poly.review.reading`)
  const chosen = new Map(Object.entries(poly.store.get('review-bases', {}) || {}));
  const saveBases = () => poly.store.set('review-bases', Object.fromEntries(chosen));
  // Chosen on another page (`core.js` `SHARED`).
  poly.on('prefs', ({ key } = {}) => {
    if (key !== 'review-bases') return;
    chosen.clear();
    for (const [where, ref] of Object.entries(poly.store.get('review-bases', {}) || {})) chosen.set(where, ref);
    void read();
  });
  let asks = 0;
  let reading = null;           // { folder, view, promise }
  let visible = false;
  // Until the active chat loads, `kit.scope` returns its project's primary folder rather than the chat's own folder:
  // queue any reading requested in the meantime (`owed`) and redraw once the chat resolves if it differed (`drawn`). If
  // loading the chat failed (`failedChat`), read immediately and show the engine's error.
  let owed = false;
  let drawn = null;
  const known = scope => Boolean(scope) && (!poly.state.chatId || poly.state.chat?.id === poly.state.chatId || poly.state.failedChat === poly.state.chatId);
  // When the active chat's worktree is missing (`poly.worktree.place`), show its placeholder in place of Changes with
  // Refresh disabled and skip reading Git. While a new chat's worktree is pending creation, show the project folder it
  // will branch from so Changes and Files colours work immediately.
  const held = () => {
    const place = poly.worktree.place();
    if (place?.kind === 'missing') return place;
    if (poly.state.chatId && place?.kind === 'asking') return place;
    return null;
  };
  const disabled = () => poly.store.get('review-disabled', false) === true;
  const unread = () => Boolean(poly.state.chatId) && Boolean(held());
  let wasHeld = false;
  new IntersectionObserver(entries => {
    const now = entries.some(entry => entry.isIntersecting);
    const came = now && !visible;
    visible = now;
    if (came) { grow(); read(); }
  }).observe(root);

  const folder = () => kit.scope()?.folder || null;
  const repoOf = result => result?.repositories?.[0] || null;
  // Request detail level: when Changes is visible, include upstream, base, and operation; when Commits is active,
  // include the branch's commits too.
  const wanted = () => (!visible ? '' : view === 'commits' ? 'commits' : 'changes');
  async function read() {
    const scope = kit.scope();
    if (disabled()) { render(); return; }
    if (unread()) { render(); return; }
    owed = !known(scope);
    if (owed) { render(); return; }
    const want = wanted();
    // Include the user-selected base ref (`&base=`) if set; otherwise let the engine detect the default base.
    const base = (want && chosen.get(scope.folder)) || null;
    if (reading?.folder === scope.folder && RANK[reading.view] >= RANK[want] && (!want || reading.base === base)) { await reading.promise; return; }
    const ask = ++asks;
    const promise = poly.get(kit.api('/api/git', { view: want || undefined, base: base || undefined })).then(
      result => {
        if (base && repoOf(result)?.baseChoice === null && chosen.get(scope.folder) === base && (landed.get(scope.folder) || 0) <= ask) {
          chosen.delete(scope.folder);
          saveBases();
          poly.ui.toast(`${base} is no longer available. Using Automatic as the base.`);
        }
        keep(scope, ask, { result, error: null, view: want });
      },
      error => keep(scope, ask, { result: null, error: error.message, view: want }),
    );
    reading = { folder: scope.folder, view: want, base, promise };
    render();
    await promise;
    if (reading?.promise === promise) reading = null;
    render();
    for (const tab of diffs) if (tab.mounted) loadDiff(tab);
  }
  function keep(scope, ask, kept) {
    if (disabled()) return;
    if ((landed.get(scope.folder) || 0) > ask) return;
    landed.set(scope.folder, ask);
    readings.set(scope.folder, kept);
    // Feeds Files tree colouring, sidebar chat diff counts, and the Changes tab badge count.
    kit.emit('git', { folder: scope.folder, repo: repoOf(kept.result) });
    if (scope.folder === home.scope()?.folder) drawBadge();
    // With what it read, so the status bar need not read the same folder's Git again (`status-bar.js`).
    shell.emit('review', { chat: scope.param[0] === 'chatId' ? scope.param[1] : null, folder: scope.folder, repo: kept.error ? null : repoOf(kept.result) });
  }
  // Update the Changes tab badge count from the active chat's own reading (blank until read, never stale from another
  // chat).
  function drawBadge() {
    const repo = repoOf(readings.get(folder())?.result);
    const total = repo?.available ? repo.totalChanges : 0;
    panel().badge?.('changes', total ? { text: total } : null);
  }
  // Refresh after a turn ends, window focus, or file save so the sidebar count and Files colours stay current even when
  // Changes is not open.
  const changed = () => { if (kit.scope()) read(); };
  kit.on('disk', changed);
  kit.on('saved', changed);
  poly.on('prefs', ({ key }) => {
    if (['diff-layout', 'diff-wrap', 'diff-whitespace', 'diff-words'].includes(key)) {
      for (const tab of diffs) if (tab.mounted) {
        const oldOptions = tab.options;
        oldOptions?.replaceWith(displayOptions(tab));
        if (key === 'diff-whitespace' || key === 'diff-words') loadDiff(tab);
        else if (tab.result) draw(tab, tab.result);
      }
      return;
    }
    if (key === 'diff-markers') {
      for (const tab of diffs) if (tab.mounted && tab.result) draw(tab, tab.result);
      return;
    }
    if (key !== 'review-disabled') return;
    if (disabled()) readings.clear();
    render();
    for (const tab of diffs) if (tab.mounted) loadDiff(tab);
    if (!disabled() && kit.scope()) read();
  });
  function choose(id) {
    view = id;
    render();
    // Switching to Commits fetches the branch's commits against its base when the cached reading lacks them.
    if (id === 'commits' && visible && RANK[readings.get(folder())?.view || ''] < RANK.commits) read();
  }

  // Return the cached reading of a chat's folder for the sidebar (`poly.review.reading`).
  function chatReading(chatId) {
    const loaded = poly.state.chat && poly.state.chat.id === chatId && chatId === poly.state.chatId;
    const where = loaded ? home.scope()?.folder : chatFolders.get(chatId);
    const kept = where ? readings.get(where) : null;
    const repo = kept && !kept.error ? repoOf(kept.result) : null;
    if (!repo) return null;
    if (!repo.available) return { repo: false, changed: 0, added: null, removed: null };
    return { repo: true, changed: repo.totalChanges, added: repo.lines ? repo.lines.added : null, removed: repo.lines ? repo.lines.removed : null };
  }

  // ---- The tab ----------------------------------------------------------------------------------------------------------
  const line = text => make('p', 'wb-line', text);
  // "+a −b" diff counts (`count-added`, `count-removed`), omitting zero counts so "+1" is not paired with "−0".
  function counts(added, removed) {
    const node = make('span', 'wb-counts');
    if (added || !removed) node.append(make('span', 'count-added', `+${added ?? 0}`));
    if (removed) node.append(make('span', 'count-removed', `−${removed}`));
    return node;
  }
  function chooseRepository(anchor) {
    const repos = repositories();
    const pick = (path, all = false) => {
      allLastRepositories = all;
      if (!all) poly.store.set(repositoryKey(), path);
      read();
    };
    poly.ui.menu(anchor, [
      ...(view === 'last' ? [{ label: 'All repos', checked: allLastRepositories, run: () => pick(null, true) }, '-'] : []),
      ...repos.map(repo => ({ label: repo.name || repo.path, title: repo.path, checked: !(view === 'last' && allLastRepositories) && repo.path === folder(), run: () => pick(repo.path) })),
    ]);
  }
  let foldersDrawn = '';
  let repoBtnKey = '';
  function drawRepository() {
    const repos = repositories();
    foldersDrawn = repos.map(repo => repo.path).join('\n');
    const hidden = disabled() || repos.length < 2;
    const shown = view === 'last' && allLastRepositories ? 'All repos' : repos.find(repo => repo.path === folder())?.name || kit.base(folder());
    const nextKey = `${hidden ? '1' : '0'}|${shown}`;
    repositoryButton.hidden = hidden;
    if (nextKey !== repoBtnKey) {
      repoBtnKey = nextKey;
      repositoryButton.replaceChildren(kit.icon('folder'), make('span', 'wb-name', shown), kit.icon('chevron-down'));
      repositoryButton.title = 'Choose a folder of the project';
    }
  }
  // Reconcile `body` in place using `keepSame` so unchanged rows keep their DOM nodes, focus, and in-progress clicks,
  // preserving `body.scrollTop` when refreshing the same folder/view.
  let lastBodyScope = '';
  let lastTurnKey = null;
  function replaceBody(nodes, keepScroll = false) {
    preserveScroll(body, () => keepSame(body, nodes), { keep: keepScroll });
  }
  // Whether the pane as last drawn ended in Last turn's list: a chat's event (each step of a turn) then draws that list
  // alone. The rest is drawn from Git's readings, which a chat's event does not change; drawn again, its Refresh and
  // buttons would lose a press under way.
  let lastDrawn = false;
  function render() {
    lastDrawn = false;
    drawRepository();
    if (disabled()) {
      lastBodyScope = 'disabled';
      lastTurnKey = null;
      head.hidden = true;
      syncBar.hidden = under.hidden = views.hidden = foot.hidden = true;
      replaceBody([line('Git-based diffs are disabled.'), button('Enable Git-based diffs', 'btn', () => {
        poly.store.set('review-disabled', false); shell.emit('prefs', { key: 'review-disabled' });
      })]);
      return;
    }
    for (const tab of views.children) {
      tab.setAttribute('aria-selected', String(tab.dataset.view === view));
    }
    const scope = kit.scope();
    drawn = scope?.folder ?? null;
    // With no project its line alone: no views, no Refresh, nothing to read.
    head.hidden = !scope;
    if (!scope) {
      lastBodyScope = 'none';
      lastTurnKey = null;
      syncBar.hidden = under.hidden = views.hidden = foot.hidden = true;
      replaceBody([line('Add a project to continue.')]);
      return;
    }
    const kept = readings.get(scope.folder);
    const repo = repoOf(kept?.result);
    const place = held();
    wasHeld = Boolean(place);
    views.hidden = Boolean(place);
    if (place) {
      lastBodyScope = `held:${scope.folder}`;
      lastTurnKey = null;
      headItems.replaceChildren();
      refreshBtn.disabled = true;
      refreshBtn.setAttribute('aria-busy', 'false');
      syncBar.hidden = true;
      under.hidden = true;
      foot.hidden = true;
      replaceBody(place.words ? [make('p', 'wb-held', place.words)] : []);
      return;
    }
    const nextScope = `${scope.folder}|${view}`;
    const keepScroll = nextScope === lastBodyScope;
    lastBodyScope = nextScope;
    if (view !== 'last') lastTurnKey = null;
    renderHead(repo);
    renderSyncBar(repo);
    renderUnder(repo);
    foot.hidden = !(view === 'changes' && repo?.available);
    // The message stands while there is something to commit, or an amend is asked (`draft`).
    message.hidden = !repo?.totalChanges && !draft().amending;
    if (message.value !== draft().text) { message.value = draft().text; grow(); }
    drawPrimary(repo);
    if (!kept) { lastTurnKey = null; replaceBody([line(reading ? 'Loading…' : 'Not read yet')], keepScroll); return; }
    if (kept.error) { lastTurnKey = null; replaceBody([line(kept.error)], keepScroll); return; }
    if (!repo || !repo.available) {
      lastTurnKey = null;
      if (repo?.error && repo.error !== 'No Git repository in this folder.') { replaceBody([line(repo.error)], keepScroll); return; }
      replaceBody([line('Not a Git repository'), button('Create Git repository', 'btn', () => act(async () => {
        await poly.post(kit.api('/api/git/init'), {});
        poly.ui.toast('Git repository created');
      }))], keepScroll);
      return;
    }
    if (view === 'commits') renderCommits(repo, keepScroll);
    else if (view === 'last') { lastDrawn = true; renderLastTurn(); }
    else renderChanges(repo, kept.result, keepScroll);
  }
  function renderHead(repo) {
    const parts = [repositoryButton];
    if (repo?.available) {
      // "{n} changed +a −b" (omitting zero counts), plus upstream behind/ahead counts when non-zero. Branch display
      // lives in the composer chip, and "Open on GitHub" lives in Checks.
      const up = repo.upstream;
      if (repo.totalChanges) {
        const changed = make('span', 'row wb-head-count');
        changed.append(make('span', '', `${repo.totalChanges} changed`));
        if (repo.lines) changed.append(counts(repo.lines.added, repo.lines.removed));
        parts.push(changed);
      }
      // None says so once, where the list stands (Uncommitted's "No changes"), not here as well.
      if (up && (up.behind || up.ahead)) parts.push(make('span', 'wb-upstream', [up.behind ? `↓${up.behind}` : '', up.ahead ? `↑${up.ahead}` : ''].filter(Boolean).join(' ')));
    }
    keepSame(headItems, parts);
    // Icon spins while a reading is in flight (`aria-busy`, styles.css); kept mounted so clicks and focus persist.
    refreshBtn.disabled = Boolean(reading);
    refreshBtn.setAttribute('aria-busy', String(Boolean(reading)));
  }
  function renderSyncBar(repo = currentRepo()) {
    const remoteThere = Boolean(repo?.available && (repo.upstream || repo.origin));
    syncBar.hidden = !remoteThere;
    if (!remoteThere) { syncBar.replaceChildren(); return; }
    const up = repo.upstream;
    const detached = repo.branch === 'Detached HEAD';
    const none = up === null;

    let syncIcon = 'sync';
    let syncLabel = 'Sync';
    let syncTitle = 'Sync with remote';
    let syncAction = 'sync';
    let syncTone = '';
    if (none && repo.branch && !detached) {
      syncIcon = 'upload';
      syncLabel = 'Publish';
      syncTitle = `Push ${repo.branch} and set its upstream`;
      syncAction = 'push';
      syncTone = 'active';
    } else if (up?.ahead && up?.behind) {
      syncIcon = 'sync';
      syncLabel = `Sync ↓${up.behind} ↑${up.ahead}`;
      syncTitle = `Pull ${up.behind}, push ${up.ahead}`;
      syncAction = 'sync';
      syncTone = 'active';
    } else if (up?.behind) {
      syncIcon = 'import';
      syncLabel = `Pull ↓${up.behind}`;
      syncTitle = up.behind === 1 ? 'Pull 1 commit' : `Pull ${up.behind} commits`;
      syncAction = 'pull';
      syncTone = 'active';
    } else if (up?.ahead) {
      syncIcon = 'upload';
      syncLabel = `Push ↑${up.ahead}`;
      syncTitle = up.ahead === 1 ? 'Push 1 commit' : `Push ${up.ahead} commits`;
      syncAction = 'push';
      syncTone = 'active';
    }

    const syncBtn = button(null, `wb-sync-btn${syncTone ? ' wb-sync-active' : ''}`, event => {
      const action = event.currentTarget.dataset.action;
      if (action === 'pull') remote('pull', 'Pulled', true);
      else if (action === 'push') remote('push', 'Pushed');
      else remote('sync', 'Synced', true);
    });
    syncBtn.dataset.action = syncAction;
    syncBtn.disabled = busy || (none && detached);
    syncBtn.title = none && detached ? 'Create a branch before pushing' : syncTitle;
    syncBtn.append(kit.icon(syncIcon), make('span', '', syncLabel));

    const fetchBtn = button(null, 'wb-sync-btn', () => remote('fetch', 'Fetched'));
    fetchBtn.disabled = busy;
    fetchBtn.title = 'Fetch from remote';
    fetchBtn.append(kit.icon('refresh'), make('span', '', 'Fetch'));

    const existingPr = requests.get(folder());
    const prBtn = button(null, 'wb-sync-btn wb-sync-pr', () => {
      const url = requests.get(folder());
      if (url) poly.open('browser', { url }).catch(shell.fail);
      else pullRequest();
    });
    prBtn.dataset.pr = existingPr || '';
    prBtn.disabled = busy || (!existingPr && detached);
    prBtn.title = existingPr ? 'Open pull request in browser' : detached ? 'Create a branch first' : 'Create pull request';
    prBtn.append(kit.icon('pull-request'), make('span', '', existingPr ? 'Open PR' : 'Create PR'));

    const moreBtn = iconButton('more', 'More remote actions', event => {
      const liveRepo = currentRepo();
      if (!liveRepo) return;
      const liveUp = liveRepo.upstream;
      const liveNone = liveUp === null;
      const liveDetached = liveRepo.branch === 'Detached HEAD';
      const tip = words => (liveNone ? 'Push first' : liveUp ? words(liveUp) : null);
      const baseRef = chosen.get(folder()) || liveRepo.base?.ref || null;
      poly.ui.menu(event.currentTarget, [
        { label: 'Pull', disabled: liveNone, title: tip(({ behind }) => (behind === 1 ? 'Pull 1 commit' : `Pull ${behind} commits`)), run: () => remote('pull', 'Pulled', true) },
        { label: liveNone ? 'Publish branch' : 'Push', disabled: liveNone && liveDetached, title: tip(({ ahead }) => (ahead === 1 ? 'Push 1 commit' : `Push ${ahead} commits`)), run: () => remote('push', 'Pushed') },
        { label: 'Sync', disabled: liveNone, title: tip(({ behind, ahead }) => `Pull ${behind}, push ${ahead}`), run: () => remote('sync', 'Synced', true) },
        '-',
        { label: baseRef ? `Update from ${baseRef}` : 'Update from base', disabled: !baseRef || Boolean(liveRepo.operation),
          title: liveRepo.operation ? 'Finish or abort the current merge or rebase first' : !baseRef ? 'No base branch detected' : `Fetch and merge ${baseRef} into this checkout`,
          run: () => updateFromBase(baseRef) },
        '-',
        { label: 'Force push (with lease)', disabled: liveNone, title: tip(({ name }) => `Force push with lease to ${name}`), run: () => remote('force-push', 'Force pushed') },
      ]);
    });
    moreBtn.className = 'icon-btn wb-sync-more';
    moreBtn.disabled = busy;
    moreBtn.setAttribute('aria-haspopup', 'menu');

    keepSame(syncBar, [syncBtn, fetchBtn, make('span', 'spacer'), prBtn, moreBtn]);
  }
  function renderUnder(repo) {
    const parts = [];
    // Branch vs. base summary (click opens Commits), plus "Create branch here" when detached so a worktree can be
    // named before its first commit.
    const detached = repo?.available && repo.branch === 'Detached HEAD';
    if (repo?.available && (repo.base || detached)) {
      const row = make('div', 'row');
      if (repo.base) {
        const base = button(null, 'wb-row wb-base', () => choose('commits'));
        base.title = `Commits since ${repo.base.ref}`;
        // "→ main" indicates commits since the base branch rather than the checked-out branch (which may be detached).
        base.append(make('span', 'wb-base-ref', `→ ${repo.base.ref}`), ...(repo.base.added || repo.base.removed ? [counts(repo.base.added, repo.base.removed)] : []));
        row.append(base);
        if (!repo.operation) {
          const updateBtn = button('Update', 'btn btn-small', () => {
            const liveRepo = currentRepo();
            updateFromBase(chosen.get(folder()) || liveRepo?.base?.ref);
          });
          updateBtn.disabled = busy;
          updateBtn.title = `Fetch and merge ${repo.base.ref} into this checkout`;
          row.append(updateBtn);
        }
      }
      if (detached) row.append(button('Create branch', 'btn btn-small', () => newBranch()));
      parts.push(row);
    }
    // Active merge or rebase banner: shows "Review conflicts" while unresolved conflicts remain, then "Continue" once
    // all are resolved, alongside "Abort". Commit stays disabled until conflicts are resolved (`primaryAction`).
    if (repo?.available && repo.operation) {
      const { kind, conflicts } = repo.operation;
      const node = make('div', 'wb-operation');
      const words = `${kind === 'merge' ? 'Merging' : 'Rebasing'}${conflicts ? ` · ${conflicts} ${conflicts === 1 ? 'conflict' : 'conflicts'}` : ''}`;
      const next = conflicts
        ? button('Review conflicts', 'btn btn-small btn-primary', () => { const liveRepo = currentRepo(); if (liveRepo) reviewConflicts(liveRepo); })
        : button('Continue', 'btn btn-small btn-primary', () => { const liveKind = currentRepo()?.operation?.kind; if (liveKind) proceed(liveKind); });
      next.title = conflicts ? 'Open the conflicted files at their markers; mark each resolved when it is done' : `Continue the ${kind}`;
      // Keep both action buttons grouped so narrow panels wrap the group under the message instead of truncating text.
      const actions = make('span', 'wb-operation-actions');
      actions.append(next, button('Abort', 'btn btn-small', () => { const liveKind = currentRepo()?.operation?.kind; if (liveKind) abort(liveKind); }));
      node.append(kit.icon('warning'), make('span', 'wb-operation-words', words), actions);
      parts.push(node);
    }
    keepSame(under, parts);
    under.hidden = !parts.length;
  }

  // Open the first conflicted file in its editor tab at its first conflict marker while keeping the Conflicts list
  // visible in the panel beside it.
  function reviewConflicts(repo) {
    const first = repo.changes.find(file => CONFLICTED.has(file.code));
    if (!first) return;
    panel().open('changes');
    openConflict(first);
  }
  // A conflicted file in its tab at its first marker (`<<<<<<<`), else at its top.
  async function openConflict(entry) {
    let at = null;
    try {
      // Read file bytes as UTF-8; Git writes ASCII conflict markers.
      const text = await (await poly.raw(kit.api('/api/files/read', { path: entry.path }))).text();
      const index = text.split(/\r\n?|\n/).findIndex(row => row.startsWith('<<<<<<<'));
      at = index >= 0 ? index + 1 : null;
    } catch { at = null; }
    kit.openFile(entry.path, at ? { line: at } : {});
  }
  // Uncommitted list: conflicted, staged, and unstaged files, each with hover actions (Open, Stage, Unstage, or
  // Discard), followed by changes in any secondary project folders.
  const CONFLICTED = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
  function renderChanges(repo, result, keepScroll = false) {
    const parts = [];
    if (!repo.totalChanges) parts.push(line('No changes'));
    const conflicts = repo.changes.filter(file => CONFLICTED.has(file.code));
    const staged = repo.changes.filter(file => !CONFLICTED.has(file.code) && !' ?'.includes(file.code[0]));
    const unstaged = repo.changes.filter(file => !CONFLICTED.has(file.code) && file.code[1] !== ' ');
    // Conflicted files open in the editor at their conflict markers and are marked resolved by staging (`git add`).
    if (conflicts.length) {
      parts.push(section('Conflicts', conflicts.length, [
        iconButton('check', 'Mark all resolved', () => {
          const list = (currentRepo()?.changes || []).filter(file => CONFLICTED.has(file.code));
          if (list.length) write('stage', list.map(file => file.path));
        }),
      ]));
      for (const file of conflicts) parts.push(changeRow(file, 'U', () => openConflict(file), [
        iconButton('file', 'Open file', () => openConflict(file)),
        iconButton('check', 'Mark resolved', () => write('stage', [file.path])),
      ]));
    }
    // "View changes" opens every file in this section together in a single diff tab.
    if (staged.length) {
      parts.push(section('Staged', staged.length, [
        iconButton('review', 'View changes', () => openDiff({ source: 'staged' })),
        iconButton('minus', 'Unstage all', () => {
          const list = (currentRepo()?.changes || []).filter(file => !CONFLICTED.has(file.code) && !' ?'.includes(file.code[0]));
          if (list.length) write('unstage', list.map(file => file.path));
        }),
      ]));
      for (const file of staged) parts.push(fileRow(file, file.code[0], true));
    }
    if (unstaged.length) {
      parts.push(section('Changes', unstaged.length, [
        iconButton('review', 'View changes', () => openDiff({ source: 'unstaged' })),
        iconButton('revert', 'Discard all changes', () => {
          const list = (currentRepo()?.changes || []).filter(file => !CONFLICTED.has(file.code) && file.code[1] !== ' ');
          if (list.length) revert(list);
        }),
        iconButton('plus', 'Stage all', () => {
          const list = (currentRepo()?.changes || []).filter(file => !CONFLICTED.has(file.code) && file.code[1] !== ' ');
          if (list.length) write('stage', list.map(file => file.path));
        }),
      ]));
      for (const file of unstaged) parts.push(fileRow(file, file.code === '??' ? '?' : file.code[1], false));
    }
    if (repo.changesClipped) parts.push(line('Showing the first 100 files'));
    for (const other of othersOf(result)) {
      parts.push(section(other.repo.name, other.repo.totalChanges, [], other.repo.branch));
      for (const file of other.repo.changes) {
        const code = file.code === '??' ? '?' : file.code[1] !== ' ' ? file.code[1] : file.code[0];
        const staged = file.code[1] === ' ' && file.code[0] !== '?';
        const row = changeRow(file, code, () => openDiff({ path: file.path, staged, folder: other.folder }), [], other.folder);
        row.dataset.staged = staged ? '1' : '0';
        parts.push(row);
      }
    }
    replaceBody(parts, keepScroll);
  }
  // Secondary project folders returned by a `view` reading, paired with their absolute path (`folderId`, passed back as
  // `&folder=`).
  function othersOf(result) {
    return (result?.repositories || []).slice(1)
      .filter(repo => repo.available && repo.totalChanges && typeof repo.folderId === 'string')
      .map(repo => ({ repo, folder: repo.folderId }));
  }
  // A section's title and count, its actions at its end on hover, as VS Code's Source Control's group header.
  function section(title, count, controls, detail = null) {
    const node = make('div', 'wb-section');
    node.append(make('h3', 'wb-section-title', title), ...(detail ? [make('span', 'wb-caption', detail)] : []),
      ...(count === null ? [] : [make('span', 'wb-count', String(count))]), make('span', 'spacer'));
    if (controls.length) { const tools = make('span', 'wb-section-tools'); tools.append(...controls); node.append(tools); }
    return node;
  }
  // 28 px file row: file-type icon, filename and left-truncated folder, "+a −b" counts, coloured status letter (full
  // label on hover), and hover actions overlaid on the right.
  function changeRow(file, code, run, controls, folder = null) {
    const node = make('div', 'wb-row wb-change');
    node.dataset.path = file.path;
    if (folder) node.dataset.folder = folder;
    // Right-clicking a changed file opens Files' context menu (Open, Open with, Reveal in Finder, Copy path); omitted
    // for deleted files and directories.
    if (code !== 'D' && !file.path.endsWith('/')) node.addEventListener('contextmenu', event => {
      event.preventDefault();
      Promise.resolve(poly.workbench?.fileMenu?.(file.path, { folder: folder || selectedScope()?.folder })).then(items => { if (items) poly.ui.menu(event, items); }, shell.fail);
    });
    node.dataset.state = STATE[code] || 'modified';
    const open = button(null, 'wb-change-open', run);
    open.title = `${WORD[code] || 'Changed'} · ${file.originalPath ? `${file.originalPath} → ` : ''}${file.path}`;
    open.append(fileIcon(kit.base(file.path), file.path.endsWith('/') ? 'directory' : 'file'), cutPath(file.path));
    if ((Number.isFinite(file.added) && file.added) || (Number.isFinite(file.removed) && file.removed)) open.append(counts(file.added, file.removed));
    const tools = make('span', 'wb-change-tools');
    tools.append(...controls);
    node.append(open, tools, make('span', 'wb-code', code === '?' ? 'U' : code));
    return node;
  }
  function fileRow(file, code, staged) {
    const side = staged ? 'stagedLines' : 'unstagedLines';
    const counted = Object.hasOwn(file, side) ? { ...file, added: file[side]?.added, removed: file[side]?.removed } : file;
    const edit = iconButton('file', 'Open file', () => kit.openFile(file.path));
    edit.disabled = code === 'D';
    const row = changeRow(counted, code, () => openDiff({ path: file.path, staged }), staged
      ? [edit, iconButton('minus', 'Unstage', () => write('unstage', [file.path]))]
      : [edit, iconButton('revert', 'Discard changes', () => revert([file])), iconButton('plus', 'Stage', () => write('stage', [file.path]))]);
    row.dataset.staged = staged ? '1' : '0';
    return row;
  }
  function viewedControl(tab, path) {
    const key = `review-viewed.${tab.scope.key}.${tab.folder || tab.scope.folder}.${tab.source || (tab.against ? 'base' : tab.staged ? 'staged' : 'unstaged')}.${tab.ref || tab.against || ''}`;
    const viewed = new Set(poly.store.get(key, []));
    const label = make('label', 'wb-caption');
    const check = make('input'); check.type = 'checkbox'; check.checked = viewed.has(path);
    check.dataset.viewedKey = key; check.dataset.viewedPath = path;
    check.setAttribute('aria-label', `Mark ${path} as viewed`);
    check.addEventListener('change', () => {
      const current = new Set(poly.store.get(key, []));
      if (check.checked) current.add(path); else current.delete(path);
      poly.store.set(key, [...current]);
      for (const other of document.querySelectorAll('input[data-viewed-key]')) {
        if (other.dataset.viewedKey === key && other.dataset.viewedPath === path) other.checked = check.checked;
      }
    });
    label.append(check, ' Viewed');
    return label;
  }
  function cutPath(path) {
    // Untracked directories arrive as `name/`; preserve the trailing slash in the displayed basename.
    const bare = path.replace(/\/+$/, '');
    const slash = bare.lastIndexOf('/');
    const node = make('span', 'wb-path');
    // The folder part is cut from its left by `direction: rtl`; the marks keep its own order left to right.
    if (slash > 0) node.append(make('span', 'wb-dir', `‎${bare.slice(0, slash + 1)}‎`));
    node.append(make('span', 'wb-name', `${bare.slice(slash + 1)}${bare !== path ? '/' : ''}`));
    return node;
  }

  // Last turn: files changed during the chat's last turn across any project folder — combining files named by steps and
  // files Git saw change between turn start and end (`turnFiles` meta, `src/git.ts`), preferring Git's entry on overlap.
  // Resolves a path from logs or replies to the chat's folder, another project folder, or null.
  function placeOf(input) {
    const relative = kit.relative(input);
    if (relative) return { path: relative, folder: home.scope()?.folder || null };
    const value = String(input || '').replace(/\\/g, '/');
    for (const other of otherFolders(poly, home.scope()?.folder || '')) {
      const root = String(other.path).replace(/\/+$/, '');
      const rest = value.startsWith(`${root}/`) ? value.slice(root.length + 1) : '';
      if (rest && !rest.split('/').some(part => !part || part === '.' || part === '..')) return { path: rest, folder: root };
    }
    return null;
  }
  const trimmed = path => String(path || '').replace(/\/+$/, '');
  const turnHeader = record => record.type === 'turn' && record.cause !== 'import';
  function lastTurnFiles(records) {
    const turn = records.findLast(turnHeader)?.turn;
    if (!turn) return null;
    const files = new Map();
    const trees = [];
    for (const record of records) {
      if (record.type === 'meta' && record.turnFiles?.turn === turn) trees.push(...(record.turnFiles.trees || []));
      const changed = record.type === 'step' && record.turn === turn && record.kind === 'file-change' ? record.files
        : record.type === 'meta' && record.turnFiles?.turn === turn ? record.turnFiles.files : null;
      for (const file of changed || []) {
        const place = placeOf(file.to || file.path) || { path: file.to || file.path, folder: null };
        files.set(`${place.folder || ''}|${place.path}`, { ...file, ...place });
      }
    }
    // Each file's folder's trees at the turn's start and end, where Git read them (`turnFiles`).
    for (const file of files.values()) {
      const tree = trees.find(one => trimmed(one.folder) === trimmed(file.folder || home.scope()?.folder));
      if (tree) file.turnRef = `${tree.from}..${tree.to}`;
    }
    return [...files.values()];
  }
  // A long turn's header, edits and Git snapshots need not fit together in the live tail. Ask the log index for just
  // those fields, once per change, while this view is open. A busy older remote still offers paged reads by seq.
  let lastRead = null;
  async function readTurn(chat, request, tail) {
    const path = `/api/chats/${encodeURIComponent(chat.id)}?window=1`;
    try {
      const rows = [];
      if (chat.changesSeq != null) {
        let after = 0;
        for (;;) {
          const page = await poly.get(`${path}&changes=last&after=${after}`);
          if (lastRead !== request) return;
          rows.push(...page.records);
          if (!page.more) break;
          const next = page.records.at(-1)?.seq;
          if (!(next > after)) throw new Error('Could not read the next page of changes.');
          after = next;
        }
      } else {
        let before = tail.at(-1).seq + 1;
        for (;;) {
          const page = await poly.get(`${path}&before=${before}`);
          if (lastRead !== request) return;
          const selected = page.records.filter(record => turnHeader(record) || record.turnFiles || record.kind === 'file-change');
          rows.unshift(...selected.map(({ type, turn, kind, turnFiles, files }) => ({ type, turn, kind, turnFiles,
            files: files?.map(({ path, to, kind, added, removed }) => ({ path, to, kind, added, removed })) })));
          if (!page.more || selected.some(turnHeader)) break;
          const next = page.records[0]?.seq;
          if (!next || next >= before) throw new Error('Could not read the previous page of changes.');
          before = next;
        }
      }
      request.records = rows;
    } catch (error) { request.error = error.message; }
    if (lastRead === request && view === 'last' && poly.state.chatId === chat.id) render();
  }
  function renderLastTurn() {
    const { chat, chatId, more } = poly.state;
    let records = chat && chat.id === chatId ? poly.state.records || [] : [];
    if (more && records.length && chat.changesSeq !== 0 && !records.some(turnHeader)) {
      const key = `${chat.id}:${chat.changesSeq ?? chat.lastSeq}`;
      if (lastRead?.key !== key && visible) {
        lastRead = { key };
        void readTurn(chat, lastRead, records);
      }
      if (lastRead?.key !== key || !lastRead.records) {
        const stateKey = lastRead?.key === key && lastRead.error ? `err:${lastRead.error}` : 'loading';
        if (lastTurnKey === stateKey) return;
        lastTurnKey = stateKey;
        if (lastRead?.key === key && lastRead.error) replaceBody([line(lastRead.error), button('Retry', 'btn', () => { lastRead = null; lastTurnKey = null; render(); })]);
        else replaceBody([line('Loading…')]);
        return;
      }
      records = lastRead.records;
    } else lastRead = null;
    const all = lastTurnFiles(records);
    const files = all && (allLastRepositories ? all : all.filter(file => (file.folder || home.scope()?.folder) === folder()));
    if (!files) {
      if (lastTurnKey === 'none') return;
      lastTurnKey = 'none';
      replaceBody([line('No turn yet')]);
      return;
    }
    if (!files.length) {
      if (lastTurnKey === 'empty') return;
      lastTurnKey = 'empty';
      replaceBody([line('The last turn changed no files')]);
      return;
    }
    // All repos: each row names its repository after the file's name, as the picker names it, muted, as VS Code's
    // Source Control list puts a file's place after its name; kept whole where the file's folders are cut.
    const repos = allLastRepositories ? repositories() : [];
    const repoOf = file => (repos.length > 1 && file.folder ? repos.find(repo => trimmed(repo.path) === trimmed(file.folder)) : null);
    const listKey = `files:${folder() || ''}|${allLastRepositories ? 1 : 0}|${repos.map(r => `${r.path}=${r.name || ''}`).join(',')}|${files.map(file => `${file.folder || ''}:${file.path}:${file.kind || ''}:${file.to || ''}:${file.turnRef || ''}:${file.added ?? ''}:${file.removed ?? ''}`).join('\n')}`;
    if (lastTurnKey === listKey) return;
    lastTurnKey = listKey;
    // Drawn again at each of the chat's events: the rows that read the same stay in the page, and with them a press under
    // way. What a row's click opens is in its markup (its folder, path and the turn's trees), read when it is pressed.
    replaceBody(files.map(file => {
      const code = file.kind === 'add' ? 'A' : file.kind === 'delete' ? 'D' : file.to ? 'R' : 'M';
      const node = make('div', 'wb-row wb-change');
      node.dataset.state = STATE[code];
      const open = button(null, 'wb-change-open', event => {
        const at = event.currentTarget.dataset;
        openChangedFile({ folder: at.folder || null, path: at.path, turnRef: at.ref || null });
      });
      Object.assign(open.dataset, { folder: file.folder || '', path: file.path, ref: file.turnRef || '' });
      open.title = `${WORD[code]} · ${file.folder ? `${file.folder}/` : ''}${file.path}`;
      const where = cutPath(file.path);
      const repo = repoOf(file);
      if (repo) where.append(make('span', 'wb-repo', repo.name || repo.path));
      open.append(make('span', 'wb-code', code), where);
      if (Number.isFinite(file.added) || Number.isFinite(file.removed)) open.append(counts(file.added, file.removed));
      node.append(open);
      return node;
    }), true);
  }
  async function openChangedFile(file) {
    if (disabled()) return;
    const scope = kit.scope();
    const where = file.folder || home.scope()?.folder;
    // Open a read-only diff of the turn's change between its start and end tree snapshots for this file.
    if (file.turnRef) { openDiff({ source: 'turn', ref: file.turnRef, folder: where, reveal: file.path }); return; }
    try {
      const result = await poly.get(kit.api('/api/git', { folder: where }, scope));
      if (scope.key !== kit.scope()?.key || disabled()) return;
      const repo = repoOf(result);
      if (repo?.error) throw new Error(repo.error);
      const changed = repo?.changes?.find(change => change.path === file.path);
      if (!changed) { kit.openFile(file.path, { folder: where }); return; }
      openDiff({ path: changed.path, staged: changed.code[1] === ' ' && changed.code[0] !== '?', folder: where });
    } catch (error) { shell.fail(error); }
  }
  // Commits: on a branch off its base, shows "Committed on {branch}", files changed against the base, and commits since
  // it; otherwise lists recent commits. Clicking a commit subject opens its multi-file diff tab (hash opens on GitHub);
  // "View branch diff" opens the full branch diff against its base.
  function commitCard(commit) {
    const card = make('div', 'wb-commit-row');
    card.dataset.hash = commit.hash;
    if (commit.url) card.dataset.url = commit.url;
    const hash = commit.url ? button(commit.shortHash, 'wb-hash', () => poly.open('browser', { url: commit.url }).catch(shell.fail)) : make('code', 'wb-hash', commit.shortHash);
    if (commit.url) hash.title = 'Open on GitHub';
    const subject = button(commit.subject, 'wb-commit-subject', () => openDiff({ source: 'commit', ref: commit.hash }));
    subject.title = 'View changes';
    card.append(subject, make('span', 'wb-caption', `${commit.author} · ${poly.ui.time(commit.date)}`), hash);
    return card;
  }
  function renderCommits(repo, keepScroll = false) {
    const base = repo.base;
    const pick = baseControl(repo);
    if (base?.files && base.commits && !base.files.length && !base.commits.length) {
      const top = make('div', 'wb-section');
      top.append(make('span', 'spacer'), pick);
      replaceBody([top, line(`No commits since ${base.ref}`)], keepScroll);
      return;
    }
    if (base?.files && base.commits) {
      const diffBtn = button('View branch diff', 'wb-link', () => openDiff({ source: 'base', ref: base.ref }));
      diffBtn.dataset.ref = base.ref;
      const parts = [section(`Committed on ${repo.branch}`, base.files.length, [pick, ...(base.files.length ? [diffBtn] : [])])];
      for (const file of base.files) {
        const code = file.code === '??' ? '?' : file.code[0];
        const row = changeRow(file, code, () => openDiff({ path: file.path, against: base.ref }), []);
        row.dataset.against = base.ref;
        parts.push(row);
      }
      parts.push(...base.commits.map(commitCard));
      replaceBody(parts, keepScroll);
      return;
    }
    const top = make('div', 'wb-section');
    top.append(make('span', 'spacer'), pick);
    if (!repo.commits.length) { replaceBody([top, line('No commits yet')], keepScroll); return; }
    replaceBody([top, ...repo.commits.map(commitCard)], keepScroll);
  }
  // Base branch selector for Commits: "Automatic" (engine default) or any branch from `/api/git/branches`, kept per
  // folder for the session (`chosen`).
  function baseControl(repo) {
    const ref = chosen.get(folder()) || repo.base?.ref || null;
    const node = button(null, 'wb-branch', event => chooseBase(event.currentTarget));
    node.title = 'Select branch';
    node.setAttribute('aria-haspopup', 'menu');
    node.setAttribute('aria-label', ref ? `Base ${ref}, select branch` : 'Select branch');
    node.append(make('span', 'wb-name', ref ? `→ ${ref}` : 'Select branch'), kit.icon('chevron-down'));
    return node;
  }
  async function chooseBase(anchor) {
    const where = folder();
    let list;
    try { list = await poly.get(kit.api('/api/git/branches')); } catch (error) { shell.fail(error); return; }
    const now = chosen.get(where) || null;
    const pick = name => {
      if (name) chosen.set(where, name); else chosen.delete(where);
      saveBases();
      read();
    };
    poly.ui.menu(anchor, [
      { label: 'Automatic', checked: !now, run: () => pick(null) },
      '-',
      ...list.branches.filter(name => name !== list.current).map(name => ({ label: name, checked: name === now, run: () => pick(name) })),
    ]);
  }

  // ---- Git write actions ----------------------------------------------------------------------------------------------
  let busy = false;
  async function act(run) {
    if (busy) return undefined;
    busy = true;
    root.classList.add('wb-busy');
    try { return await run(); }
    catch (error) { shell.fail(error); return undefined; }
    finally {
      busy = false;
      root.classList.remove('wb-busy');
      await read();
    }
  }
  const write = (what, paths) => act(() => poly.post(kit.api(`/api/git/${what}`), { paths }));
  // Each address below is made before its question: the window may go to another project's chat while it stands.
  async function revert(files) {
    const url = kit.api('/api/git/revert');
    const one = files.length === 1 ? files[0] : null;
    const ok = await poly.ui.confirm(one
      ? { title: `Discard changes to ${kit.base(one.path)}?`, body: one.code === '??' ? 'It is a new file: discarding deletes it.' : 'Its uncommitted changes are discarded.', confirm: 'Discard', danger: true }
      : { title: `Discard changes to ${files.length} files?`, body: 'Their uncommitted changes are discarded, and new files are deleted.', confirm: 'Discard', danger: true });
    if (!ok) return;
    await act(() => poly.post(url, { paths: files.map(file => file.path) }));
    kit.emit('disk');
  }
  // Focused strictly on commit actions; remote Sync/Pull/Push/Fetch/Create PR live in the Sync bar.
  const currentRepo = () => repoOf(readings.get(folder())?.result);
  function decide(repo = currentRepo()) {
    if (!repo?.available) return { label: 'Commit', disabled: true, why: 'Not a Git repository' };
    const conflicts = repo.changes.filter(file => CONFLICTED.has(file.code)).length;
    const staged = repo.changes.filter(file => !CONFLICTED.has(file.code) && !' ?'.includes(file.code[0])).length;
    const text = message.value.trim();
    if (draft().amending) return { label: 'Amend', why: text ? 'Amend the last commit with this message' : 'Amend the last commit, its message kept' };
    if (conflicts) return { label: 'Commit', disabled: true, why: 'Resolve the conflicts before committing' };
    if (repo.totalChanges) {
      if (!text) return { label: 'Commit', disabled: true, why: 'Write a message to commit' };
      return { label: 'Commit', why: staged ? `Commit ${staged} staged ${staged === 1 ? 'file' : 'files'}` : 'Commit all changes' };
    }
    return { label: 'Commit', disabled: true, why: 'Nothing to commit' };
  }
  function drawPrimary(repo = currentRepo()) {
    const step = decide(repo);
    commitButton.textContent = step.label;
    commitButton.disabled = Boolean(step.disabled) || busy;
    for (const half of [commitButton, commitMenu]) half.classList.toggle('btn-primary', !commitButton.disabled);
    commitButton.title = step.why;
    message.placeholder = draft().amending ? 'Message (empty keeps the last one)' : 'Message';
  }
  // Commit (staged changes, or all changes if nothing is staged), plus commit-and-push, new branch, or amend — all run
  // via the user's Git in the engine.
  async function commit({ push = false, branch = null, amend = false, all = false }) {
    const own = draft();
    const text = own.text.trim();
    if (!text && !amend) { message.focus(); poly.ui.toast('Write a message to commit.'); return; }
    const repo = currentRepo();
    const staged = repo ? repo.changes.filter(file => !CONFLICTED.has(file.code) && !' ?'.includes(file.code[0])).length : 0;
    const done = await act(() => poly.post(kit.api('/api/git/commit'), {
      message: text, includeUnstaged: all || !staged, push, ...(branch ? { branch } : {}), ...(amend ? { amend: true } : {}),
    }));
    if (!done?.committed) return;
    Object.assign(own, { text: '', amending: false });
    render();
    if (done.pushError) shell.fail(`Committed, but push failed: ${done.pushError}`);
    else poly.ui.toast(amend ? 'Amended' : done.pushed ? 'Committed and pushed' : 'Committed');
  }
  // Pure native Git update from base: fetch remote base (when present) and merge it into the current checkout,
  // handing any merge conflicts directly to the existing Conflicts UI without sending anything to an agent.
  async function updateFromBase(baseRef) {
    const result = await act(() => poly.post(kit.api('/api/git/update-base'), baseRef ? { base: baseRef } : {}));
    if (!result) return;
    kit.emit('disk');
    if (result.status === 'conflicts') {
      poly.ui.toast(`Merge conflicts with ${result.base}${result.conflicts ? ` (${result.conflicts} ${result.conflicts === 1 ? 'file' : 'files'})` : ''}. Resolve in Changes or abort.`);
    } else if (result.status === 'up-to-date') {
      poly.ui.toast(`Already up to date with ${result.base}`);
    } else {
      poly.ui.toast(`Updated from ${result.base}`);
    }
  }
  // Fetch, Push (setting upstream if unset), Pull, Sync, and Force push, each with a status toast; Pull and Sync
  // refresh open file tabs since they update working-tree files.
  async function remote(what, words, disk = false) {
    const done = await act(() => poly.post(kit.api(`/api/git/${what}`), {}).then(() => true));
    if (!done) return;
    poly.ui.toast(words);
    if (disk) kit.emit('disk');
  }
  // Focused Commit ⌄ menu: commit variants only (Sync/Pull/Push/Fetch/Create PR live in the Sync bar).
  async function gitMenu(anchor) {
    const repo = currentRepo();
    const text = Boolean(message.value.trim());
    const changes = Boolean(repo?.totalChanges);
    const staged = repo ? repo.changes.some(file => !CONFLICTED.has(file.code) && !' ?'.includes(file.code[0])) : false;
    const unstaged = repo ? repo.changes.some(file => !CONFLICTED.has(file.code) && file.code[1] !== ' ') : false;
    const remoteThere = Boolean(repo?.upstream || repo?.origin);
    const needText = changes && !text ? 'Write a message to commit' : !changes ? 'Nothing to commit' : null;
    poly.ui.menu(anchor, [
      { label: 'Commit', key: '⌘⏎', disabled: Boolean(needText), title: needText, run: () => commit({}) },
      ...(remoteThere ? [{ label: 'Commit & push', disabled: Boolean(needText), title: needText, run: () => commit({ push: true }) }] : []),
      ...(staged && unstaged ? [{ label: 'Commit all', disabled: !text, run: () => commit({ all: true }) }] : []),
      { label: 'Commit to new branch…', disabled: Boolean(needText), title: needText, run: () => commitToBranch() },
      { label: draft().amending ? 'Stop amending' : 'Amend', disabled: !repo?.commits?.length && !draft().amending, run: () => {
        draft().amending = !draft().amending;
        render();
        if (draft().amending) message.focus();
      } },
    ]);
  }
  async function commitToBranch() {
    const url = kit.api('/api/git/commit');
    const branch = await askBranch('Commit to a new branch');
    if (branch && url === kit.api('/api/git/commit')) await commit({ branch });
  }
  // Continue an in-progress merge or rebase once conflicts are resolved (`git merge --continue` / `git rebase --continue`).
  async function proceed(kind) {
    await act(() => poly.post(kit.api('/api/git/continue'), { kind }));
    kit.emit('disk');
  }
  // Confirm before aborting an in-progress merge or rebase via the user's Git.
  async function abort(kind) {
    const url = kit.api('/api/git/abort');
    const ok = await poly.ui.confirm({ title: `Abort ${kind}?`, body: `This cancels the ${kind} in progress and can discard conflict resolutions made during this ${kind}.`, confirm: `Abort ${kind}`, danger: true });
    if (!ok) return;
    await act(() => poly.post(url, { kind }));
    kit.emit('disk');
  }
  // Reuse Checks' "Create pull request" dialog (`checks.js` `createPullRequest`) and refresh Git once created.
  async function pullRequest() {
    const repo = currentRepo();
    const made = await createPullRequest(poly, kit, { title: repo?.commits?.[0]?.subject || '' }).catch(shell.fail);
    if (made) await read();
  }
  // A new branch's name, begun with Settings' Branch prefix, the caret after it (`poly.ui.prompt` selects it all, so that
  // typing would take the prefix out).
  function askBranch(title) {
    const field = make('input', 'input');
    Object.assign(field, { value: String(poly.store.get('branch-prefix', '') || '').trim(), placeholder: 'Branch name', autocomplete: 'off', spellcheck: false });
    return shell.dialog({ title, body: field, submit: 'Save', onSubmit: () => field.value.trim(),
      onOpen: () => { field.focus(); field.setSelectionRange(field.value.length, field.value.length); } });
  }
  async function newBranch() {
    const url = kit.api('/api/git/branch');
    const name = await askBranch('New branch');
    if (!name) return;
    // Refused while a turn runs in the folder, and in Git's own words when local changes are in the way.
    await act(() => poly.post(url, { name, create: true }));
    kit.emit('disk');
  }

  // ---- Diff tabs (single file and multi-file source views) ------------------------------------------------------------
  // Diffs against the index ("· Staged"), working tree ("· Changes"), or base branch ("· {base}") for the chat folder
  // or a secondary project folder. Multi-file source tabs display all files for a source (unstaged, staged, branch vs.
  // base, or a single commit from `/api/git/patch`) in one scrollable view with collapsible file sections, Jump to file,
  // and Collapse all diffs. Last turn and direct file links open single-file tabs.
  let diffs = [];               // the diff tabs of the folder on screen
  let current = null;
  const diffsKey = key => `workbench.diffs.${key}`;
  const keepFolds = tab => poly.store.set(`review-folds.${tab.id}`, [...tab.collapsed]);
  const restoreFolds = tab => ({ ...tab, collapsed: new Set(poly.store.get(`review-folds.${tab.id}`, [])) });
  const SOURCES = { unstaged: 'Changes', staged: 'Staged changes', base: 'Branch', commit: 'Commit', turn: 'Last turn' };
  const saveDiffs = () => {
    if (current) poly.store.set(diffsKey(current), diffs.map(tab => (tab.source ? { source: tab.source, folder: tab.folder, ...(tab.ref ? { ref: tab.ref } : {}) }
      : { path: tab.path, staged: tab.staged, ...(tab.against ? { base: true, ref: tab.against } : {}), ...(tab.folder ? { folder: tab.folder } : {}) })));
  };
  function diffTab(spec, scope) {
    // Per-tab diff cache: latest response, parsed files, and collapsed file states.
    const kept = { scope, el: null, mounted: false, leaving: false, result: null, files: [], expand: new Map(), collapsed: new Set(), full: false };
    if (spec.source) {
      const where = spec.folder || scope.folder;
      return restoreFolds({ ...kept, id: `diff:all:${spec.source}:${scope.key}|${where === home.scope()?.folder ? '' : `${where}|`}${spec.ref || ''}`, source: spec.source, ref: spec.ref || null, path: null, staged: false, folder: where, against: null });
    }
    const { path, staged = false, against = null } = spec;
    const where = spec.folder || scope.folder;
    // The chat's own id, as a file's tab has (`files.js`, `docFor`).
    const identity = where === home.scope()?.folder ? path : `${where}/${path}`;
    const id = against ? `diff:base:${scope.key}|${identity}` : `diff:${staged ? 'staged' : 'changes'}:${scope.key}|${identity}`;
    return restoreFolds({ ...kept, id, path, staged: Boolean(staged) && !against, folder: where, against, source: null, ref: null });
  }
  const titleOf = tab => {
    if (tab.source === 'commit') return `${SOURCES.commit} ${String(tab.ref).slice(0, 7)}`;
    if (tab.source === 'base') return tab.ref ? `${SOURCES.base} → ${tab.ref}` : SOURCES.base;
    if (tab.source) return SOURCES[tab.source];
    return `${kit.base(tab.path)} · ${tab.against || (tab.staged ? 'Staged' : 'Changes')}`;
  };
  const tabOf = tab => ({
    id: tab.id, kind: 'diff', title: titleOf(tab),
    mount: el => {
      tab.mounted = true;
      el.append(diffElement(tab));
      loadDiff(tab);
    },
    closing: () => {
      tab.resize?.disconnect();
      if (!tab.leaving) { diffs = diffs.filter(other => other !== tab); queueMicrotask(saveDiffs); }
      return true;
    },
    // Right-clicking a changed file's diff tab shows Files' context menu, matching its sidebar row.
    menu: () => (tab.path && !tab.source ? poly.workbench?.fileMenu?.(tab.path, { folder: tab.folder || selectedScope()?.folder }) : null),
    // ⇧⌘T reopens the same diff freshly loaded and returns its tab id.
    reopen: () => openDiff(tab.source ? { source: tab.source, ref: tab.ref, folder: tab.folder } : { path: tab.path, staged: tab.staged, folder: tab.folder, against: tab.against }) ?? null,
  });
  function openDiff(spec) {
    const scope = kit.scope();
    if (!scope) return;
    // Sync tab scope before opening (`setScope`) so a diff opened right after creating or switching a chat belongs to
    // that chat alongside its other diffs.
    setScope();
    const fresh = diffTab(spec, scope);
    let tab = diffs.find(other => other.id === fresh.id);
    if (spec.reveal) (tab || fresh).reveal = spec.reveal;
    if (!tab) { tab = fresh; diffs.push(tab); saveDiffs(); }
    else {
      if (fresh.against && fresh.against !== tab.against) { tab.against = fresh.against; saveDiffs(); }
      if (tab.mounted) loadDiff(tab);
    }
    return poly.tabs.open(tabOf(tab));
  }
  // Diff tab toolbar: path (or "{n} files changed +a −b") on the left; Viewed, Open file, Jump to file / Fold (for
  // multi-file tabs), and ⋯ for display options (layout, wrap, whitespace, word diffs) on the right, using icon buttons
  // with tooltips.
  function diffElement(tab) {
    if (tab.el) return tab.el;
    if (!reviewSheet) {
      reviewSheet = document.createElement('link');
      reviewSheet.rel = 'stylesheet'; reviewSheet.href = './final-review/review.css'; document.head.append(reviewSheet);
    }
    tab.el = make('div', 'wb-doc');
    tab.content = make('div', 'wb-doc-body wb-diff');
    tab.foot = make('div', 'wb-diff-bar');
    tab.facts = make('span', 'wb-foot-facts');
    tab.facts.title = tab.source ? titleOf(tab) : tab.path;
    const tools = make('span', 'wb-diff-tools');
    tab.foot.append(tab.facts, tools);
    if (!tab.source) {
      tools.append(viewedControl(tab, tab.path));
      tab.openFile = iconButton('file', 'Open file', () => kit.openFile(tab.path, { folder: tab.folder }));
      tab.openFile.hidden = true;
      tools.append(tab.openFile);
    } else {
      tab.jump = iconButton('search', 'Jump to file', () => jumpTo(tab));
      tab.jump.setAttribute('aria-haspopup', 'menu');
      tab.fold = iconButton('chevron-up', 'Collapse all diffs', () => foldAll(tab));
      tools.append(tab.jump, tab.fold);
    }
    tools.append(displayOptions(tab));
    showControls(tab);
    tab.el.append(tab.foot, tab.content);
    tab.resize = new ResizeObserver(() => {
      const wide = tab.content.clientWidth >= 700;
      if (tab.content.clientWidth && wide !== tab.wide) {
        tab.wide = wide;
        if (poly.store.get('diff-layout', 'unified') === 'auto' && tab.result) draw(tab, tab.result);
      }
    });
    tab.resize.observe(tab.content);
    return tab.el;
  }
  // ⋯ menu: persistent diff display preferences (`diff-layout`, `diff-wrap`, `diff-whitespace`, `diff-words`), Load
  // full file(s), and (for source tabs) Copy git apply command.
  function displayOptions(tab) {
    const prefer = (key, value) => { poly.store.set(key, value); shell.emit('prefs', { key }); };
    const more = iconButton('more', 'Diff options', () => {
      const layout = poly.store.get('diff-layout', 'unified');
      const on = key => poly.store.get(key, false) === true;
      poly.ui.menu(more, [
        { heading: 'Layout' },
        ...[['unified', 'Unified'], ['split', 'Split'], ['auto', 'Split when wide']].map(([value, label]) => ({ label, checked: layout === value, run: () => prefer('diff-layout', value) })),
        '-',
        { label: 'Word wrap', checked: on('diff-wrap'), run: () => prefer('diff-wrap', !on('diff-wrap')) },
        { label: 'Hide white space', checked: on('diff-whitespace'), run: () => prefer('diff-whitespace', !on('diff-whitespace')) },
        { label: 'Word diffs', checked: on('diff-words'), run: () => prefer('diff-words', !on('diff-words')) },
        ...(tab.files.some(expandable) ? ['-', { label: tab.source ? 'Load full files' : 'Load full file', checked: tab.full, run: () => loadFull(tab, !tab.full) }] : []),
        ...(tab.source ? ['-', { label: 'Copy git apply command', run: async () => {
          try {
            const { command } = await poly.get(kit.api('/api/git/apply-command', { ...sourceOf(tab), folder: tab.folder }, tab.scope));
            await navigator.clipboard.writeText(command); poly.ui.toast('Copied git apply command');
          } catch (error) { shell.fail(error); }
        } }] : []),
      ]);
    });
    more.setAttribute('aria-haspopup', 'menu');
    tab.options = more;
    return more;
  }
  // The bar's controls show where they act: files to jump to or fold, a file to open.
  function showControls(tab) {
    if (!tab.jump) return;
    tab.jump.hidden = tab.fold.hidden = !tab.files.length;
    const folding = tab.files.some(file => !tab.collapsed.has(file.path));
    tab.fold.replaceChildren(kit.icon(folding ? 'chevron-up' : 'chevron-down'));
    tab.fold.title = folding ? 'Collapse all diffs' : 'Expand all diffs';
    tab.fold.setAttribute('aria-label', tab.fold.title);
  }
  async function loadDiff(tab) {
    const ask = (tab.asks || 0) + 1;
    tab.asks = ask;
    // With Git-based diffs off the foot goes too: it says and acts on a diff no longer shown.
    tab.foot.hidden = disabled();
    if (disabled()) {
      Object.assign(tab, { result: null, files: [] }); showControls(tab);
      tab.content.replaceChildren(line('Git-based diffs are disabled.'));
      return;
    }
    // Missing worktree: skip reading Git and display the restore placeholder instead.
    if (unread()) {
      Object.assign(tab, { result: null, files: [] });
      showControls(tab);
      tab.content.replaceChildren(...(held().words ? [make('p', 'wb-held', held().words)] : []));
      tab.facts.textContent = tab.source ? titleOf(tab) : tab.path;
      return;
    }
    try {
      const params = tab.source ? { source: tab.source, ref: tab.ref || undefined, folder: tab.folder }
        : { path: tab.path, staged: tab.staged ? 1 : undefined, base: tab.against || undefined, folder: tab.folder || undefined };
      const ignoreWhitespace = poly.store.get('diff-whitespace', false) === true;
      const words = poly.store.get('diff-words', false) === true;
      const display = (ignoreWhitespace || words) && !/\.(pdf|png|jpe?g|gif|webp|bmp|ico|avif)$/i.test(tab.path || '');
      const result = await poly.get(display
        ? kit.api('/api/git/review-display', { ...sourceOf(tab), path: tab.path, folder: tab.folder, ignoreWhitespace: ignoreWhitespace ? 1 : undefined, words: words ? 1 : undefined }, tab.scope)
        : kit.api(tab.source ? '/api/git/patch' : '/api/git/diff', params, tab.scope));
      if (ask !== tab.asks) return;
      const nextIgnoreWhitespace = display && ignoreWhitespace;
      const prev = tab.result;
      const unchanged = Boolean(prev)
        && tab.ignoreWhitespace === nextIgnoreWhitespace
        && prev.diff === result.diff
        && prev.code === result.code
        && Boolean(prev.truncated) === Boolean(result.truncated)
        && prev.words === result.words
        && Boolean(prev.wordsTruncated) === Boolean(result.wordsTruncated)
        && Boolean(prev.directory) === Boolean(result.directory)
        && prev.originalPath === result.originalPath
        && ((prev.images || result.images) ? JSON.stringify(prev.images) === JSON.stringify(result.images) : true);
      if (unchanged) {
        if (tab.reveal) {
          const reveal = tab.files.find(file => file.path === tab.reveal);
          tab.reveal = null;
          reveal?.section?.scrollIntoView({ block: 'start' });
        }
        return;
      }
      tab.ignoreWhitespace = nextIgnoreWhitespace;
      tab.wordHighlights = result.words && !result.wordsTruncated ? readWordHighlights(result.words, result.diff) : new Map();
      tab.expand = new Map();
      draw(tab, result);
    } catch (error) {
      if (ask !== tab.asks) return;
      Object.assign(tab, { result: null, files: [] });
      showControls(tab);
      tab.content.replaceChildren(line(!tab.source && error.status === 404 ? 'No changes' : error.message));
      tab.facts.textContent = tab.source ? titleOf(tab) : tab.path;
    }
  }
  // Redraw in place preserving scroll position; if Load full files is on, fetch full file contents for each file.
  function draw(tab, result) {
    preserveScroll(tab.content, () => {
      (tab.source ? drawPatch : drawDiff)(tab, result);
      if (result.wordsTruncated) tab.content.prepend(line('Word differences exceed the preview limit.'));
      if (tab.ignoreWhitespace) tab.content.prepend(line('Show white space to stage or revert individual hunks.'));
    });
    const reveal = tab.reveal && tab.files.find(file => file.path === tab.reveal);
    tab.reveal = null;
    reveal?.section?.scrollIntoView({ block: 'start' });
    if (tab.full) fillFull(tab);
  }
  // Render line numbers, +/− markers, and side-by-side before/after views for changed images.
  const LIMIT = 5000;
  const LARGE = 'This change is large. Only the first part is shown.';
  const sum = (files, field) => files.reduce((total, file) => total + file[field], 0);
  function drawDiff(tab, result) {
    tab.result = result;
    tab.files = [];
    if (tab.openFile) tab.openFile.hidden = /D/.test(result.code || '') || /^deleted file mode /m.test(result.diff || '');
    if (result.images) { showControls(tab); drawImages(tab, result.images); tab.facts.textContent = tab.path; return; }
    if (/\.pdf$/i.test(tab.path || '')) {
      showControls(tab); tab.facts.textContent = tab.path;
      tab.content.replaceChildren(pdfPreview(tab, { target: tab.path, oldPath: result.originalPath || tab.path })); return;
    }
    // One file's diff is one file of Git's, but for a change of type, which Git gives as two.
    tab.files = parsePatch(result.diff).map((file, index) => Object.assign(file, { key: String(index), target: tab.path }));
    showControls(tab);
    const drawn = tab.files.map(file => fileLines(tab, file)).filter(item => item.shown);
    const added = sum(tab.files, 'added');
    const removed = sum(tab.files, 'removed');
    if (added || removed) tab.facts.replaceChildren(counts(added, removed));
    else tab.facts.textContent = tab.path;
    if (!drawn.length) { tab.content.replaceChildren(line(result.directory ? 'This is a new folder. Add its files to Git to review them individually.' : 'No line changes to show. Only file metadata changed.')); return; }
    tab.content.replaceChildren(...drawn.map(item => item.node));
    if (result.truncated || drawn.some(item => item.cut)) tab.content.append(line(LARGE));
  }
  // Multi-file source diff view stacked vertically with "{n} files changed +a −b" in the footer.
  function drawPatch(tab, result) {
    tab.result = result;
    tab.files = parsePatch(result.diff).filter(file => file.path)
      .map(file => Object.assign(file, { key: file.path, target: file.path, section: make('section', 'wb-diff-section') }));
    showControls(tab);
    const count = tab.files.length;
    if (!count) { tab.facts.textContent = titleOf(tab); tab.content.replaceChildren(line('No changes')); return; }
    for (const file of tab.files) drawSection(tab, file);
    tab.facts.replaceChildren(`${count} ${count === 1 ? 'file changed' : 'files changed'} `, counts(sum(tab.files, 'added'), sum(tab.files, 'removed')));
    tab.content.replaceChildren(...tab.files.map(file => file.section));
    if (result.truncated) tab.content.append(line(LARGE));
    if (result.truncated && tab.source === 'unstaged') {
      tab.content.append(button('Copy interactive untracked-file cleanup command', 'wb-link', () => {
        const at = tab.folder || tab.scope.folder;
        const command = `git -C '${at.replace(/'/g, `'\\''`)}' clean -di`;
        navigator.clipboard.writeText(command).then(() => poly.ui.toast('Copied interactive cleanup command'), shell.fail);
      }));
    }
  }
  // File section header: click folds/unfolds its diff, Open file jumps to the editor; shows status, path, and counts.
  function drawSection(tab, file) {
    const open = !tab.collapsed.has(file.path);
    const head = make('div', 'wb-row wb-change wb-diff-file');
    head.dataset.state = STATE[file.code];
    const toggle = button(null, 'wb-change-open', () => {
      if (open) tab.collapsed.add(file.path); else tab.collapsed.delete(file.path);
      keepFolds(tab);
      drawSection(tab, file);
      showControls(tab);
    });
    toggle.setAttribute('aria-expanded', String(open));
    toggle.title = `${WORD[file.code]} · ${file.oldPath !== file.path ? `${file.oldPath} → ` : ''}${file.path}`;
    toggle.append(kit.icon(open ? 'chevron-down' : 'chevron-right'), make('span', 'wb-code', file.code));
    toggle.setAttribute('aria-label', `${open ? 'Collapse' : 'Expand'} ${file.path}`);
    head.append(toggle);
    const name = button(null, 'wb-link', () => kit.openFile(file.path, { folder: tab.folder }));
    name.append(cutPath(file.path)); name.disabled = file.deleted;
    head.append(name, counts(file.added, file.removed));
    head.append(viewedControl(tab, file.path));
    if (!file.deleted) head.append(iconButton('file', 'Open file', () => kit.openFile(file.path, { folder: tab.folder })));
    const parts = [head];
    if (open) {
      if (/\.pdf$/i.test(file.path)) parts.push(pdfPreview(tab, file));
      else {
        const drawn = fileLines(tab, file);
        parts.push(drawn.node, ...(drawn.cut ? [line(LARGE)] : []));
      }
    }
    file.section.replaceChildren(...parts);
  }
  // Jump to file: a menu of the tab's files, a choice unfolding the file and scrolling to it.
  function jumpTo(tab) {
    poly.ui.menu(tab.jump, tab.files.map(file => ({ label: kit.base(file.path), detail: file.path.includes('/') ? file.path.slice(0, file.path.lastIndexOf('/')) : null, mark: fileIcon(kit.base(file.path)), run: () => {
      if (tab.collapsed.delete(file.path)) { keepFolds(tab); drawSection(tab, file); showControls(tab); }
      file.section.scrollIntoView({ block: 'start' });
    } })));
  }
  function foldAll(tab) {
    const fold = tab.files.some(file => !tab.collapsed.has(file.path));
    for (const file of tab.files) {
      if (fold) tab.collapsed.add(file.path); else tab.collapsed.delete(file.path);
      drawSection(tab, file);
    }
    keepFolds(tab);
    showControls(tab);
  }
  // Per-file state inside a diff tab: full file sides once loaded (`contents`), loading/error state, expanded unchanged
  // gaps (keyed by new-file start line), and its container element. Reset on `loadDiff`.
  const expandOf = (tab, file) => {
    if (!tab.expand.has(file.key)) tab.expand.set(file.key, { contents: null, loading: false, failed: null, open: new Map(), node: null });
    return tab.expand.get(file.key);
  };
  function redrawFile(tab, file) {
    const old = tab.expand.get(file.key)?.node;
    if (old?.isConnected) old.replaceWith(fileLines(tab, file).node);
  }
  // Load full old/new file contents (`GET /api/git/contents`, `GitContents`) to expand hidden context lines, verifying
  // via `reproducesPatch` that the file has not changed since the diff was generated.
  const sourceOf = tab => (tab.source ? { source: tab.source, ref: tab.ref || undefined }
    : tab.against ? { source: 'base', ref: tab.against } : { source: tab.staged ? 'staged' : 'unstaged' });
  async function contentsOf(tab, file) {
    const state = expandOf(tab, file);
    if (state.contents || state.loading) return;
    Object.assign(state, { loading: true, failed: null });
    redrawFile(tab, file);
    let sides = null;
    let failed = null;
    try {
      const params = { path: file.target, oldPath: file.oldPath !== file.target ? file.oldPath : undefined, ...sourceOf(tab), folder: tab.folder || undefined };
      const answer = await poly.get(kit.api('/api/git/contents', params, tab.scope));
      sides = { old: splitLines(answer.oldContents), new: splitLines(answer.newContents) };
      if (!reproduces(file, sides)) { sides = null; failed = 'This file changed since the diff was loaded. Refresh the diff to expand it.'; }
    } catch {
      failed = 'Couldn’t load unchanged lines. Click the expander to try again.';
    }
    if (tab.expand.get(file.key) !== state) return;
    Object.assign(state, { loading: false, contents: sides, failed });
    redrawFile(tab, file);
  }
  function expandGap(tab, file, from, amount = 20) {
    const state = expandOf(tab, file);
    state.open.set(from, (state.open.get(from) || 0) + amount);
    if (state.contents) redrawFile(tab, file); else contentsOf(tab, file);
  }
  // Load full files: every file read whole, one after another, each drawn as it comes; off again, hunks alone.
  function loadFull(tab, on) {
    tab.full = on;
    if (!on) for (const state of tab.expand.values()) state.open.clear();
    if (tab.result) draw(tab, tab.result);
  }
  async function fillFull(tab) {
    const { result } = tab;
    for (const file of tab.files) {
      if (!tab.full || tab.result !== result) return;
      if (expandable(file)) await contentsOf(tab, file);
    }
  }
  // Stage, unstage, or revert a single hunk via `git apply` in the engine (`POST /api/git/hunk`, `HunkInput`) using the
  // file's header and that hunk. Working-tree diffs stage or revert; index diffs unstage; base, commit and Last turn
  // diffs are read-only.
  const HUNK_WORDS = { stage: 'Stage', unstage: 'Unstage', revert: 'Revert' };
  function hunkActions(tab) {
    const { source } = sourceOf(tab);
    if (tab.ignoreWhitespace) return [];
    return source === 'staged' ? ['unstage'] : source === 'unstaged' ? ['stage', 'revert'] : [];
  }
  // Confirm before reverting a hunk, matching whole-file revert.
  async function hunkAction(tab, file, hunk, action) {
    if (action === 'revert' && !await poly.ui.confirm({ title: 'Revert changes?', body: 'This action removes all of these changes.', confirm: 'Revert', danger: true })) return;
    const patch = `${[...file.header, hunk.text, ...hunk.lines].join('\n')}\n`;
    await act(() => poly.post(kit.api('/api/git/hunk', { folder: tab.folder }, tab.scope), { path: file.target, patch, action }));
    if (action === 'revert') kit.emit('disk');
  }
  // Match review findings from the chat's last review (`ChatState.review`) to this file by absolute path.
  const reviewTarget = () => poly.state.chat?.review?.target ?? poly.state.records?.find(record => record.type === 'turn' && record.turn === poly.state.chat?.review?.turn)?.review;
  function findingsOf(tab, path) {
    const chat = poly.state.chat;
    if (!path || !chat || chat.id !== poly.state.chatId || tab.scope.param[0] !== 'chatId' || tab.scope.param[1] !== chat.id) return [];
    const target = reviewTarget();
    const source = sourceOf(tab);
    const matches = target?.type === 'uncommittedChanges' ? ['unstaged', 'staged'].includes(source.source)
      : target?.type === 'baseBranch' && source.source === 'base' && source.ref === target.branch;
    if (!matches) return [];
    const absolute = tab.folder ? `${tab.folder}/${path}` : null;
    return (chat.review?.findings || []).filter(finding => typeof finding?.path === 'string' && Number.isFinite(finding.start) && Number.isFinite(finding.end)
      && (absolute ? finding.path === absolute : kit.relative(finding.path) === path));
  }
  // A finding's words are Markdown, as Codex writes them: drawn by the conversation's own renderer (`conversation.js`,
  // `renderMarkdown`), loaded on first use as Files loads it, so that Changes stands without it; until it is there, or
  // where it fails to load, they stand as plain text.
  let markdown = null;
  const renderer = () => (markdown ||= import('../conversation.js').then(module => module.renderMarkdown));
  // Render each finding inline under the last visible line in its range (in the same box style as line comments), or at
  // the top of the file if its lines are outside the diff so none is lost. `cwd` is the reviewed folder.
  function placeFindings(lines, at, findings, cwd) {
    const loose = [];
    const last = new Map();
    for (const finding of findings) {
      let row = null;
      let best = -Infinity;
      for (const [number, node] of at) if (number >= finding.start && number <= finding.end && number > best) { best = number; row = node; }
      const box = make('div', 'wb-diff-form wb-finding');
      box.setAttribute('role', 'note');
      box.append(make('strong', 'wb-diff-label', String(finding.title || '')), make('span', 'wb-caption', finding.start === finding.end ? `Line ${finding.start}` : `Lines ${finding.start}–${finding.end}`));
      if (finding.body) {
        const text = String(finding.body);
        const plain = make('p', 'wb-finding-body', text);
        box.append(plain);
        renderer().then(render => plain.replaceWith(render(text, { cwd }))).catch(() => {});
      }
      if (!row) { loose.push(box); continue; }
      const position = row.closest('.review-split-row') || row;
      (last.get(position) || position).after(box);
      last.set(position, box);
    }
    lines.prepend(...loose);
  }
  // Render one file's diff rows: hunk headers (with Stage/Unstage/Revert when supported), diff lines (supporting inline
  // comments), expandable unchanged-line gaps, and inline review findings.
  function fileLines(tab, file) {
    const lines = make('div', 'wb-diff-lines');
    lines.dataset.wrap = String(poly.store.get('diff-wrap', false) === true);
    const state = expandOf(tab, file);
    state.node = lines;
    lines.addEventListener('click', event => {
      if (event.metaKey || event.ctrlKey) {
        const row = event.target.closest?.('[data-editor-line]');
        if (row && !file.deleted) {
          event.preventDefault();
          kit.openFile(file.target, { folder: tab.folder, line: Number(row.dataset.editorLine) });
          return;
        }
      }
      const comment = event.target.closest?.('.wb-diff-comment[data-line]');
      if (comment) commentOn(tab, file, lines, comment);
    });
    let shown = 0;
    let cut = false;
    const at = new Map();         // rendered diff row by new-file line number (for placing review findings)
    const room = () => { if (shown < LIMIT) return true; cut = true; return false; };
    const add = (kind, left, right, text) => {
      if (!room()) return null;
      const row = make('div', `wb-diff-line ${kind}`);
      if (typeof right === 'number') row.dataset.editorLine = String(right);
      // Clicking a line opens an inline comment box that queues "path:line: comment" for the next message.
      const target = kind === 'del' ? left : right;
      let comment = make('span', 'wb-diff-comment');
      if (['add', 'del', 'context'].includes(kind)) {
        comment = make('button', 'wb-diff-comment', '+');
        comment.type = 'button';
        comment.dataset.line = String(target);
        comment.setAttribute('aria-label', `Comment on line ${target}`);
      }
      row.append(comment, make('span', 'wb-diff-number', String(left)), make('span', 'wb-diff-number', String(right)), make('span', 'wb-diff-sign', kind === 'add' ? '+' : kind === 'del' ? '−' : ''), make('span', 'wb-diff-text', text));
      const words = tab.wordHighlights?.get(file.target)?.[kind === 'del' ? 'old' : 'new']?.get(kind === 'del' ? left : right);
      if (words && words.map(part => part.text).join('') === text) {
        row.lastChild.replaceChildren(...words.map(part => part.changed ? make('mark', '', part.text) : document.createTextNode(part.text)));
      }
      if (poly.store.get('diff-markers', 'color') === 'symbols') {
        if (kind === 'add' || kind === 'del') row.style.background = 'transparent';
      } else row.querySelector('.wb-diff-sign').textContent = '';
      lines.append(row);
      shown += 1;
      if (kind !== 'del' && typeof right === 'number') at.set(right, row);
      return row;
    };
    // Unchanged context lines `from`..`to` (old lines starting at `oldFrom`): rendered directly once loaded and
    // expanded (or with Load full files on), otherwise shown as an expandable "{n} unchanged lines" bar.
    const sides = state.contents;
    const gap = (from, to, oldFrom) => {
      const count = to - from + 1;
      if (count <= 0 || !expandable(file)) return;
      const expanded = sides ? Math.min(count, tab.full ? count : state.open.get(from) || 0) : 0;
      for (let index = 0; index < expanded; index += 1) add('context', oldFrom + index, from + index, sides.new[from - 1 + index] ?? '');
      if (expanded === count) return;
      if (!room()) return;
      const remaining = count - expanded;
      const words = state.loading ? 'Loading unchanged lines…' : state.failed || (remaining <= 20 ? `Show ${remaining} unchanged ${remaining === 1 ? 'line' : 'lines'}` : `Show 20 of ${remaining} unchanged lines`);
      const row = button(null, 'wb-diff-line hunk wb-diff-gap', () => expandGap(tab, file, from));
      row.disabled = state.loading;
      row.append(make('span', 'wb-diff-comment'), make('span', 'wb-diff-number'), make('span', 'wb-diff-number'), make('span', 'wb-diff-sign'), make('span', 'wb-diff-text', words));
      lines.append(row);
      if (remaining > 20) {
        const all = button(`Show all ${remaining} unchanged lines`, 'wb-link', () => expandGap(tab, file, from, Infinity));
        all.disabled = state.loading; lines.append(all);
      }
      shown += 1;
    };
    if (file.binary) add('note', '', '', 'Binary file changed. Its contents are not shown.');
    // Where the next gap starts, in each file: after the last hunk's last line (a side a hunk has none of names the
    // line before it, Git's way of writing an empty side).
    let newNext = 1;
    let oldNext = 1;
    const actions = hunkActions(tab);
    file.hunks.forEach((hunk, index) => {
      gap(newNext, (hunk.newCount ? hunk.newStart : hunk.newStart + 1) - 1, oldNext);
      const head = add('hunk', '', '', hunk.text);
      if (head && hunk.complete && actions.length) {
        const group = make('span', 'wb-hunk-actions');
        for (const action of actions) {
          const node = button(HUNK_WORDS[action], 'wb-hunk-action', () => hunkAction(tab, file, hunk, action));
          node.setAttribute('aria-label', `${HUNK_WORDS[action]} hunk ${index + 1}`);
          group.append(node);
        }
        head.lastChild.append(group);
      }
      let before = hunk.oldStart;
      let after = hunk.newStart;
      for (const text of hunk.lines) {
        if (text.startsWith('+')) { add('add', '', after, text.slice(1)); after += 1; }
        else if (text.startsWith('-')) { add('del', before, '', text.slice(1)); before += 1; }
        else if (text.startsWith(' ')) { add('context', before, after, text.slice(1)); before += 1; after += 1; }
        else add('note', '', '', text.slice(2));
      }
      newNext = (hunk.newCount ? hunk.newStart + hunk.newCount - 1 : hunk.newStart) + 1;
      oldNext = (hunk.oldCount ? hunk.oldStart + hunk.oldCount - 1 : hunk.oldStart) + 1;
    });
    if (sides && file.hunks.length) gap(newNext, sides.new.length, oldNext);
    const layout = poly.store.get('diff-layout', 'unified');
    if (layout === 'split' || (layout === 'auto' && tab.content.clientWidth >= 700 && file.added && file.removed)) {
      lines.dataset.layout = 'split';
      splitRows(lines);
    }
    placeFindings(lines, at, findingsOf(tab, file.target), tab.folder || tab.scope.folder);
    placeComment(tab, file, lines);
    return { node: lines, shown, cut };
  }
  // Changed image preview: before and after side by side (or single side for added/deleted images), with pixel
  // dimensions and file size.
  const size = bytes => (bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);
  function pdfPreview(tab, file) {
    const pictures = make('div', 'wb-diff-images');
    for (const [side, label] of [['old', 'Before'], ['new', 'After']]) {
      const figure = make('figure', 'wb-diff-image');
      const caption = make('figcaption', 'wb-caption', label);
      const preview = make('div'); preview.append(line('Loading PDF…')); figure.append(caption, preview); pictures.append(figure);
      const params = { ...sourceOf(tab), path: file.target, oldPath: file.oldPath, side, folder: tab.folder };
      poly.get(kit.api('/api/git/pdf', { ...params, metadata: 1 }, tab.scope)).then(meta => {
        if (!meta.available) { preview.replaceChildren(line('No file on this side.')); return; }
        const frame = make('iframe', 'wb-pdf'); frame.title = `${label}: ${file.target}`;
        frame.src = poly.url(kit.api('/api/git/pdf', params, tab.scope));
        caption.textContent = `${label} · ${size(meta.bytes)}`; preview.replaceChildren(frame);
      }).catch(error => preview.replaceChildren(line(error.message)));
    }
    return pictures;
  }
  function drawImages(tab, images) {
    const pictures = make('div', 'wb-diff-images');
    for (const [side, label] of [['before', images.after ? 'Before' : 'Deleted'], ['after', images.before ? 'After' : 'Added']]) {
      const picture = images[side];
      if (!picture) continue;
      const figure = make('figure', 'wb-diff-image');
      const frame = make('div', 'wb-diff-frame');
      const facts = make('span', 'wb-diff-facts', size(picture.bytes));
      if (picture.src) {
        const image = make('img');
        image.alt = `${label} version`;
        image.addEventListener('load', () => { facts.textContent = `${image.naturalWidth} × ${image.naturalHeight} · ${size(picture.bytes)}`; });
        image.src = picture.src;
        frame.append(image);
      } else frame.append(line(picture.tooLarge ? 'Too large to preview.' : 'This file is not a readable image.'));
      const caption = make('figcaption', 'wb-caption');
      caption.append(make('span', 'wb-diff-label', label), facts);
      figure.append(frame, caption);
      pictures.append(figure);
    }
    tab.content.replaceChildren(pictures);
  }
  // The comment being written (`tab.comment`) under its line. Each redraw puts it back there, at the file's top where that
  // line is gone, so that a turn's end or the window coming to the front never takes its words.
  function placeComment(tab, file, lines) {
    if (tab.comment?.path !== file.target) return;
    const { at, form } = tab.comment;
    const typing = form.contains(document.activeElement);
    const row = lines.querySelector(at)?.parentElement;
    if (row) (row.closest('.review-split-row') || row).after(form); else lines.prepend(form);
    if (typing) queueMicrotask(() => form.querySelector('textarea').focus({ preventScroll: true }));
  }
  function commentOn(tab, file, lines, pressed) {
    const number = pressed.dataset.line;
    const path = file.target;
    const close = () => { tab.comment?.form.remove(); tab.comment = null; };
    close();
    const form = make('div', 'wb-diff-form');
    const field = make('textarea', 'input');
    field.rows = 2;
    field.placeholder = 'Comment';
    field.setAttribute('aria-label', `Comment on line ${number}`);
    const send = () => {
      const text = field.value.trim();
      if (!text) return;
      poly.composer?.comment({ path: tab.folder ? `${tab.folder}/${path}` : path, line: Number(number), text });
      close();
    };
    field.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); send(); }
      else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
    });
    const buttons = make('div', 'wb-diff-form-actions');
    buttons.append(button('Cancel', 'btn', close), button('Comment', 'btn btn-primary', send));
    form.append(field, buttons);
    tab.comment = { path, form, at: `.wb-diff-line${pressed.parentElement.matches('.del') ? '.del' : ':not(.del)'} > .wb-diff-comment[data-line="${number}"]` };
    placeComment(tab, file, lines);
    field.focus();
  }

  // ---- Switching chats ------------------------------------------------------------------------------------------------
  // Restore the active chat's diff tabs in their saved slots while preserving the departing chat's tab positions.
  // Synced on route changes and before opening a diff (`openDiff`).
  function setScope() {
    const scope = kit.scope();
    const key = scope?.key || null;
    if (key === current) return;
    // Keep any diff tabs already promoted to the active chat (when a new project chat becomes a real chat), updating
    // their ids in place (`diffTab`) just as `files.js` does; close any unpromoted tabs.
    const listed = new Set(scope ? poly.tabs.list().map(item => item.id) : []);
    const staying = diffs.filter(tab => listed.has(tab.id) && poly.tabs.rename(tab.id, diffTab(tab, scope).id));
    diffs = diffs.filter(tab => !staying.includes(tab));
    if (current) saveDiffs();
    for (const tab of diffs) { tab.leaving = true; if (poly.tabs.has(tab.id)) poly.tabs.close(tab.id, { forget: listed.has(tab.id) }); }
    diffs = staying;
    current = key;
    if (!scope) return;
    for (const tab of staying) Object.assign(tab, { id: diffTab(tab, scope).id, scope });
    for (const item of poly.store.get(diffsKey(key), []) || []) {
      let spec = null;
      // Multi-file source tab `{ source, ref }` (base and commit tabs carry their ref).
      if (item && Object.hasOwn(SOURCES, item.source)) {
        if (typeof item.ref === 'string' || item.source === 'unstaged' || item.source === 'staged') spec = { source: item.source, folder: typeof item.folder === 'string' ? item.folder : null, ref: typeof item.ref === 'string' ? item.ref : null };
      } else if (item && typeof item.path === 'string' && !(item.base && typeof item.ref !== 'string')) {
        spec = { path: item.path, staged: Boolean(item.staged), folder: typeof item.folder === 'string' ? item.folder : null, against: item.base ? item.ref : null };
      }
      if (!spec) continue;
      const tab = diffTab(spec, scope);
      diffs.push(tab);
      poly.tabs.open({ ...tabOf(tab), front: false });
    }
    if (staying.length) saveDiffs();
  }
  // Read the active chat's changes immediately on switch so the Changes badge and sidebar count are accurate right
  // away (asking only for lightweight changes unless Changes is visible). Show any cached count in the meantime.
  const onRoute = () => {
    const before = current;
    setScope();
    drawBadge();
    if (current !== before) read(); else render();
  };
  kit.on('route', onRoute);
  // Refresh the folder picker and re-read when project folders change (`index`, `core.js` `takeProjects`).
  poly.on('index', () => {
    if (repositories().map(repo => repo.path).join('\n') !== foldersDrawn) read();
  });
  // Re-render inline review findings in open diff tabs whenever review findings arrive or update.
  let reviewShown = '';
  const reviewKey = () => {
    const chat = poly.state.chat && poly.state.chat.id === poly.state.chatId ? poly.state.chat : null;
    return chat?.review ? `${chat.id}|${chat.review.turn}|${chat.review.findings?.length || 0}|${JSON.stringify(reviewTarget())}` : '';
  };
  // Undo or Reapply of a turn (its `turnPatch` record) changed the folder's files: Changes reads Git again, as VS Code's
  // Source Control reads its status again after any change in the folder.
  let patched = { chat: null, seq: 0 };
  poly.on('chat', () => {
    const scope = kit.scope();
    if (scope && poly.state.chat && poly.state.chat.id === poly.state.chatId) chatFolders.set(poly.state.chatId, home.scope().folder);
    const loaded = poly.state.chat && poly.state.chat.id === poly.state.chatId ? poly.state.chat.id : null;
    // File rewind or redo (`rewind`, `restore`, `rewind-undo` records) modifies working-tree files like Undo: refresh Git.
    const patch = loaded ? poly.state.chat.patchSeq ?? poly.state.records?.findLast(record => record.turnPatch || record.type === 'rewind' || record.type === 'restore' || record.type === 'rewind-undo')?.seq ?? 0 : 0;
    const undone = Boolean(loaded) && patched.chat === loaded && patch > patched.seq;
    patched = { chat: loaded, seq: patch };
    if (undone) changed();
    else if (owed && known(scope)) read();
    else if (known(scope) && scope.folder !== drawn) render();
    else if (view === 'last') { if (lastDrawn) renderLastTurn(); else render(); }
    const shown = reviewKey();
    if (shown !== reviewShown) {
      reviewShown = shown;
      for (const tab of diffs) if (tab.mounted && tab.result) draw(tab, tab.result);
    }
  });
  // React to worktree changes (Local/Worktree toggle, creation, prompt, or restore): read the active folder when
  // Changes becomes visible (unless already read), and refresh both Changes and open diffs after a restore.
  poly.on('worktree', () => {
    const was = wasHeld;
    render();
    if (!was || wasHeld) return;
    if (visible && (poly.state.chatId || !readings.has(folder()))) read();
    else if (poly.state.chatId) for (const tab of diffs) if (tab.mounted) loadDiff(tab);
  });

  // Initialize for whichever chat is active when this module loads lazily.
  onRoute();

  return {
    // The panel's tab, listed by `review.js` first among the panel's tabs, is drawn here once this has arrived.
    mount(el) { el.append(root); render(); },
    // A turn ended, the window came to the front or a file was saved before this arrived: read now, as `changed` does.
    changed,
    reading: chatReading,
    // ⌃⇧G opens the Changes tab.
    open() {
      panel().open('changes');
      read();
    },
    /**
     * Opens Changes at Last turn (when `lastTurn` is set) or Uncommitted, and if `paths` are provided opens the diff of
     * the first path (falling back to its file tab when Git does not list it).
     */
    show({ paths, lastTurn } = {}) {
      view = lastTurn ? 'last' : 'changes';
      panel().open('changes');
      // Drawn at once: a reading of Git already on its way draws only when it lands (`read`).
      render();
      const asked = (paths || []).map(placeOf).filter(Boolean);
      read().then(() => {
        if (!asked.length) return;
        openChangedFile(asked[0]);
      });
    },
  };
}

// ---- Git unified diff parser ----------------------------------------------------------------------------------------
// Git's --word-diff=porcelain: signed runs, and '~' for a newline. No diff algorithm runs in the page.
function readWordHighlights(patch, ordinary) {
  const runs = new Map(), files = new Map();
  let file = null, oldPath = null, group = null, oldParts = [], newParts = [];
  for (const text of patch.split('\n')) {
    if (text.startsWith('diff --git ')) { file = null; group = null; continue; }
    if (!group && text.startsWith('--- ')) { oldPath = named(text.slice(4)).replace(PREFIX, ''); continue; }
    if (!group && text.startsWith('+++ ')) {
      const path = named(text.slice(4)).replace(PREFIX, '');
      file = new Map(); runs.set(path === '/dev/null' ? oldPath : path, file); continue;
    }
    const hunk = HUNK.exec(text);
    if (hunk && file) {
      group = { old: [], new: [] }; file.set(`${hunk[1]}:${hunk[3]}`, group);
      oldParts = []; newParts = []; continue;
    }
    if (!group) continue;
    if (text === '~') {
      if (oldParts.length) group.old.push(oldParts);
      if (newParts.length) group.new.push(newParts);
      oldParts = []; newParts = []; continue;
    }
    const kind = text[0];
    if (kind === ' ' || kind === '-') oldParts.push({ text: text.slice(1), changed: kind === '-' });
    if (kind === ' ' || kind === '+') newParts.push({ text: text.slice(1), changed: kind === '+' });
  }
  for (const file of parsePatch(ordinary)) {
    const result = { old: new Map(), new: new Map() }; files.set(file.path, result);
    for (const hunk of file.hunks) {
      const group = runs.get(file.path)?.get(`${hunk.oldStart}:${hunk.newStart}`);
      if (!group) continue;
      for (const side of ['old', 'new']) {
        let number = side === 'old' ? hunk.oldStart : hunk.newStart, index = 0;
        for (const line of hunk.lines) {
          if (line[0] === '\\' || line[0] === (side === 'old' ? '+' : '-')) continue;
          const parts = group[side][index];
          if (parts && parts.map(part => part.text).join('') === line.slice(1)) { result[side].set(number, parts); index++; }
          number++;
        }
      }
    }
  }
  return files;
}
function splitRows(lines) {
  const rows = [...lines.children];
  const pair = (left, right) => {
    const joined = document.createElement('div'); joined.className = 'review-split-row';
    if (left) left.classList.add('review-old');
    if (right) right.classList.add('review-new');
    joined.append(left || document.createElement('div'), right || document.createElement('div'));
    return joined;
  };
  const result = [];
  for (let index = 0; index < rows.length;) {
    const row = rows[index];
    if (row.classList.contains('context')) { result.push(pair(row.cloneNode(true), row)); index++; }
    else if (row.classList.contains('del') || row.classList.contains('add')) {
      const old = [], fresh = [];
      while (index < rows.length && (rows[index].classList.contains('del') || rows[index].classList.contains('add'))) {
        (rows[index].classList.contains('del') ? old : fresh).push(rows[index++]);
      }
      for (let at = 0; at < Math.max(old.length, fresh.length); at++) result.push(pair(old[at], fresh[at]));
    } else { result.push(row); index++; }
  }
  lines.replaceChildren(...result);
}

// As `git apply` reads it: a file from its `diff` line, its header to its first hunk (its paths, a rename, a new or a
// deleted file, a binary file), then its hunks, each with its numbers and its lines. A path is Git's, its `a/` or `b/`
// taken off, unquoted where Git quoted it (core.quotePath), the tab Git puts after a name with a space dropped.
const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const ESCAPES = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };
const encoder = new TextEncoder();
function unquote(name) {
  if (name.length < 2 || !name.startsWith('"') || !name.endsWith('"')) return name;
  const bytes = [];
  for (const [, escaped, plain] of name.slice(1, -1).matchAll(/\\([0-7]{3}|.)|([^\\]+)/gsu)) {
    if (plain !== undefined) bytes.push(...encoder.encode(plain));
    else if (/^[0-7]{3}$/.test(escaped)) bytes.push(parseInt(escaped, 8));
    else bytes.push(ESCAPES[escaped] ?? escaped.charCodeAt(0));
  }
  return new TextDecoder().decode(Uint8Array.from(bytes));
}
const PREFIX = /^[ab]\//;
const named = value => unquote(value.replace(/\t$/, ''));
// `diff --git a/<path> b/<path>`, where both are one path: a binary file's or a mode's change, which have no `---`.
function samePath(line) {
  if (!line.startsWith('diff --git ')) return null;
  const rest = line.slice(11);
  const half = (rest.length - 1) / 2;
  if (!Number.isInteger(half) || rest[half] !== ' ') return null;
  const [a, b] = [named(rest.slice(0, half)).replace(PREFIX, ''), named(rest.slice(half + 1)).replace(PREFIX, '')];
  return a === b ? b : null;
}
function parsePatch(text) {
  const files = [];
  let file = null;
  let hunk = null;
  const start = header => {
    file = { header: header === null ? [] : [header], minus: null, plus: null, from: null, to: null, created: false, deleted: false, binary: false, hunks: [], added: 0, removed: 0 };
    files.push(file);
    hunk = null;
  };
  for (const line of String(text || '').split('\n')) {
    if (line.startsWith('diff ')) { start(line); continue; }
    if (!file) { if (!line) continue; start(null); }
    const numbers = HUNK.exec(line);
    if (numbers) {
      const [oldCount, newCount] = [numbers[2], numbers[4]].map(count => (count === undefined ? 1 : Number(count)));
      hunk = { text: line, oldStart: Number(numbers[1]), oldCount, newStart: Number(numbers[3]), newCount, lines: [], old: 0, new: 0 };
      file.hunks.push(hunk);
      continue;
    }
    if (!hunk) {
      file.header.push(line);
      if (line.startsWith('--- ')) { const name = named(line.slice(4)); if (name === '/dev/null') file.created = true; else file.minus = name.replace(PREFIX, ''); }
      else if (line.startsWith('+++ ')) { const name = named(line.slice(4)); if (name === '/dev/null') file.deleted = true; else file.plus = name.replace(PREFIX, ''); }
      else if (line.startsWith('rename from ')) file.from = unquote(line.slice(12));
      else if (line.startsWith('rename to ')) file.to = unquote(line.slice(10));
      else if (line.startsWith('new file mode')) file.created = true;
      else if (line.startsWith('deleted file mode')) file.deleted = true;
      else if (line.startsWith('Binary files ')) file.binary = true;
      continue;
    }
    const sign = line[0];
    if (sign === '+') { file.added += 1; hunk.new += 1; }
    else if (sign === '-') { file.removed += 1; hunk.old += 1; }
    else if (sign === ' ') { hunk.old += 1; hunk.new += 1; }
    else if (sign !== '\\') continue;
    hunk.lines.push(line);
  }
  for (const each of files) {
    each.path = each.plus || each.to || each.minus || samePath(each.header[0] || '');
    each.oldPath = each.from || each.minus || each.path;
    each.code = each.created ? 'A' : each.deleted ? 'D' : each.from && each.to ? 'R' : 'M';
    // A hunk whose lines are all there, as its numbers count them; a cut one is neither staged nor expanded.
    for (const one of each.hunks) one.complete = one.old === one.oldCount && one.new === one.newCount;
  }
  return files;
}

// True when unchanged context lines can be expanded (modified text file with complete hunks).
const expandable = file => Boolean(file.target) && !file.binary && !file.created && !file.deleted && file.hunks.length > 0 && file.hunks.every(hunk => hunk.complete);
// Split file contents into lines (a trailing newline terminates the last line without creating an empty line).
const splitLines = contents => (typeof contents !== 'string' || contents === '' ? [] : (contents.endsWith('\n') ? contents.slice(0, -1) : contents).split('\n'));
// Verify that every hunk's old/new lines match the loaded file sides (ignoring whitespace) and both tails align.
function reproduces(file, sides) {
  const same = (patch, line) => patch !== undefined && line !== undefined && patch.replace(/\s/g, '') === line.replace(/\s/g, '');
  const sideEnd = (start, count) => start - (count === 0 ? 0 : 1) + count;
  for (const hunk of file.hunks) {
    const olds = [];
    const news = [];
    for (const text of hunk.lines) {
      if (text[0] !== '+' && text[0] !== '\\') olds.push(text.slice(1));
      if (text[0] !== '-' && text[0] !== '\\') news.push(text.slice(1));
    }
    const oldAt = sideEnd(hunk.oldStart, hunk.oldCount) - hunk.oldCount;
    const newAt = sideEnd(hunk.newStart, hunk.newCount) - hunk.newCount;
    if (!olds.every((text, index) => same(text, sides.old[oldAt + index])) || !news.every((text, index) => same(text, sides.new[newAt + index]))) return false;
  }
  const last = file.hunks.at(-1);
  return !last || sides.old.length - sideEnd(last.oldStart, last.oldCount) === sides.new.length - sideEnd(last.newStart, last.newCount);
}
