// Dialogs and the Projects page are loaded only at their first use.
import { poly, randomId, shell } from '../core.js';
import { connectionLabel } from '../final-sidebar/shared.js';
import { addFolders, addOne, addProjectMenu, afterAdding, age, agentName, baseName, folderWords, machineName, nextTagColor, notConnected, pinProject, plural, PROJECT_COLORS, projectMark, projectMenu, putProject, removeProject, sameFolder, setChatTitle, summaryOf, TAG_COLORS, tagDot, titleOf } from '../projects.js';
import { DEFAULT_PROJECT_EMOJI, EMOJI_CATALOG, isValidProjectEmoji, KNOWN_EMOJIS, matchEmojis } from './emoji-catalog.js';
const { el, icon, menu, toast } = poly.ui;
const enc = encodeURIComponent;

// Open Folder…: on this Mac in the app the system's folder panel, with its New Folder; on another machine, and in the
// browser backup, Poly's folder browser.
export async function openFolder(connectionId = null) {
  if (!connectionId && poly.app.native && typeof poly.app.pickFolder === 'function') {
    const folder = await poly.app.pickFolder();
    return folder ? addFolders([folder]) : undefined;
  }
  return folderBrowser(connectionId, { mode: 'open' });
}

// New Project…: a new folder with `git init` in it and no commit (Codex's), added and opened in a new chat. On this Mac
// in the app the system's save panel asks its name and place; elsewhere Poly's folder browser with a Name. Poly never
// replaces anything: the engine refuses a folder already there, in its own words.
export async function newProject(connectionId = null) {
  if (!connectionId && poly.app.canPickSave) {
    const path = await poly.app.pickSaveFile({ folder: defaultParent(null), title: 'New Project', prompt: 'Create', nameFieldLabel: 'Name:' });
    if (!path) return undefined;
    return createProject(path, null).catch(shell.fail);
  }
  return folderBrowser(connectionId, { mode: 'new' });
}
// The engine's answer carries `warning` where the folder was made but `git init` failed; the project is added anyway.
async function createProject(path, connectionId) {
  const project = await poly.post('/api/projects', { path, createFolder: true, gitInit: true, ...(connectionId ? { connection: connectionId } : {}) });
  await afterAdding([{ project, known: Boolean(shell.projectById(project.id)) }]);
  if (project.warning) toast(project.warning, { error: true });
  return project;
}

function repoNameFromUrl(raw) {
  const clean = String(raw || '').trim().replace(/[?#].*$/, '').replace(/\/+$/, '').replace(/\.git$/i, '');
  const tail = clean.split(/[/:]/).pop() || '';
  return tail && tail !== '.' && tail !== '..' ? tail : '';
}

// Where a new project, a clone or the folder browser starts on a machine (null: this Mac): the folder holding the
// active project there, else the first listed there, else `~`.
function defaultParent(connectionId = null) {
  const on = project => Boolean(project && !project.standalone && (project.connection || null) === connectionId && project.path);
  const first = (on(poly.state.project) ? poly.state.project.path : '') || (poly.state.projects || []).find(on)?.path || '';
  if (!first) return '~';
  const clean = first.replace(/\/+$/, '');
  const cut = clean.lastIndexOf('/');
  return cut > 0 ? clean.slice(0, cut) : '~';
}

// Clone a GitHub repository (`gh repo list` + `gh repo clone`) or any Git URL (`git clone`) into a chosen folder on the
// machine it was asked for (null: this Mac) and open it as a project.
export function cloneRepository(connectionId = null) {
  const source = el('select', { class: 'input', 'aria-label': 'Clone source' },
    el('option', { value: 'github' }, 'GitHub (via gh)'),
    el('option', { value: 'url' }, 'Git URL'));
  const ghSearch = el('input', { class: 'input', type: 'search', placeholder: 'Search your repositories or type owner/name', autocomplete: 'off', 'aria-label': 'GitHub repository' });
  ghSearch.spellcheck = false;
  const ghList = el('div', { class: 'dialog-scroll folder-list', role: 'radiogroup', 'aria-label': 'GitHub repositories' });
  const ghWrap = el('div', { class: 'field pick-field' }, el('span', null, 'Repository'), ghSearch, ghList);

  const urlInput = el('input', { class: 'input', placeholder: 'https://github.com/owner/repo.git or git@github.com:owner/repo.git', autocomplete: 'off', 'aria-label': 'Git URL' });
  urlInput.spellcheck = false;
  const urlWrap = el('label', { class: 'field', hidden: true }, el('span', null, 'Repository URL'), urlInput);

  const parentInput = el('input', { class: 'input', value: defaultParent(connectionId), placeholder: '~/projects', autocomplete: 'off', 'aria-label': 'Parent folder' });
  parentInput.spellcheck = false;
  // Where to clone: this Mac in the app, the system's folder panel; another machine, or the browser backup, Poly's browser.
  const native = !connectionId && poly.app.native;
  const browse = el('button', { type: 'button', class: 'btn', onclick: async () => {
    const folder = native ? await poly.app.pickFolder()
      : await folderBrowser(connectionId, { mode: 'choose', start: parentInput.value.trim() || defaultParent(connectionId) });
    if (folder) { parentInput.value = folder; updatePreview(); }
  } }, native ? 'Choose folder…' : 'Choose…');
  const nameInput = el('input', { class: 'input', placeholder: 'repo-name', autocomplete: 'off', 'aria-label': 'Folder name' });
  nameInput.spellcheck = false;
  const branchInput = el('input', { class: 'input', placeholder: 'Default branch', autocomplete: 'off', 'aria-label': 'Branch (optional)' });
  branchInput.spellcheck = false;
  const preview = el('p', { class: 'setting-hint' });

  let manualName = false;
  let selectedRepo = '';
  let repos = null;
  let loadTicket = 0;

  const destinationPath = () => {
    const base = parentInput.value.trim().replace(/\/+$/, '');
    const child = nameInput.value.trim().replace(/^\/+|\/+$/g, '');
    if (!base && !child) return '';
    return base ? (child ? `${base}/${child}` : base) : child;
  };
  const updatePreview = () => {
    const dest = destinationPath();
    preview.textContent = dest ? `Clones into ${dest}` : '';
  };
  const setAutoName = value => {
    if (!manualName && value) { nameInput.value = value; updatePreview(); }
  };

  nameInput.addEventListener('input', () => { manualName = Boolean(nameInput.value.trim()); updatePreview(); });
  parentInput.addEventListener('input', updatePreview);
  urlInput.addEventListener('input', () => setAutoName(repoNameFromUrl(urlInput.value)));

  function drawRepos() {
    if (!Array.isArray(repos)) return;
    const words = ghSearch.value.trim().toLowerCase();
    const shown = repos.filter(repo => !words || `${repo.nameWithOwner} ${repo.description}`.toLowerCase().includes(words));
    if (selectedRepo && !shown.some(repo => repo.nameWithOwner === selectedRepo)) selectedRepo = '';
    if (!shown.length) {
      ghList.replaceChildren(el('p', { class: 'pick-state' }, words ? 'No matching repositories in your list. Submit owner/name directly to clone it.' : 'No GitHub repositories found.'));
      return;
    }
    ghList.replaceChildren(...shown.map(repo => {
      const checked = selectedRepo === repo.nameWithOwner;
      const radio = el('input', { type: 'radio', name: 'clone-gh-repo', value: repo.nameWithOwner, checked });
      const detail = [repo.description, repo.pushedAt ? age(repo.pushedAt) : ''].filter(Boolean).join(' · ');
      const row = el('label', { class: `pick-row${checked ? ' selected' : ''}`, title: repo.url },
        radio,
        el('span', { class: 'pick-text' },
          el('span', { class: 'pick-name' }, repo.nameWithOwner),
          detail ? el('span', { class: 'pick-detail' }, detail) : null),
        repo.isPrivate ? el('span', { class: 'badge' }, 'Private') : null,
        repo.isArchived ? el('span', { class: 'badge' }, 'Archived') : null);
      radio.addEventListener('change', () => {
        selectedRepo = repo.nameWithOwner;
        setAutoName(repo.name || repo.nameWithOwner.split('/').pop() || '');
        for (const item of ghList.querySelectorAll('.pick-row')) item.classList.toggle('selected', item === row);
      });
      return row;
    }));
  }

  function loadRepos() {
    const mine = ++loadTicket;
    repos = null;
    ghList.replaceChildren(el('p', { class: 'pick-state' }, el('span', { class: 'spinner' }), 'Loading GitHub repositories…'));
    const query = connectionId ? `?connection=${enc(connectionId)}` : '';
    poly.get(`/api/git/github-repos${query}`).then(
      list => {
        if (mine !== loadTicket) return;
        repos = Array.isArray(list) ? list : [];
        drawRepos();
      },
      error => {
        if (mine !== loadTicket) return;
        ghList.replaceChildren(el('div', { class: 'pick-state failed' },
          el('span', { class: 'spacer' }, error.message),
          el('button', { type: 'button', class: 'btn', onclick: loadRepos }, 'Retry')));
      },
    );
  }

  ghSearch.addEventListener('input', () => {
    const typed = ghSearch.value.trim();
    if (/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(typed) || /^(?:https?:\/\/|ssh:\/\/|git@)/i.test(typed)) {
      selectedRepo = '';
      setAutoName(repoNameFromUrl(typed));
    }
    drawRepos();
  });

  const syncSource = () => {
    const isGithub = source.value === 'github';
    ghWrap.hidden = !isGithub;
    urlWrap.hidden = isGithub;
    if (isGithub && repos === null) loadRepos();
    if (!isGithub) setAutoName(repoNameFromUrl(urlInput.value));
  };
  source.addEventListener('change', syncSource);
  updatePreview();

  return shell.dialog({
    title: connectionId ? connectionLabel(connectionId, `Clone repository on ${machineName(connectionId)}`) : 'Clone repository',
    className: 'dialog-wide clone-dialog', submit: 'Clone & open',
    body: [
      el('label', { class: 'field' }, el('span', null, 'Source'), source),
      ghWrap,
      urlWrap,
      el('div', { class: 'field' }, el('span', null, 'Clone into'), el('div', { class: 'order-item' }, parentInput, browse)),
      el('label', { class: 'field' }, el('span', null, 'Folder name'), nameInput),
      el('label', { class: 'field' }, el('span', null, 'Branch (optional)'), branchInput),
      preview,
    ],
    onOpen: () => { syncSource(); },
    onSubmit: async () => {
      const dest = destinationPath();
      if (!dest) throw new Error('Enter a destination folder and folder name.');
      const isGithub = source.value === 'github';
      const repo = isGithub ? (selectedRepo || ghSearch.value.trim()) : '';
      const url = isGithub ? '' : urlInput.value.trim();
      if (isGithub && !repo) throw new Error('Select a GitHub repository or enter owner/name.');
      if (!isGithub && !url) throw new Error('Enter a Git repository URL.');
      const body = {
        source: source.value,
        ...(isGithub ? { repository: repo } : { url }),
        destination: dest,
        ...(branchInput.value.trim() ? { branch: branchInput.value.trim() } : {}),
        ...(connectionId ? { connection: connectionId } : {}),
      };
      const project = await poly.post('/api/projects/clone', body);
      await afterAdding([{ project, known: Boolean(shell.projectById(project.id)) }]);
      toast(`Cloned ${project.name}`);
      return true;
    },
  });
}

// Check out a GitHub pull request into a dedicated worktree (`gh pr checkout`) and open a chat in it.
export function startPrChat(projectId) {
  const project = shell.projectById(projectId);
  if (!project || project.standalone) return undefined;
  if (notConnected(project)) { toast(`${machineName(project.connection)} is not connected.`, { error: true }); return undefined; }

  const input = el('input', { class: 'input', type: 'search', placeholder: 'Search open PRs or enter #number / PR URL', autocomplete: 'off', 'aria-label': 'Pull request' });
  input.spellcheck = false;
  const list = el('div', { class: 'dialog-scroll folder-list', role: 'radiogroup', 'aria-label': 'Open pull requests' });

  let prs = null;
  let selectedPr = '';
  let submitForm = null;
  let loadTicket = 0;

  function drawPrs() {
    if (!Array.isArray(prs)) return;
    const words = input.value.trim().toLowerCase();
    const shown = prs.filter(pr => !words || `#${pr.number} ${pr.number} ${pr.title} ${pr.headRefName} ${pr.author}`.toLowerCase().includes(words));
    if (selectedPr && !shown.some(pr => `#${pr.number}` === selectedPr)) selectedPr = '';
    if (!shown.length) {
      list.replaceChildren(el('p', { class: 'pick-state' }, words ? 'No matching open PRs. Submit a PR number or GitHub link directly.' : 'No open pull requests found.'));
      return;
    }
    list.replaceChildren(...shown.map(pr => {
      const value = `#${pr.number}`;
      const checked = selectedPr === value;
      const radio = el('input', { type: 'radio', name: 'pr-chat-pick', value, checked });
      const meta = [`${pr.headRefName} → ${pr.baseRefName}`, pr.author ? `@${pr.author}` : '', pr.updatedAt ? age(pr.updatedAt) : ''].filter(Boolean).join(' · ');
      const row = el('label', { class: `pick-row${checked ? ' selected' : ''}`, title: pr.url },
        radio,
        el('span', { class: 'pick-text' },
          el('span', { class: 'pick-name' }, `#${pr.number} ${pr.title}`),
          el('span', { class: 'pick-detail' }, meta)),
        pr.draft ? el('span', { class: 'badge' }, 'Draft') : null);
      radio.addEventListener('change', () => {
        selectedPr = value;
        for (const item of list.querySelectorAll('.pick-row')) item.classList.toggle('selected', item === row);
      });
      row.addEventListener('dblclick', () => { selectedPr = value; submitForm?.(); });
      return row;
    }));
  }

  function loadPrs() {
    const mine = ++loadTicket;
    prs = null;
    list.replaceChildren(el('p', { class: 'pick-state' }, el('span', { class: 'spinner' }), 'Loading open pull requests…'));
    poly.get(`/api/projects/${enc(projectId)}/prs`).then(
      rows => {
        if (mine !== loadTicket) return;
        prs = Array.isArray(rows) ? rows : [];
        drawPrs();
      },
      error => {
        if (mine !== loadTicket) return;
        list.replaceChildren(el('div', { class: 'pick-state failed' },
          el('span', { class: 'spacer' }, error.message),
          el('button', { type: 'button', class: 'btn', onclick: loadPrs }, 'Retry')));
      },
    );
  }

  input.addEventListener('input', () => {
    const typed = input.value.trim();
    if (/^#?\d+$/.test(typed) || /^https?:\/\//i.test(typed)) selectedPr = '';
    drawPrs();
  });

  return shell.dialog({
    title: connectionLabel(project.connection, `Start chat on pull request · ${project.name}`),
    className: 'dialog-wide pr-dialog',
    submit: 'Check out & open',
    body: [
      el('div', { class: 'field pick-field' }, el('span', null, 'Pull request'), input, list),
      el('p', { class: 'setting-hint' }, 'Checks out the pull request into its own worktree without changing your main checkout.'),
    ],
    onOpen: node => {
      const form = node.querySelector('form');
      submitForm = () => form?.requestSubmit();
      loadPrs();
    },
    onSubmit: async () => {
      const pr = selectedPr || input.value.trim();
      if (!pr) throw new Error('Select a pull request or enter a PR number or GitHub link.');
      const chat = await poly.post(`/api/projects/${enc(projectId)}/pr-chat`, { pr });
      await shell.readProjects();
      await poly.openChat(chat.id, { reveal: true, focus: true });
      toast(`Opened ${chat.title || 'PR chat'}`);
      return true;
    },
  });
}

// ---- Poly's folder browser -------------------------------------------------------------------------------------------
// A machine's folders, read by its engine (`GET /api/folders`; `~` is that machine's home), for Open Folder… on another
// machine or in the browser backup (`mode: 'open'`), New Project… there (`'new'`: a Name above the place it goes), and
// a folder chosen (`'choose'`). As Orca's, Codex's and VS Code's own browsers: Up and Home beside one field that is both
// the path and the filter, held as the folder shown and ending in `/`; the folders under it.
// - Typing a partial last name filters by how names begin; a path ending in `/`, or a full path pasted, lists that folder.
//   A `/` or `~/` typed or pasted after a `/` starts the path again there, as Emacs's file prompt takes it: `~//a` is
//   `/a`, `/a/~/b` is `~/b`.
// - ↑/↓ move a highlight (typing sets none); Enter goes into the highlighted folder, or with none acts on the path typed;
//   ⌘Enter acts on the folder shown; Tab completes the highlighted or only match and goes in (else the names' shared
//   start); Backspace on an empty last name, or ⌘↑, goes up; Esc cancels. Enter, or a click of the button, while a
//   folder loads acts once it lands.
// - A later read or keystroke drops the answer of the one before it. An answer rewrites the field (to the folder's own
//   path, or up from one gone) only while it holds what Poly put there (`rewrite`).
// Answers what its mode makes: the project added (open, new) or the folder's path (choose); null when cancelled.
let browsers = 0;
const withSlash = path => (path.endsWith('/') ? path : `${path}/`);
const joinPath = (folder, name) => `${folder.replace(/\/+$/, '')}/${name}`;
// The folder a typed path lists, as a key: `/a/b/`, `/a/b` and `/a/b//` are one; `~/` is `~`; none for a relative name.
const folderKey = dir => (dir.startsWith('/') || dir === '~' || dir.startsWith('~/') ? dir.replace(/\/+$/, '') || '/' : '');
// The path's folder and its last, partial name: `~` alone is home's folder.
function splitPath(value) {
  if (value === '~') return { dir: '~/', seg: '' };
  const cut = value.lastIndexOf('/');
  return cut < 0 ? { dir: '', seg: value } : { dir: value.slice(0, cut + 1), seg: value.slice(cut + 1) };
}
function parentKey(key) {
  if (!key || key === '/' || key === '~') return null;
  const cut = key.lastIndexOf('/');
  return cut === 0 ? '/' : cut > 0 ? key.slice(0, cut) : null;
}
export function folderBrowser(connectionId = null, { mode = 'open', start = null, title = null } = {}) {
  const machine = connectionId ? machineName(connectionId) : '';
  const listId = `folder-browser-${++browsers}`;
  const field = el('input', { class: 'input', autocomplete: 'off', placeholder: '~/', 'aria-label': 'Folder', role: 'combobox',
    'aria-autocomplete': 'list', 'aria-expanded': 'true', 'aria-controls': listId });
  field.spellcheck = false;
  const up = el('button', { type: 'button', class: 'icon-btn', title: 'Go to parent folder', 'aria-label': 'Go to parent folder', disabled: true }, icon('arrow-up'));
  const home = el('button', { type: 'button', class: 'icon-btn', title: 'Go to home folder', 'aria-label': 'Go to home folder' }, icon('home'));
  const list = el('div', { class: 'dialog-scroll folder-list', id: listId, role: 'listbox', 'aria-label': 'Folders' });
  const nameField = mode === 'new' ? el('input', { class: 'input', autocomplete: 'off', placeholder: 'my-project', 'aria-label': 'Name' }) : null;
  if (nameField) nameField.spellcheck = false;
  const preview = mode === 'new' ? el('p', { class: 'setting-hint' }) : null;
  let primary = null;
  let form = null;

  // What is listed: `listing` is the engine's answer for `listedKey` (null where it failed, `failure` saying why);
  // `wantKey` is the folder the field names now, `loading` while its answer is awaited.
  let listing = null;
  let listedKey = '';
  let wantKey = '';
  let failure = '';
  let loading = false;
  let shown = [];
  let highlight = -1;
  let ticket = 0;
  let timer = null;
  let lastSet = '';
  let pending = null;
  const landers = [];
  let current = false;
  const setField = value => { field.value = value; lastSet = value; };
  // An answer's rewrite of what Poly put there, never of what was typed since. A selection of the whole field stays whole:
  // a new value drops it, and the keys typed next would land after the new text instead of replacing it.
  function rewrite(value) {
    if (field.value !== lastSet) return false;
    const all = field.selectionStart === 0 && field.selectionEnd === field.value.length;
    setField(value);
    if (all) field.setSelectionRange(0, value.length);
    return true;
  }

  function browse(dir, { follow = false, fallback = false, orElse = null } = {}) {
    const mine = ++ticket;
    clearTimeout(timer);
    const key = folderKey(dir);
    wantKey = key;
    highlight = -1;
    if (!key) { loading = false; listing = null; listedKey = key; failure = 'Enter a full folder path to browse.'; draw(); landed(); return; }
    loading = true;
    draw();
    poly.get(`/api/folders?${connectionId ? `connection=${enc(connectionId)}&` : ''}path=${enc(key)}`).then(answer => {
      if (mine !== ticket) return;
      loading = false;
      listing = answer;
      failure = '';
      if (follow) rewrite(withSlash(answer.path));
      listedKey = wantKey = folderKey(splitPath(field.value).dir) || key;
      draw();
      landed();
    }, error => {
      if (mine !== ticket) return;
      // A start that has gone walks up toward `~`; a pasted path that is not a folder lists the folder it is in.
      const next = parentKey(key) || '~';
      if (fallback && key !== '~' && rewrite(withSlash(next))) {
        browse(next, { follow: true, fallback: next !== '/' && next !== '~' });
        return;
      }
      if (orElse !== null) { browse(orElse); return; }
      loading = false;
      listing = null;
      listedKey = key;
      failure = `Unable to load this folder. ${error.message}`;
      draw();
      landed();
    });
  }
  // Into a folder of the list, up, or home: the field shows where at once.
  const into = name => { setField(withSlash(joinPath(listing.path, name))); browse(field.value, { follow: true }); };
  const upTo = () => (listing && listedKey === wantKey ? listing.parent : parentKey(wantKey));
  function goUp() {
    const parent = upTo();
    if (!parent) return;
    setField(withSlash(parent));
    browse(parent, { follow: true });
  }

  // The folder the field names, `{ path, exists }`, or null while it is still being read (or names no full path).
  function typed() {
    const value = field.value.trim();
    const { dir, seg } = splitPath(value);
    const key = folderKey(dir);
    if (!key || loading || key !== listedKey) return null;
    if (!listing) return { path: value.replace(/\/+$/, '') || '/', exists: false };
    if (!seg) return { path: listing.path, exists: true };
    const low = seg.toLowerCase();
    const name = listing.folders.find(item => item === seg) || listing.folders.find(item => item.toLowerCase() === low);
    return { path: joinPath(listing.path, name || seg), exists: Boolean(name) };
  }
  const shownFolder = () => (listing && !loading && listedKey === wantKey ? { path: listing.path, exists: true } : null);

  function paintHighlight(scroll = true) {
    list.querySelectorAll('[role="option"]').forEach((row, at) => {
      const on = at === highlight;
      row.setAttribute('aria-selected', String(on));
      if (on && scroll) row.scrollIntoView({ block: 'nearest' });
    });
    if (highlight >= 0) field.setAttribute('aria-activedescendant', `${listId}-${highlight}`);
    else field.removeAttribute('aria-activedescendant');
  }
  function draw() {
    const state = (text, failed = false) => el('p', { class: `pick-state${failed ? ' failed' : ''}` }, text);
    up.disabled = !upTo();
    if (loading) list.replaceChildren(el('p', { class: 'pick-state' }, el('span', { class: 'spinner' }), 'Loading folder contents…'));
    else if (!listing) list.replaceChildren(state(failure, Boolean(failure)));
    else {
      const seg = folderKey(splitPath(field.value.trim()).dir) === listedKey ? splitPath(field.value.trim()).seg.toLowerCase() : '';
      shown = listing.folders.filter(name => name.toLowerCase().startsWith(seg));
      if (highlight >= shown.length) highlight = -1;
      list.replaceChildren(...(shown.length
        ? shown.map((name, at) => el('div', {
          class: 'pick-row folder-row', id: `${listId}-${at}`, role: 'option', 'aria-selected': 'false', title: joinPath(listing.path, name),
          onmousedown: event => event.preventDefault(), onclick: () => { into(name); field.focus(); },
        }, icon('folder'), el('span', { class: 'pick-name' }, name)))
        : [state(seg ? 'No matching folders.' : 'No folders found in this directory.')]));
      paintHighlight(false);
    }
    sync();
  }
  // The mode's button, and New Project's line saying where its folder goes.
  function sync() {
    if (!primary) return;
    const target = typed();
    if (mode === 'open' && target) primary.textContent = target.exists ? 'Open' : 'Create & Open';
    if (mode === 'new') {
      const name = nameField.value.trim();
      primary.disabled = !name;
      if (target) preview.textContent = name ? `Creates ${connectionId ? `${machine}:` : ''}${joinPath(target.path, name)}` : '';
    }
  }
  // Acting on the path typed (`current` false) or the folder shown; held while the folder is read, until it lands.
  function act(onShown) {
    if (loading) { pending = onShown; return; }
    if (!form || primary.disabled) return;
    current = onShown;
    form.requestSubmit();
  }
  function landed() {
    for (const resume of landers.splice(0)) resume();
    if (pending === null) return;
    const onShown = pending;
    pending = null;
    act(onShown);
  }

  field.addEventListener('input', event => {
    highlight = -1;
    pending = null;
    const restarted = field.value.replace(/^.*\/(?=\/|~\/)/, '');
    if (restarted !== field.value) field.value = restarted;
    const value = field.value.trim();
    const { dir } = splitPath(value);
    const key = folderKey(dir);
    // A full path pasted lists that folder where it is one, else the folder it is in.
    if (event.inputType === 'insertFromPaste' && splitPath(value).seg && folderKey(value)) {
      lastSet = field.value;
      browse(value, { follow: true, orElse: dir });
      return;
    }
    if (key === wantKey) { draw(); return; }
    ticket += 1;
    wantKey = key;
    loading = Boolean(key);
    draw();
    clearTimeout(timer);
    timer = setTimeout(() => browse(dir), 150);
  });
  field.addEventListener('keydown', event => {
    if (event.isComposing) return;
    const plain = !event.metaKey && !event.ctrlKey && !event.altKey;
    if (event.key === 'ArrowUp' && event.metaKey) { event.preventDefault(); goUp(); }
    else if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && plain && !event.shiftKey) {
      if (loading || !listing || !shown.length) return;
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      highlight = highlight < 0 ? (step > 0 ? 0 : shown.length - 1) : Math.max(0, Math.min(shown.length - 1, highlight + step));
      paintHighlight();
    } else if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (event.metaKey) act(true);
      else if (highlight >= 0 && !loading) into(shown[highlight]);
      else act(false);
    } else if (event.key === 'Tab' && plain && !event.shiftKey && !loading && listing) {
      const name = highlight >= 0 ? shown[highlight] : shown.length === 1 ? shown[0] : null;
      if (name) { event.preventDefault(); into(name); return; }
      const { dir, seg } = splitPath(field.value.trim());
      const common = shown.reduce((same, item) => { let at = 0; while (at < same.length && same[at].toLowerCase() === item[at]?.toLowerCase()) at += 1; return same.slice(0, at); }, shown[0] || '');
      if (shown.length > 1 && common.length > seg.length) { event.preventDefault(); field.value = dir + common; draw(); }
    } else if (event.key === 'Backspace' && plain && field.selectionStart === field.selectionEnd && field.selectionEnd === field.value.length
      && field.value.endsWith('/') && field.value !== '/') {
      event.preventDefault();
      goUp();
    }
  });
  up.addEventListener('click', () => { goUp(); field.focus(); });
  home.addEventListener('click', () => { setField('~/'); browse('~', { follow: true }); field.focus(); });
  nameField?.addEventListener('input', sync);

  // Open: a folder there is added; one not there is made, after the question Codex asks (`Create missing folder?`). A
  // browser closed meanwhile (Cancel, Esc) asks nothing more and makes nothing (`closed`).
  const closed = () => !form?.isConnected;
  async function open(path) {
    const where = connectionId ? { connection: connectionId } : {};
    let project;
    try { project = await poly.post('/api/projects', { path, ...where }); }
    catch (error) {
      if (error.code !== 'unavailable' || !error.message.startsWith('There is no folder at ')) throw error;
      if (closed()) return null;
      const ok = await poly.ui.confirm({ title: 'Create missing folder?', body: connectionId ? `Create ${path} on ${machine} before adding the project?` : `Create ${path} before adding the project?`, confirm: 'Create folder' });
      if (!ok) throw Object.assign(new Error(), { stay: true });
      if (closed()) return null;
      project = await poly.post('/api/projects', { path, ...where, createFolder: true });
    }
    await afterAdding([{ project, known: Boolean(shell.projectById(project.id)) }]);
    return project;
  }

  const label = text => (connectionId ? connectionLabel(connectionId, `${text} on ${machine}`) : text);
  const path = el('div', { class: 'folder-path' }, up, home, field);
  return shell.dialog({
    title: title || label({ open: 'Open Folder', new: 'New Project', choose: 'Choose folder' }[mode]),
    className: 'dialog-wide folder-browser',
    body: mode === 'new'
      ? [el('label', { class: 'field' }, el('span', null, 'Name'), nameField), el('div', { class: 'field' }, el('span', null, 'Location'), path, list), preview]
      : [path, list],
    submit: { open: 'Open', new: 'Create', choose: 'Choose' }[mode],
    onOpen: node => {
      form = node.querySelector('form');
      primary = form.querySelector('.dialog-actions button[type="submit"]');
      setField(withSlash(start || defaultParent(connectionId)));
      browse(field.value, { follow: true, fallback: true });
      (nameField || field).focus();
      field.setSelectionRange(field.value.length, field.value.length);
    },
    onSubmit: async () => {
      // The button clicked while the folder is read waits for it, as Enter does (`act`); Cancel or Esc meanwhile ends it.
      if (loading) await new Promise(resume => landers.push(resume));
      if (closed()) return null;
      const target = current ? shownFolder() : typed();
      current = false;
      if (!target) throw new Error(loading ? 'Wait for the folder to load.' : 'Enter a full folder path.');
      if (mode === 'choose') {
        if (!target.exists) throw new Error(`There is no folder at ${target.path}.`);
        return target.path;
      }
      if (mode === 'open') return open(target.path);
      const name = nameField.value.trim();
      if (!name) throw new Error('Enter a name for the project.');
      if (name.includes('/') || name === '.' || name === '..') throw new Error('A project’s name cannot hold “/”.');
      return createProject(joinPath(target.path, name), connectionId);
    },
  });
}

// Choose folder… for a chat's move (the worktree switchers, a chat whose folder went missing): the native macOS folder
// panel on this Mac when available; Poly's folder browser in the browser backup and for the machine (`connection`) of
// a chat on another machine, which the folder must be on (the open project's unless named).
export async function chooseChatFolder(chatId, currentFolder = '', connection = poly.state.project?.connection || null) {
  if (!connection && poly.app.native && typeof poly.app.pickFolder === 'function') {
    return (await poly.app.pickFolder()) || null;
  }
  const start = currentFolder ? currentFolder.replace(/\/+$/, '').replace(/\/[^/]+$/, '') || '~' : '~';
  return (await folderBrowser(connection, { mode: 'choose', start })) || null;
}
export function importProjects() {
  const chosen = new Map();
  const groups = el('div', { class: 'dialog-scroll' });
  let submit = null;
  // Deduplicate selected imports: preserve distinct Codex projects by `source` identity, and deduplicate plain folders per
  // machine with Codex rows ordered first so they bring in their Codex name and multi-folder list.
  const picks = () => {
    const once = new Map();
    const folders = new Set();
    const ordered = [...chosen.values()].sort((a, b) => (a.from === b.from ? 0 : a.from === 'codex' ? -1 : 1));
    for (const value of ordered) {
      const folder = `${value.connection || ''}\u0000${value.path}`;
      const key = value.source ? `source\u0000${value.source}` : folder;
      if (once.has(key) || (!value.source && folders.has(folder))) continue;
      once.set(key, value);
      folders.add(folder);
    }
    return [...once.values()];
  };
  const count = () => picks().length;
  const label = () => { if (submit) { submit.textContent = count() ? `Add ${plural(count(), 'project', 'projects')}` : 'Add projects'; submit.disabled = count() === 0; } };
  // Check whether a folder or Codex project is already imported (matching by `source` identity, or primary path + name
  // for projects imported before `source` was recorded).
  const inPoly = (path, connection, source = null, name = null) => (source && !connection
    ? poly.state.projects.some(project => project.source === source || (!project.source && !project.connection && sameFolder(project.path, path) && project.name === name))
    : poly.state.projects.some(project => (project.connection || null) === connection && sameFolder(project.path, path)));
  // Importable row: project name, left-truncated path(s), and session metadata. `connection` overrides the group's host
  // (e.g. Codex remote projects), `away` explains why a row is disabled, `source` holds the Codex identity (`codex:<id>`),
  // and `missing` marks folders that do not currently exist on disk.
  function tickRow(list, path, name, meta, { ticked = false, folders = [], connection = list.connection, away = null, source = null, missing = [] } = {}) {
    const added = inPoly(path, connection, source, name);
    const box = el('input', { type: 'checkbox', checked: added || ticked, disabled: added || Boolean(away), 'aria-label': name });
    const key = `${list.from}\u0000${connection || ''}\u0000${source || path}`;
    const value = { path, name, folders, connection, from: list.from, source };
    if (!added && ticked) chosen.set(key, value);
    list.rows.push({ box, key, value });
    box.addEventListener('change', () => { if (box.checked) chosen.set(key, value); else chosen.delete(key); list.sync(); label(); });
    // A path is cut from its left by a line that runs right to left, so what is first in it stands at its right end, whole:
    // "not found", then the path.
    const paths = [path, ...folders].map(item => el('span', { class: 'pick-detail path' },
      missing.includes(item) ? el('bdi', { dir: 'ltr' }, '\u00a0· not found') : null, el('bdi', null, item)));
    return el('label', { class: `pick-row${added ? ' done' : ''}`, title: [path, ...folders].join('\n') },
      box, el('span', { class: 'pick-text' }, el('span', { class: 'pick-name' }, name), paths,
        meta ? el('span', { class: 'pick-detail' }, meta) : null),
      added ? el('span', { class: 'badge' }, 'Added') : null);
  }
  // A failure is the read of the agent's sessions, or (Codex) of the Codex app's state file that names its projects on
  // other machines; each message says which, and the lead is true of both: the dialog reads projects.
  function failures(list, retry) {
    return (list || []).map(item => (item.code === 'not-installed'
      ? el('p', { class: 'pick-state' }, `${agentName(item.agent)} is not installed`)
      : el('div', { class: 'pick-state failed' }, el('span', { class: 'spacer' }, `Couldn't read ${agentName(item.agent)}'s projects. ${item.message || ''}`.trim()),
        el('button', { type: 'button', class: 'btn', onclick: retry }, 'Retry'))));
  }
  // A group: its heading's box, checked while all its rows that can be added are ticked and mixed while some are, as
  // T3 Code's group box (`WelcomePage.tsx:1855-1858`); a click ticks or unticks them all.
  function group(title, from, draw, connection = null) {
    const body = el('div');
    const all = el('input', { type: 'checkbox', disabled: true, 'aria-label': title });
    const list = {
      from, connection, rows: [],
      sync() {
        const open = list.rows.filter(row => !row.box.disabled);
        const ticked = open.filter(row => row.box.checked).length;
        all.disabled = !open.length;
        all.checked = open.length > 0 && ticked === open.length;
        all.indeterminate = ticked > 0 && ticked < open.length;
      },
    };
    all.addEventListener('change', () => {
      for (const row of list.rows) {
        if (row.box.disabled) continue;
        row.box.checked = all.checked;
        if (all.checked) chosen.set(row.key, row.value); else chosen.delete(row.key);
      }
      list.sync();
      label();
    });
    const section = el('section', null, el('h3', { class: 'pick-row group-title' }, all, connectionLabel(connection, title)), body);
    const query = `/api/import?from=${from}${connection ? `&connection=${enc(connection)}` : ''}`;
    async function read() {
      for (const row of list.rows) chosen.delete(row.key);
      list.rows = [];
      list.sync();
      body.replaceChildren(el('p', { class: 'pick-state' }, el('span', { class: 'spinner' }), 'Loading…'));
      let sources;
      try { sources = await poly.get(query); }
      catch (error) {
        body.replaceChildren(el('div', { class: 'pick-state failed' }, el('span', { class: 'spacer' }, error.message), el('button', { type: 'button', class: 'btn', onclick: read }, 'Retry')));
        label();
        return;
      }
      body.replaceChildren(...draw(sources, read, list));
      // A source with nothing to offer is not drawn; when none has anything, one line says so (`none`).
      section.hidden = !body.childElementCount;
      none.hidden = [...groups.querySelectorAll('section')].some(item => !item.hidden);
      list.sync();
      label();
    }
    read();
    return section;
  }
  // Import Codex projects with all their configured folders (including on remote hosts).
  const fromCodex = connection => (sources, retry, list) => {
    const failed = failures(sources.failed, retry);
    if (failed.length && sources.failed.some(item => item.code === 'not-installed' && item.agent === 'codex')) return failed;
    const rows = (sources.codexProjects || []).map(item => {
      const folders = (item.folders || []).filter(folder => !sameFolder(folder, item.path));
      return tickRow(list, item.path, item.name, null, { folders, source: item.id ? `codex:${item.id}` : null, missing: item.missing || [] });
    });
    // Codex remote projects (`remoteProjects` with SSH `host` alias and display `machine` name): matched against Poly's
    // configured connections; rows with no connection or a disconnected host are shown disabled with guidance.
    for (const item of connection ? [] : sources.remoteProjects || []) {
      const bareHost = host => String(host || '').replace(/^[^@]*@/, '');
      const there = (poly.state.connections || []).find(entry => entry.host === item.host || bareHost(entry.host) === bareHost(item.host)) || null;
      const away = !there ? `On ${item.machine || item.host}: add it in Settings › Connections to import it`
        : there.state !== 'connected' ? `On ${there.name}: connect it to import it` : null;
      // With no connection the row names its host in place of one, so that no project of this Mac reads as it.
      rows.push(tickRow(list, item.path, item.name, away || `On ${there.name}`, { connection: there?.id || `host:${item.host}`, away }));
    }
    return [...failed, ...rows];
  };
  const recent = (sources, retry, list) => {
    const failed = failures(sources.failed, retry);
    const folders = [...(sources.folders || [])].sort((a, b) => String(b.lastUsed).localeCompare(String(a.lastUsed)));
    // Leave rows unchecked by default so off-screen items are never imported unexpectedly.
    const rows = folders.map(item => tickRow(list, item.path, baseName(item.path),
      `${plural(item.sessions, 'session', 'sessions')} · ${poly.ui.time(item.lastUsed)}`));
    return [...failed, ...rows];
  };
  const none = el('p', { class: 'pick-state', hidden: true }, 'No projects found to import.');
  groups.append(none, group('From Codex', 'codex', fromCodex(null)), group('Recent folders', 'recent', recent));
  // Append Codex and recent-folder sections for each connected remote host.
  for (const connection of (poly.state.connections || []).filter(item => item.state === 'connected')) {
    groups.append(group(`From Codex on ${connection.name}`, 'codex', fromCodex(connection.id), connection.id),
      group(`Recent folders on ${connection.name}`, 'recent', recent, connection.id));
  }
  return shell.dialog({
    title: 'Import projects', className: 'dialog-wide', body: groups, submit: 'Add projects',
    onOpen: node => { submit = node.querySelector('.btn-primary'); label(); },
    onSubmit: async () => {
      const added = [];
      const refused = [];
      for (const { path, name, folders, connection, from, source } of picks()) {
        const extra = { importSource: from, ...(connection ? { connection } : {}), ...(folders.length ? { folders } : {}), ...(source && !connection ? { source } : {}) };
        try { added.push(await addOne(path, name !== baseName(path) ? name : null, extra)); } catch (error) { refused.push(error.message); }
      }
      await afterAdding(added);
      if (refused.length) toast(refused.join(' '), { error: true });
      else toast(`Added ${plural(added.length, 'project', 'projects')}`);
      return true;
    },
  });
}

const PROJECT_ICONS = [
  ['folder', 'Folder'],
  ['code', 'Code'],
  ['terminal', 'Terminal'],
  ['globe', 'Globe'],
  ['pencil', 'Pencil'],
  ['branch', 'Branch'],
];
const PROJECT_COLOR_LIST = [
  ['default', 'Default'],
  ['red', 'Red'],
  ['orange', 'Orange'],
  ['yellow', 'Yellow'],
  ['green', 'Green'],
  ['blue', 'Blue'],
  ['purple', 'Purple'],
  ['pink', 'Pink'],
];

// ---- Edit project dialog ---------------------------------------------------------------------------------------------
export function editProject(projectId) {
  const project = shell.projectById(projectId);
  if (!project) return undefined;
  const remote = Boolean(project.connection);
  const machine = remote ? machineName(project.connection) : '';
  // Only flag a folder as missing when the engine can verify it; disconnected remote hosts stay neutral.
  const away = notConnected(project);
  let folders = (project.folders?.length ? project.folders : [{ path: project.path, name: baseName(project.path), available: project.available !== false, primary: true }])
    .map(folder => ({ path: folder.path, name: folder.name || baseName(folder.path), available: away || folder.available !== false, primary: Boolean(folder.primary) }));
  if (!folders.some(folder => folder.primary) && folders[0]) folders[0].primary = true;
  const nameField = el('input', { class: 'input', value: project.name, placeholder: 'Project name', autocomplete: 'off', 'aria-label': 'Name' });
  nameField.spellcheck = false;

  // Appearance state: mutually exclusive `icon` (shape + color) vs `emoji` (searchable catalog or pasted emoji).
  let selectedIcon = project.appearance?.icon || 'folder';
  let selectedColor = project.appearance?.color || 'default';
  let selectedEmoji = project.appearance?.emoji || '';
  let mode = selectedEmoji ? 'emoji' : 'icon';

  const preview = el('span', { class: 'project-mark-preview', 'aria-hidden': 'true' });
  const nameRow = el('div', { class: 'edit-name-row' }, preview, nameField);

  const modeIconBtn = el('button', { type: 'button', 'aria-pressed': String(mode === 'icon'), onclick: () => setMode('icon') }, 'Icon');
  const modeEmojiBtn = el('button', { type: 'button', 'aria-pressed': String(mode === 'emoji'), onclick: () => setMode('emoji') }, 'Emoji');
  const modeSwitch = el('div', {
    class: 'segmented', role: 'group', 'aria-label': 'Appearance type',
    onkeydown: event => {
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault();
        const next = mode === 'icon' ? 'emoji' : 'icon';
        setMode(next);
        (next === 'icon' ? modeIconBtn : modeEmojiBtn).focus();
      }
    },
  }, modeIconBtn, modeEmojiBtn);

  // Icon panel: 6 visual shape buttons + 8 circular color swatches.
  const shapeButtons = PROJECT_ICONS.map(([id, label]) => el('button', {
    type: 'button', class: 'icon-btn project-shape-pick', title: label, 'aria-label': label, 'aria-pressed': String(id === selectedIcon),
    dataset: { icon: id },
    onclick: () => { selectedIcon = id; drawAppearance(); },
  }, icon(id)));
  const colorButtons = PROJECT_COLOR_LIST.map(([id, label]) => el('button', {
    type: 'button', class: 'project-color-pick', title: label, 'aria-label': label, 'aria-pressed': String(id === selectedColor),
    dataset: { color: id },
    onclick: () => { selectedColor = id; drawAppearance(); },
  }, el('span', { class: 'project-color-swatch', style: { background: PROJECT_COLORS[id] } })));
  const iconPanel = el('div', { class: 'edit-appearance-card edit-icon-panel', hidden: mode !== 'icon' },
    el('div', { class: 'edit-appearance-row' },
      el('span', { class: 'edit-appearance-sublabel' }, 'Shape'),
      el('div', { class: 'project-shape-picks', role: 'group', 'aria-label': 'Icon shape' }, ...shapeButtons)),
    el('div', { class: 'edit-appearance-row' },
      el('span', { class: 'edit-appearance-sublabel' }, 'Color'),
      el('div', { class: 'project-color-picks', role: 'group', 'aria-label': 'Icon color' }, ...colorButtons)));

  // Emoji panel: live search / paste input + categorized scrollable emoji grid.
  const emojiSearch = el('input', {
    class: 'input project-emoji-search', type: 'search', placeholder: 'Search emojis or paste one…',
    autocomplete: 'off', 'aria-label': 'Search emojis',
  });
  emojiSearch.spellcheck = false;
  const emojiGrid = el('div', { class: 'project-emoji-scroll', role: 'group', 'aria-label': 'Choose emoji' });
  const emojiPanel = el('div', { class: 'edit-appearance-card edit-emoji-panel', hidden: mode !== 'emoji' }, emojiSearch, emojiGrid);

  const emojiBtn = (glyph, label) => el('button', {
    type: 'button', class: 'icon-btn project-emoji-pick', title: label, 'aria-label': label,
    'aria-pressed': String(selectedEmoji === glyph), dataset: { emoji: glyph },
    onclick: () => { selectedEmoji = glyph; drawPreview(); syncEmojiSelection(); },
  }, glyph);

  function syncEmojiSelection() {
    for (const btn of emojiGrid.querySelectorAll('.project-emoji-pick')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.emoji === selectedEmoji));
    }
  }
  function drawPreview() {
    const appearance = mode === 'emoji' && selectedEmoji && isValidProjectEmoji(selectedEmoji)
      ? { icon: selectedIcon, color: selectedColor, emoji: selectedEmoji }
      : { icon: selectedIcon, color: selectedColor };
    preview.replaceChildren(projectMark({ name: nameField.value.trim() || project.name, appearance }));
  }
  function drawEmojiGrid() {
    const raw = emojiSearch.value.trim();
    const sections = [];
    if (!raw) {
      if (selectedEmoji && !KNOWN_EMOJIS.has(selectedEmoji)) {
        sections.push(el('div', { class: 'project-emoji-group' },
          el('div', { class: 'project-emoji-cat' }, 'Selected'),
          el('div', { class: 'project-emoji-grid' }, emojiBtn(selectedEmoji, `Selected ${selectedEmoji}`))));
      }
      for (const [category, items] of EMOJI_CATALOG) {
        sections.push(el('div', { class: 'project-emoji-group' },
          el('div', { class: 'project-emoji-cat' }, category),
          el('div', { class: 'project-emoji-grid' }, ...items.map(([glyph, label]) => emojiBtn(glyph, label)))));
      }
      emojiGrid.replaceChildren(...sections);
      return;
    }
    const matches = matchEmojis(raw);
    const pastedCustom = isValidProjectEmoji(raw) && !matches.some(item => item.glyph === raw);
    if (!matches.length && !pastedCustom) {
      emojiGrid.replaceChildren(el('p', { class: 'project-emoji-empty' }, 'No matching emojis — paste any emoji or press ⌃⌘Space'));
      return;
    }
    const buttons = [];
    if (pastedCustom) buttons.push(emojiBtn(raw, `Use ${raw}`));
    for (const item of matches) buttons.push(emojiBtn(item.glyph, item.name));
    emojiGrid.replaceChildren(el('div', { class: 'project-emoji-grid' }, ...buttons));
  }
  function drawAppearance() {
    modeIconBtn.setAttribute('aria-pressed', String(mode === 'icon'));
    modeEmojiBtn.setAttribute('aria-pressed', String(mode === 'emoji'));
    iconPanel.hidden = mode !== 'icon';
    emojiPanel.hidden = mode !== 'emoji';
    const tint = selectedColor === 'default' ? '' : (PROJECT_COLORS[selectedColor] || '');
    for (const btn of shapeButtons) {
      btn.setAttribute('aria-pressed', String(btn.dataset.icon === selectedIcon));
      btn.style.color = tint;
    }
    for (const btn of colorButtons) btn.setAttribute('aria-pressed', String(btn.dataset.color === selectedColor));
    drawPreview();
    if (mode === 'emoji') drawEmojiGrid();
  }
  function setMode(next) {
    if (mode === next) return;
    mode = next;
    if (mode === 'emoji' && !selectedEmoji) selectedEmoji = DEFAULT_PROJECT_EMOJI;
    drawAppearance();
  }
  emojiSearch.addEventListener('input', () => {
    const raw = emojiSearch.value.trim();
    if (raw && isValidProjectEmoji(raw)) {
      selectedEmoji = raw;
      drawPreview();
    }
    drawEmojiGrid();
  });
  emojiSearch.addEventListener('keydown', event => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    const first = emojiGrid.querySelector('.project-emoji-pick');
    if (first?.dataset.emoji) {
      selectedEmoji = first.dataset.emoji;
      drawPreview();
      syncEmojiSelection();
    }
  });
  drawAppearance();
  const rows = el('div', { class: 'edit-folders' });
  function draw() {
    rows.replaceChildren(...folders.map(folder => {
      const shown = remote ? folderWords(project, folder.path) : folder.path;
      const tools = folder.primary
        ? [el('span', { class: 'badge', title: 'New chats start in the primary folder, and their agents read their own settings and instructions there' }, 'Primary')]
        : [el('button', { type: 'button', class: 'btn', onclick: () => { folders.forEach(item => { item.primary = item === folder; }); draw(); } }, 'Make primary'),
          el('button', { type: 'button', class: 'icon-btn', title: `Remove ${folder.name}`, 'aria-label': `Remove ${folder.name}`, onclick: () => { folders = folders.filter(item => item !== folder); draw(); } }, icon('close'))];
      return el('div', { class: 'pick-row edit-folder', title: shown },
        icon(folder.available ? 'folder' : 'warning'),
        el('span', { class: 'pick-text' }, el('span', { class: 'pick-name' }, folder.name),
          el('span', { class: 'pick-detail path' }, el('bdi', null, folder.available ? shown : 'This project folder was deleted or moved'))),
        ...tools);
    }));
  }
  const addFolder = path => {
    if (!path) return;
    folders.push({ path, name: baseName(path), available: true, primary: false });
    draw();
  };
  // Remote projects support additional folders too (passed to CLIs as additional directories), browsed on that machine
  // when connected: this Mac in the app, the system's folder panel; another machine or the browser backup, Poly's browser.
  const addButton = el('button', {
    type: 'button', class: 'btn', disabled: away, title: away ? `${machine} is not connected` : null,
    onclick: async () => {
      if (!remote && poly.app.native) { addFolder(await poly.app.pickFolder()); return; }
      addFolder(await folderBrowser(project.connection || null, { mode: 'choose', title: connectionLabel(project.connection, remote ? `Add a folder on ${machine}` : 'Add a folder') }));
    },
  }, icon('plus'), 'Add folder');
  draw();
  let close = null;
  const removeButton = el('button', { type: 'button', class: 'btn btn-danger', onclick: () => { close?.(null); removeProject(projectId).catch(shell.fail); } }, 'Remove project…');
  return shell.dialog({
    title: connectionLabel(project.connection, remote ? 'Edit remote project' : 'Edit project'), className: 'dialog-wide edit-project',
    body: [
      el('label', { class: 'edit-label' }, 'Name', nameRow),
      el('div', { class: 'edit-appearance' },
        el('div', { class: 'edit-appearance-head' }, el('span', { class: 'edit-label-title' }, 'Appearance'), modeSwitch),
        iconPanel,
        emojiPanel),
      el('div', { class: 'edit-label' }, 'Source folders'), rows, el('div', null, addButton),
    ],
    extra: removeButton, submit: 'Save',
    onOpen: (node, finish) => { close = finish; },
    onSubmit: async () => {
      const emoji = mode === 'emoji' ? (selectedEmoji || DEFAULT_PROJECT_EMOJI) : '';
      if (emoji && !isValidProjectEmoji(emoji)) throw new Error('Choose a single emoji for the project icon.');
      const primary = folders.find(folder => folder.primary) || folders[0];
      const patch = { name: nameField.value.trim() || baseName(primary?.path || project.path) };
      Object.assign(patch, { folders: folders.map(folder => folder.path), primary: primary?.path });
      try { await poly.post(`/api/projects/${enc(projectId)}/update`, patch); }
      catch (error) { throw new Error(`Failed to save project\n${error.message}`); }
      // Push a rename undo entry when the project name changed.
      const before = project.name;
      if (patch.name !== before) poly.undo.push({ location: { projectId }, label: 'Project name restored', undo: () => putProject(projectId, { name: before }), redo: () => putProject(projectId, { name: patch.name }) });
      await poly.post(`/api/projects/${enc(projectId)}/appearance`, { icon: selectedIcon, color: selectedColor, ...(emoji ? { emoji } : {}) });
      await shell.readProjects();
      return true;
    },
  });
}

export async function editActions(projectId) {
  const project = shell.projectById(projectId);
  if (!project) return undefined;
  const environment = await poly.post(`/api/projects/${enc(projectId)}/environment`, {});
  const available = await poly.post(`/api/projects/${enc(projectId)}/environments`, {});
  const envName = el('input', { class: 'input', value: environment.name, 'aria-label': 'Environment name' });
  // Selecting an inherited environment applies it immediately; Save persists an editable copy for this project.
  // Only shown when inheritable environments exist, with the behavior described in its tooltip.
  const choice = el('select', { class: 'input', 'aria-label': 'Available environments', title: 'Applies at once; Save keeps an editable copy for this project' }, el('option', { value: '' }, 'Choose an environment…'),
    // Identify each environment by name and source folder basename rather than full path.
    available.map(item => el('option', { value: item.key }, `${item.environment.name} · ${baseName(item.source)}`)));
  choice.addEventListener('change', async () => {
    if (!choice.value) return;
    try {
      await poly.post(`/api/projects/${enc(projectId)}/environments`, { key: choice.value });
      await shell.readProjects();
      const selected = available.find(item => item.key === choice.value).environment;
      envName.value = selected.name; script.value = selected.setup; cleanup.value = selected.cleanup;
      rows.replaceChildren(); selected.actions.forEach(addRow); grow();
    } catch (error) { shell.fail(error); }
  });
  // Four lines in the code font, growing with its text to twelve, then scrolling, as the composer's box grows
  // (jackmoore/autosize, `public/composer.js:384-396`).
  const script = el('textarea', { class: 'input env-script', rows: 4, value: environment.setup, placeholder: 'For example: npm install', autocomplete: 'off', 'aria-label': 'Setup script' });
  const cleanup = el('textarea', { class: 'input env-script', rows: 4, value: environment.cleanup, 'aria-label': 'Cleanup script' });
  script.spellcheck = false;
  const grow = () => { script.style.height = 'auto'; script.style.height = `${script.scrollHeight + script.offsetHeight - script.clientHeight}px`; };
  script.addEventListener('input', grow);
  const rows = el('div', { class: 'order-list' });
  const addRow = (action = {}) => {
    const name = el('input', { class: 'input', value: action.name || '', placeholder: 'Name', 'aria-label': 'Name' });
    const command = el('input', { class: 'input', value: action.command || '', placeholder: 'Command', 'aria-label': 'Command' });
    command.spellcheck = false;
    const row = el('div', { class: 'action-edit', dataset: { id: action.id || '' } }, name, command,
      el('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Remove', title: 'Remove', onclick: () => row.remove() }, icon('close')));
    rows.append(row);
    return name;
  };
  for (const action of environment.actions) addRow(action);
  // Place Add action under the actions list, matching Add folder under Edit project's folders.
  return shell.dialog({
    title: 'Local environment', className: 'dialog-wide local-environment', submit: 'Save',
    body: [
      available.length ? choice : null, el('label', { class: 'edit-label' }, 'Environment name', envName),
      el('label', { class: 'edit-label' }, 'Setup script', script),
      el('label', { class: 'edit-label' }, 'Cleanup script', cleanup),
      el('div', { class: 'edit-label' }, 'Actions'), rows,
      el('div', null, el('button', { type: 'button', class: 'btn', onclick: () => addRow().focus() }, icon('plus'), 'Add action')),
    ],
    onOpen: grow,
    onSubmit: async () => {
      const actions = [...rows.children].map(row => {
        const [name, command] = row.querySelectorAll('input');
        return { id: row.dataset.id || randomId(), name: name.value.trim(), command: command.value.trim() };
      }).filter(action => action.name || action.command);
      const incomplete = actions.find(action => !action.name || !action.command);
      if (incomplete) throw new Error('Each action needs a name and a command.');
      await poly.post(`/api/projects/${enc(projectId)}/environment`, { value: { name: envName.value, setup: script.value, cleanup: cleanup.value, actions } });
      await shell.readProjects();
      return true;
    },
  });
}

// Move a chat to another project (from the menu or via drag-and-drop onto a project row), choosing between moving the
// session into the target project's folder or keeping its current folder and adding it to the target project.
async function moveTo(chatId, project, name, { mode = 'keep-folder', confirmedFolder = '' } = {}) {
  const body = { project, mode };
  let result = await poly.post(`/api/chats/${enc(chatId)}/move-project`, body);
  if (result.folders) {
    const confirmed = mode === 'keep-folder' && confirmedFolder && result.folders.length === 1 && sameFolder(result.folders[0], confirmedFolder);
    if (!confirmed && !await poly.ui.confirm({ title: `Add folders to ${name}?`, body: `All chats in ${name} will gain access to these folders:\n${result.folders.join('\n')}`, confirm: 'Continue' })) return false;
    result = await poly.post(`/api/chats/${enc(chatId)}/move-project`, { ...body, folders: result.folders });
  }
  if (!result.chat) throw new Error('The folders changed. Review the move again.');
  await shell.readProjects();
  return true;
}
export async function moveChatProject(chatId, to = undefined) {
  const summary = summaryOf(chatId);
  const machine = shell.projectById(summary?.project)?.connection || null;
  const options = poly.state.projects.filter(p => !p.standalone && (p.connection || null) === machine);
  const chatFolder = summary?.checkout?.folder || (poly.state.chat?.id === chatId ? poly.state.chat.cwd : '') || shell.projectById(summary?.project)?.path || '';
  const projectFolders = p => (p?.folders?.length ? p.folders.map(f => f.path) : [p?.path]).filter(Boolean);
  const targetPrimary = p => p?.folders?.find(f => f.primary)?.path || p?.path || '';
  const needsChoice = p => Boolean(p && chatFolder && !projectFolders(p).some(f => sameFolder(f, chatFolder)));
  let mode = 'switch-folder';
  const switchTitle = el('span', { class: 'pick-name' });
  const switchDetail = el('span', { class: 'pick-detail' });
  const keepTitle = el('span', { class: 'pick-name' });
  const keepDetail = el('span', { class: 'pick-detail' });
  const modeRow = (value, titleNode, detailNode) => el('label', { class: 'pick-row move-project-mode' },
    el('input', { type: 'radio', name: 'move-project-mode', value, checked: mode === value, onchange: () => { mode = value; } }),
    el('span', { class: 'pick-text' }, titleNode, detailNode));
  const folderField = el('div', { class: 'field move-project-field' }, el('span', null, 'Folder'),
    el('div', { class: 'move-project-modes', role: 'radiogroup', 'aria-label': 'Folder handling' },
      modeRow('switch-folder', switchTitle, switchDetail),
      modeRow('keep-folder', keepTitle, keepDetail)));
  const fillModes = target => {
    switchTitle.textContent = `Move session to ${target.name}’s folder`;
    switchDetail.textContent = `Switches working directory to ${targetPrimary(target)}. ${target.name}’s folders stay unchanged.`;
    keepTitle.textContent = `Keep current folder and add it to ${target.name}`;
    keepDetail.textContent = `Stays in ${chatFolder}; adds this folder to ${target.name} for all its chats.`;
  };
  if (to !== undefined) {
    const target = options.find(p => p.id === to);
    if (!target || target.id === summary?.project) return false;
    if (!needsChoice(target)) {
      if (!await moveTo(chatId, target.id, target.name, { mode: 'keep-folder' })) return false;
      toast(`Moved to ${target.name}`);
      if (poly.state.chatId === chatId) await poly.openChat(chatId, { reveal: true });
      return true;
    }
    fillModes(target);
    return Boolean(await shell.dialog({ title: `Move chat to ${target.name}`, className: 'dialog-wide move-project-dialog', body: folderField, submit: 'Move', onSubmit: async () => {
      const ok = await moveTo(chatId, target.id, target.name, { mode, confirmedFolder: mode === 'keep-folder' ? chatFolder : '' });
      if (!ok) throw Object.assign(new Error('Cancelled'), { stay: true });
      toast(`Moved to ${target.name}`);
      if (poly.state.chatId === chatId) await poly.openChat(chatId, { reveal: true });
      return true;
    } }));
  }
  const currentId = options.some(p => p.id === summary?.project) ? summary.project : '';
  const select = el('select', { class: 'input', 'aria-label': 'Project' }, el('option', { value: '' }, 'No project'), options.map(p => el('option', { value: p.id }, p.name)));
  select.value = currentId;
  let submitBtn = null;
  const sync = () => {
    const picked = options.find(p => p.id === select.value) || null;
    const unchanged = select.value === currentId;
    const showModes = !unchanged && needsChoice(picked);
    folderField.hidden = !showModes;
    if (showModes) fillModes(picked);
    if (submitBtn) submitBtn.disabled = unchanged;
  };
  select.addEventListener('change', sync);
  sync();
  return shell.dialog({
    title: 'Move chat to project', className: 'dialog-wide move-project-dialog',
    body: [el('div', { class: 'field' }, el('span', null, 'Project'), select), folderField],
    submit: 'Move',
    onOpen: node => { submitBtn = node.querySelector('button[type="submit"]'); sync(); },
    onSubmit: async () => {
      if (select.value === currentId) return false;
      const picked = options.find(p => p.id === select.value) || null;
      const chosenMode = needsChoice(picked) ? mode : 'keep-folder';
      const ok = await moveTo(chatId, picked ? picked.id : null, picked?.name || 'No project', { mode: chosenMode, confirmedFolder: chosenMode === 'keep-folder' ? chatFolder : '' });
      if (!ok) throw Object.assign(new Error('Cancelled'), { stay: true });
      toast(picked ? `Moved to ${picked.name}` : 'Moved to General');
      await poly.openChat(chatId, { reveal: true });
      return true;
    },
  });
}
// The Fork dialog: Full history up to a reply, or Fresh context (an empty chat with a draft referencing this one). From the
// chat's own menu, From names the reply by the message it answers, the latest first chosen. From a message's right-click or
// hover (`conversation.js` `forkItem`) the place is chosen already: `at`, a `{ turn }` or a `{ message }` (one's own goes in the
// new chat's box).
export async function forkChat(chatId, at = null) {
  const source = summaryOf(chatId);
  const points = at ? [] : (await poly.post(`/api/chats/${enc(chatId)}/branch-points`, {})).reverse();
  const hasHistory = Boolean(at) || points.length > 0;
  if (!hasHistory && source?.empty) { toast('This chat has nothing to fork yet.'); return; }
  // The source's selection: the open chat's at hand, another's read with no records (`after` past its last).
  const own = poly.state.chat?.id === chatId ? poly.state.chat.selection
    : (await poly.get(`/api/chats/${enc(chatId)}?after=${Number.MAX_SAFE_INTEGER}`).catch(() => null))?.chat?.selection;
  let choice = { agent: own?.agent || source?.agent || points[0]?.agent || poly.state.settings?.order?.[0] || 'claude', model: own?.model ?? null, effort: own?.effort ?? null };
  let mode = hasHistory ? 'full' : 'fresh';

  const from = el('select', { 'aria-label': 'From' }, points.map((point, index) => {
    const words = point.text.replace(/\s+/g, ' ');
    return el('option', { value: point.turn }, index ? `${words.length > 60 ? `${words.slice(0, 60).trimEnd()}…` : words || 'Message'} · ${age(point.at)}` : 'Latest reply');
  }));
  const fromField = el('div', { class: 'field' }, el('span', null, 'From'), el('span', { class: 'select-box' }, from, icon('chevron-down')));
  const pickerHost = el('div', { class: 'fork-agent' });
  const agentField = el('div', { class: 'field' }, el('span', null, 'Continue with'), pickerHost);
  const syncMode = () => {
    agentField.hidden = mode !== 'full';
    fromField.hidden = mode !== 'full' || points.length < 2;
  };
  // A mode is its name; what it makes, or why it cannot be chosen, is its tooltip (Orca `OptionChoiceSubmenu.tsx`: an
  // option's description on hover).
  const modeRow = (value, name, detail, disabled = false) => {
    const radio = el('input', { type: 'radio', name: 'fork-mode', value, checked: mode === value, disabled, onchange: () => { mode = value; syncMode(); } });
    return el('label', { class: `pick-row fork-mode${disabled ? ' done' : ''}`, title: detail }, radio, el('span', { class: 'pick-name' }, name));
  };
  const modes = el('div', { class: 'fork-modes', role: 'radiogroup', 'aria-label': 'Fork context' },
    modeRow('full', 'Full history', hasHistory ? 'A new chat with this conversation up to a reply' : 'No finished reply to fork from yet', !hasHistory),
    modeRow('fresh', 'Fresh context', 'A new chat that starts empty, with a link to this one'));
  syncMode();

  const worktree = el('input', { type: 'checkbox' });
  let control = null;
  return shell.dialog({ title: at ? 'Fork from here' : 'Fork chat', className: 'fork-dialog', body: [
    ...(at ? [] : [el('div', { class: 'field' }, el('span', null, 'Context'), modes)]),
    fromField,
    agentField,
    el('label', { class: 'pick-row' }, worktree, el('span', { class: 'pick-name' }, 'Create a new worktree'))],
  submit: 'Fork',
  onOpen: () => {
    if (hasHistory) control = poly.models?.control?.(pickerHost, { value: choice, onChange: value => { choice = { ...value }; } }) || null;
  },
  onSubmit: async () => {
    if (mode === 'fresh') {
      const made = await poly.post(`/api/chats/${enc(chatId)}/continue-chat`, { worktree: worktree.checked });
      await shell.readProjects(); await poly.openChat(made.id, { reveal: true });
      if (made.draft) poly.composer.fill(made.draft);
      return true;
    }
    const made = await poly.post(`/api/chats/${enc(chatId)}/fork`, { ...(at || { turn: from.value }), worktree: worktree.checked, agent: choice.agent });
    // What the control shows, "Default model" and the CLI's own effort included (null), is the new chat's selection.
    await poly.post(`/api/chats/${enc(made.id)}/select`, { agent: choice.agent, model: choice.model ?? null, effort: choice.effort ?? null });
    await shell.readProjects(); await poly.openChat(made.id, { reveal: true });
    if (made.prompt && poly.state.chatId === made.id) poly.composer.put(made.prompt);
    return true;
  } }).finally(() => { control?.dispose(); control = null; });
}
// Rename chat dialog with the current title pre-selected.
export async function renameChat(chatId) {
  const input = el('input', { class: 'input', value: titleOf(chatId), placeholder: 'Add a title…', 'aria-label': 'Chat title', autocomplete: 'off' });
  await shell.dialog({
    title: 'Rename chat', body: [input], submit: 'Save',
    onSubmit: async () => { await setChatTitle(chatId, input.value); return true; },
  });
  // The dialog gives the focus back to what opened it. Where that has gone (the menu it was chosen from, or the row,
  // drawn again with its new title), the focus goes to the chat's row, a moment after the dialog has gone, as Radix's
  // FocusScope gives it back (WebKit refuses it in the same moment).
  setTimeout(() => {
    if (document.activeElement === document.body) document.querySelector(`.chat-row[data-chat="${CSS.escape(chatId)}"]`)?.focus({ preventScroll: true });
  }, 0);
}

async function saveTags(tags) {
  const saved = await poly.post('/api/settings', { tags });
  poly.state.settings = saved;
  shell.emit('settings', saved);
  return saved.tags || [];
}
function tagUsageCounts() {
  const seen = new Map();
  const note = chat => {
    if (!chat?.id || !chat.tags?.length) return;
    for (const id of chat.tags) {
      if (!seen.has(id)) seen.set(id, new Set());
      seen.get(id).add(chat.id);
    }
  };
  for (const project of poly.state.projects || []) {
    for (const chat of project.chats || []) note(chat);
    for (const chat of project.sides || []) note(chat);
  }
  return seen;
}
export function editTags({ startAdding = false } = {}) {
  const rows = el('div', { class: 'tag-rows' });
  let tags = [...(poly.state.settings?.tags || [])];
  let draft = startAdding ? { name: '', color: nextTagColor(tags) } : null;
  let draggingId = null;
  let savingDraft = false;
  const write = next => saveTags(next).then(saved => { tags = saved; draw(); return saved; }, error => { shell.fail(error); draw(); return null; });
  const moveTag = (from, to) => {
    if (from === to || from < 0 || to < 0 || from >= tags.length || to >= tags.length) return;
    const next = [...tags];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    return write(next);
  };
  async function removeTag(tag, count) {
    if (count > 0) {
      const yes = await poly.ui.confirm({
        title: `Remove "${tag.name}"?`,
        body: `This removes the tag from ${plural(count, 'chat', 'chats')}.`,
        confirm: 'Remove',
        danger: true,
      });
      if (!yes) return;
    }
    await write(tags.filter(item => item.id !== tag.id));
  }
  function clearDropHints() {
    for (const item of rows.querySelectorAll('.drop-before, .drop-after')) item.classList.remove('drop-before', 'drop-after');
  }
  function renameIn(row, tag) {
    const label = row.querySelector('.tag-name');
    if (!label) return;
    row.draggable = false;
    const field = el('input', { class: 'rename-field', value: tag.name, 'aria-label': 'Tag name', autocomplete: 'off' });
    field.spellcheck = false;
    let done = false;
    const finish = save => {
      if (done) return;
      done = true;
      const name = field.value.trim();
      if (save && name && name !== tag.name) write(tags.map(item => (item.id === tag.id ? { ...item, name } : item)));
      else draw();
    };
    // Enter saves and Esc cancels the inline rename without closing the surrounding Manage tags dialog.
    field.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); finish(true); }
      else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish(false); }
    });
    field.addEventListener('blur', () => finish(true));
    label.replaceWith(field);
    field.focus();
    field.select();
  }
  async function commitDraft(field, { refocus = false } = {}) {
    if (!draft || savingDraft) return false;
    const name = (field ? field.value : draft.name).trim();
    if (!name) { field?.focus(); return false; }
    savingDraft = true;
    const color = draft.color;
    try {
      const saved = await saveTags([...tags, { name, color }]);
      tags = saved;
      draft = null;
      draw();
      if (refocus) add.focus();
      return true;
    } catch (error) {
      shell.fail(error);
      draw({ focusDraft: true });
      return false;
    } finally {
      savingDraft = false;
    }
  }
  function draw({ focusDraft = false } = {}) {
    const counts = tagUsageCounts();
    const list = tags.map((tag, index) => {
      const count = counts.get(tag.id)?.size || 0;
      const row = el('div', { class: 'tag-row', dataset: { id: tag.id } });
      if (tags.length > 1) {
        row.draggable = true;
        row.addEventListener('dragstart', event => {
          draggingId = tag.id;
          row.classList.add('dragging');
          if (event.dataTransfer) {
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('text/plain', tag.id);
          }
        });
        for (const type of ['dragenter', 'dragover']) row.addEventListener(type, event => {
          if (!draggingId || draggingId === tag.id) return;
          event.preventDefault();
          if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
          clearDropHints();
          const rect = row.getBoundingClientRect();
          row.classList.add(event.clientY > rect.top + rect.height / 2 ? 'drop-after' : 'drop-before');
        });
        row.addEventListener('dragleave', event => {
          if (!row.contains(event.relatedTarget)) row.classList.remove('drop-before', 'drop-after');
        });
        row.addEventListener('drop', event => {
          if (!draggingId || draggingId === tag.id) return;
          event.preventDefault();
          const after = row.classList.contains('drop-after');
          clearDropHints();
          const from = tags.findIndex(item => item.id === draggingId);
          const to = tags.findIndex(item => item.id === tag.id);
          draggingId = null;
          if (from < 0 || to < 0) return;
          const target = after ? (from < to ? to : to + 1) : (from < to ? to - 1 : to);
          moveTag(from, target);
        });
        row.addEventListener('dragend', () => {
          draggingId = null;
          row.classList.remove('dragging');
          clearDropHints();
        });
      }
      row.append(
        el('button', { type: 'button', class: 'icon-btn tag-color', title: 'Color', 'aria-label': `Color of ${tag.name}`, onclick: event => menu(event.currentTarget, [
          { heading: 'Color' },
          ...TAG_COLORS.map(([value, label]) => ({ label, mark: tagDot({ name: label, color: value }), checked: tag.color === value,
            run: () => write(tags.map(item => (item.id === tag.id ? { ...item, color: value } : item))) })),
        ]) }, tagDot(tag)),
        el('button', { type: 'button', class: 'tag-name', onclick: () => renameIn(row, tag) }, tag.name),
        el('span', { class: 'tag-count' }, plural(count, 'chat', 'chats')),
        el('button', { type: 'button', class: 'icon-btn', title: 'More', 'aria-label': `${tag.name} options`, onclick: event => menu(event.currentTarget, [
          { label: 'Rename', run: () => renameIn(row, tag) },
          { label: 'Move up', disabled: index === 0, run: () => moveTag(index, index - 1) },
          { label: 'Move down', disabled: index === tags.length - 1, run: () => moveTag(index, index + 1) },
          '-',
          { label: `Remove ${tag.name}…`, danger: true, run: () => removeTag(tag, count).catch(shell.fail) },
        ]) }, icon('more')));
      return row;
    });
    let draftInput = null;
    if (draft) {
      draftInput = el('input', { class: 'rename-field tag-draft-input', value: draft.name, placeholder: 'Tag name', 'aria-label': 'New tag name', autocomplete: 'off' });
      draftInput.spellcheck = false;
      draftInput.addEventListener('input', () => { if (draft) draft.name = draftInput.value; });
      draftInput.addEventListener('keydown', event => {
        if (event.key === 'Enter') {
          event.preventDefault();
          event.stopPropagation();
          void commitDraft(draftInput, { refocus: true });
        } else if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          draft = null;
          draw();
          add.focus();
        }
      });
      const colorButton = el('button', { type: 'button', class: 'icon-btn tag-color', title: 'Color', 'aria-label': 'Color of new tag', onclick: event => menu(event.currentTarget, [
        { heading: 'Color' },
        ...TAG_COLORS.map(([value, label]) => ({ label, mark: tagDot({ name: label, color: value }), checked: draft?.color === value,
          run: () => { if (!draft) return; draft.color = value; draw({ focusDraft: true }); } })),
      ]) }, tagDot({ name: 'New tag', color: draft.color }));
      const saveButton = el('button', { type: 'button', class: 'icon-btn', title: 'Save tag', 'aria-label': 'Save tag', onclick: () => { void commitDraft(draftInput, { refocus: true }); } }, icon('check'));
      const cancelButton = el('button', { type: 'button', class: 'icon-btn', title: 'Cancel', 'aria-label': 'Cancel new tag', onclick: () => { draft = null; draw(); add.focus(); } }, icon('close'));
      list.push(el('div', { class: 'tag-row tag-row-draft' }, colorButton, draftInput, saveButton, cancelButton));
    }
    if (!list.length) {
      rows.replaceChildren(el('p', { class: 'pick-state tag-empty' }, 'No tags yet. Add a tag to organize and filter chats.'));
    } else {
      rows.replaceChildren(...list);
    }
    if (focusDraft && draftInput) draftInput.focus();
  }
  const add = el('button', { type: 'button', class: 'btn', onclick: () => {
    if (draft) { rows.querySelector('.tag-draft-input')?.focus(); return; }
    draft = { name: '', color: nextTagColor(tags) };
    draw({ focusDraft: true });
  } }, icon('plus'), 'Add tag');
  draw();
  return shell.dialog({
    title: 'Manage tags', className: 'tags-dialog', body: [rows, el('div', null, add)], submit: 'Done', cancel: null,
    onSubmit: async () => {
      if (draft && draft.name.trim()) {
        const ok = await commitDraft(rows.querySelector('.tag-draft-input'));
        if (!ok) throw Object.assign(new Error(), { stay: true });
      }
      return true;
    },
  });
}


// Assign a main chat (or reassign an existing side chat) as a side chat of another main chat on the same machine.
export async function attachSideChat(chatId) {
  const summary = summaryOf(chatId);
  if (!summary || summary.archived) return false;
  const sourceProject = shell.projectById(summary.project);
  const machine = sourceProject?.connection || null;
  const candidates = [];
  for (const project of shell.ordered(poly.state.projects)) {
    if ((project.connection || null) !== machine) continue;
    for (const chat of project.chats || []) {
      if (chat.archived || chat.sideParent || chat.id === chatId || chat.id === summary.sideParent) continue;
      candidates.push({ chat, project, sameProject: project.id === summary.project });
    }
  }
  candidates.sort((a, b) =>
    Number(b.sameProject) - Number(a.sameProject)
    || (b.chat.updatedAt || '').localeCompare(a.chat.updatedAt || ''));
  if (!candidates.length) {
    toast('No other main chats on this machine to attach to.', { error: true });
    return false;
  }
  const input = el('input', { class: 'input', type: 'search', placeholder: 'Search chats…', autocomplete: 'off', 'aria-label': 'Parent chat' });
  input.spellcheck = false;
  const list = el('div', { class: 'dialog-scroll folder-list', role: 'radiogroup', 'aria-label': 'Parent chat' });
  let selectedId = candidates[0].chat.id;
  let submitBtn = null;

  function draw() {
    const words = input.value.trim().toLocaleLowerCase();
    const shown = candidates.filter(({ chat, project }) => !words
      || `${chat.title || ''} ${project.name || ''}`.toLocaleLowerCase().includes(words));
    if (selectedId && !shown.some(item => item.chat.id === selectedId)) selectedId = shown[0]?.chat.id || '';
    else if (!selectedId && shown.length) selectedId = shown[0].chat.id;
    if (submitBtn) submitBtn.disabled = !selectedId;
    if (!shown.length) {
      list.replaceChildren(el('p', { class: 'pick-state' }, 'No matching chats.'));
      return;
    }
    list.replaceChildren(...shown.map(({ chat, project }) => {
      const checked = selectedId === chat.id;
      const radio = el('input', { type: 'radio', name: 'attach-side-parent', value: chat.id, checked });
      const detail = [project.standalone ? 'General' : project.name, chat.updatedAt ? age(chat.updatedAt) : ''].filter(Boolean).join(' · ');
      const row = el('label', { class: `pick-row${checked ? ' selected' : ''}` },
        radio,
        el('span', { class: 'pick-text' },
          el('span', { class: 'pick-name' }, chat.title || 'New chat'),
          el('span', { class: 'pick-detail' }, detail)));
      radio.addEventListener('change', () => {
        selectedId = chat.id;
        if (submitBtn) submitBtn.disabled = false;
        for (const item of list.querySelectorAll('.pick-row')) item.classList.toggle('selected', item === row);
      });
      return row;
    }));
  }
  input.addEventListener('input', draw);
  draw();

  const label = summary.sideParent ? 'Move to side chat of' : 'Make side chat of';
  return Boolean(await shell.dialog({
    title: machine ? connectionLabel(machine, label) : label,
    className: 'dialog-wide',
    submit: 'Attach',
    body: [input, list],
    onOpen: node => { submitBtn = node.querySelector('button[type="submit"]'); submitBtn.disabled = !selectedId; input.focus(); },
    onSubmit: async () => {
      if (!selectedId) throw new Error('Choose a parent chat.');
      const target = candidates.find(item => item.chat.id === selectedId);
      const previousParent = summary.sideParent || null;
      const attached = await poly.post(`/api/chats/${enc(chatId)}/attach-side`, { parentId: selectedId });
      shell.emit('side-attached', { id: chatId, parentId: previousParent, nextParentId: selectedId });
      await shell.readProjects();
      const { reopenSideChat } = await import('../final-conversation/side.js');
      await reopenSideChat(poly, {
        parentId: selectedId,
        sideId: chatId,
        agent: attached?.agent || summary.agent || null,
        title: attached?.title || summary.title || 'Side chat',
      });
      toast(`Moved to side chat of ${target?.chat.title || 'main chat'}`);
      return true;
    },
  }));
}

// Singleton Projects index tab opened in the current chat's panes: if left open in another chat's hidden panes, close it
// first so `poly.tabs.open` opens it in the active panes instead of focusing an off-screen tab.
export async function openProjects() {
  if (poly.tabs.has('projects-index') && !poly.tabs.list().some(tab => tab.id === 'projects-index')) await poly.tabs.close('projects-index', { forget: true });
  return poly.tabs.open({ id: 'projects-index', kind: 'output', title: 'Projects', reopen: openProjects,
    mount(host) {
      // Projects index table: search and Add project (the add menu) above a live list (synced via `index` events) with
      // project name, last updated timestamp, Pin, New chat, and the standard project context menu.
      const search = el('input', { class: 'input', type: 'search', placeholder: 'Search projects', 'aria-label': 'Search projects' });
      const list = el('div', { class: 'dialog-scroll' });
      host.append(el('section', { class: 'wb-fill item-tab' }, el('h2', null, 'Projects'),
        el('div', { class: 'pick-row' }, search,
          el('button', { type: 'button', class: 'btn', 'aria-haspopup': 'menu', onclick: event => addProjectMenu(event.currentTarget) }, 'Add project')),
        el('div', { class: 'pick-row' }, el('span', { class: 'spacer' }, 'Name'), el('span', null, 'Updated')), list));
      const act = run => () => Promise.resolve(run()).catch(shell.fail);
      function draw() {
        const query = search.value.trim().toLocaleLowerCase();
        const projects = shell.ordered(poly.state.projects).filter(p => !p.standalone && `${p.name} ${p.path}`.toLocaleLowerCase().includes(query));
        list.replaceChildren(...(projects.length ? projects.map(project => el('div', { class: 'pick-row' },
          el('button', { type: 'button', class: 'side-row spacer', title: folderWords(project, project.path), onclick: act(() => poly.openProject(project.id, { reveal: true, focus: true })) },
            projectMark(project), el('span', { class: 'side-label' }, project.name)),
          el('time', { datetime: project.updatedAt || '', title: project.updatedAt || 'No recorded update' }, project.updatedAt ? poly.ui.time(project.updatedAt) : '—'),
          el('button', { type: 'button', class: 'icon-btn', title: project.pinned ? 'Unpin' : 'Pin', 'aria-label': `${project.pinned ? 'Unpin' : 'Pin'} ${project.name}`, onclick: act(() => pinProject(project.id)) }, icon('pin')),
          el('button', { type: 'button', class: 'icon-btn', title: `New chat in ${project.name}`, 'aria-label': `New chat in ${project.name}`, disabled: !project.available || notConnected(project), onclick: act(() => poly.newChat(project.id, { reveal: true, focus: true })) }, icon('plus')),
          el('button', { type: 'button', class: 'icon-btn', title: 'More', 'aria-label': `${project.name} options`, 'aria-haspopup': 'menu', onclick: event => projectMenu(event.currentTarget, project.id) }, icon('more'))))
          : [el('p', { class: 'pick-state' }, query ? 'No matching projects.' : 'No projects.')]));
      }
      search.addEventListener('input', draw);
      const off = poly.on('index', draw); draw(); shell.readProjects().catch(shell.fail);
      return off;
    } });
}
