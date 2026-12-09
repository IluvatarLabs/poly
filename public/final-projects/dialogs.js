// Dialogs and the Projects page are loaded only at their first use.
import { poly, shell } from '../core.js';
import { connectionLabel, connectionOption } from '../final-sidebar/shared.js';
import { addFolders, addOne, afterAdding, age, agentName, baseName, cliName, folderWords, machineName, nextTagColor, notConnected, pinProject, plural, projectMark, projectMenu, putProject, removeProject, sameFolder, setChatTitle, summaryOf, TAG_COLORS, tagDot, titleOf } from '../projects.js';
const { el, icon, menu, toast } = poly.ui;
const enc = encodeURIComponent;

// In the native app, + and ⌘O open the macOS folder picker directly; remote folders use the folder browser dialog, and
// the browser backup (which has no native picker) shows a path/create dialog with "Start from scratch".
export async function addProject(path = null, { scratch = false } = {}) {
  if (typeof path === 'string' && path) return addFolders([path]);
  if (!scratch && poly.app.native && typeof poly.app.pickFolder === 'function') {
    const folder = await poly.app.pickFolder();
    return folder ? addFolders([folder]) : undefined;
  }
  const connected = (poly.state.connections || []).filter(c => c.state === 'connected');
  const machine = el('select', { class: 'input', 'aria-label': 'Machine' }, el('option', { value: '' }, 'Local'), connected.map(connectionOption));
  const mode = el('select', { class: 'input', 'aria-label': 'Folder choice' },
    el('option', { value: 'existing' }, 'Existing folder'), el('option', { value: 'new' }, 'Start from scratch'));
  if (scratch) mode.value = 'new';
  const input = el('input', { class: 'input', placeholder: '~/projects/frontend', autocomplete: 'off', 'aria-label': 'Folder' });
  input.spellcheck = false;
  const browse = poly.app.native ? el('button', { type: 'button', class: 'btn', onclick: async () => {
    const folder = await poly.app.pickFolder();
    if (folder) input.value = folder;
  } }, 'Choose folder…') : null;
  machine.addEventListener('change', () => { if (browse) browse.hidden = Boolean(machine.value); });
  let close = null;
  const cloneBtn = el('button', { type: 'button', class: 'btn', onclick: () => { close?.(null); cloneRepository().catch(shell.fail); } }, 'Clone repository…');
  return shell.dialog({
    // "Create project" dialog: target machine (when remotes are connected) and source folder.
    title: 'Create project', submit: 'Create project', extra: cloneBtn,
    onOpen: (_node, finish) => { close = finish; },
    body: [connected.length ? el('label', { class: 'field' }, el('span', null, 'Machine'), machine) : null,
      el('div', { class: 'field' }, el('span', null, 'Source folder'), mode, el('div', { class: 'order-item' }, input, browse))].filter(Boolean),
    onSubmit: async () => {
      let added;
      try { added = await addOne(input.value.trim(), null, { createFolder: mode.value === 'new', ...(machine.value ? { connection: machine.value } : {}) }); }
      catch (error) {
        // Start from scratch on a folder already there: the engine's words (`createProjectFolder`), and the choice here
        // that adds it.
        if (mode.value === 'new' && error.code === 'invalid' && error.message.startsWith('There is already a folder at ')) throw new Error(`${error.message} Choose Existing folder to add it.`);
        throw error;
      }
      await afterAdding([added]);
      return true;
    },
  });
}

function repoNameFromUrl(raw) {
  const clean = String(raw || '').trim().replace(/[?#].*$/, '').replace(/\/+$/, '').replace(/\.git$/i, '');
  const tail = clean.split(/[/:]/).pop() || '';
  return tail && tail !== '.' && tail !== '..' ? tail : '';
}

function defaultCloneParent() {
  const active = poly.state.project && !poly.state.project.standalone && !poly.state.project.connection ? poly.state.project.path : '';
  const first = active || (poly.state.projects || []).find(p => !p.standalone && !p.connection && p.path)?.path || '';
  if (!first) return '~';
  const clean = first.replace(/\/+$/, '');
  const cut = clean.lastIndexOf('/');
  return cut > 0 ? clean.slice(0, cut) : '~';
}

// Clone a GitHub repository (`gh repo list` + `gh repo clone`) or any Git URL (`git clone`) into a chosen folder and
// open it as a project.
export function cloneRepository() {
  const connected = (poly.state.connections || []).filter(c => c.state === 'connected');
  const machine = el('select', { class: 'input', 'aria-label': 'Machine' }, el('option', { value: '' }, 'Local'), connected.map(connectionOption));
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

  const parentInput = el('input', { class: 'input', value: defaultCloneParent(), placeholder: '~/projects', autocomplete: 'off', 'aria-label': 'Parent folder' });
  parentInput.spellcheck = false;
  const browse = poly.app.native ? el('button', { type: 'button', class: 'btn', onclick: async () => {
    const folder = await poly.app.pickFolder();
    if (folder) { parentInput.value = folder; updatePreview(); }
  } }, 'Choose folder…') : null;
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
    const query = machine.value ? `?connection=${enc(machine.value)}` : '';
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
  machine.addEventListener('change', () => {
    selectedRepo = '';
    if (browse) browse.hidden = Boolean(machine.value);
    if (machine.value && parentInput.value === defaultCloneParent()) { parentInput.value = '~'; updatePreview(); }
    if (source.value === 'github') loadRepos();
  });
  updatePreview();

  return shell.dialog({
    title: 'Clone repository', className: 'dialog-wide clone-dialog', submit: 'Clone & open',
    body: [
      connected.length ? el('label', { class: 'field' }, el('span', null, 'Machine'), machine) : null,
      el('label', { class: 'field' }, el('span', null, 'Source'), source),
      ghWrap,
      urlWrap,
      el('div', { class: 'field' }, el('span', null, 'Clone into'), el('div', { class: 'order-item' }, parentInput, browse)),
      el('label', { class: 'field' }, el('span', null, 'Folder name'), nameInput),
      el('label', { class: 'field' }, el('span', null, 'Branch (optional)'), branchInput),
      preview,
    ].filter(Boolean),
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
        ...(machine.value ? { connection: machine.value } : {}),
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
      await poly.openChat(chat.id, { reveal: true });
      toast(`Opened ${chat.title || 'PR chat'}`);
      return true;
    },
  });
}

// Folder browser for remote hosts (or local folders in the browser backup): supports typing a path, clicking subfolders,
// and navigating up to the parent directory. Walks up toward `~` if `startPath` no longer exists.
function remoteBrowser(connectionId = null, startPath = '~') {
  const input = el('input', { class: 'input', placeholder: '~/projects/api', autocomplete: 'off', 'aria-label': 'Current folder path' });
  input.spellcheck = false;
  const up = el('button', { type: 'button', class: 'icon-btn', title: 'Go to parent folder', 'aria-label': 'Go to parent folder', disabled: true }, icon('arrow-up'));
  const list = el('div', { class: 'dialog-scroll folder-list' });
  const state = text => el('p', { class: 'pick-state' }, text);
  const join = (folder, child) => `${folder.replace(/\/+$/, '')}/${child}`;
  const parentOf = folder => {
    const clean = String(folder || '').replace(/\/+$/, '');
    const cut = clean.lastIndexOf('/');
    return cut <= 0 ? (clean.startsWith('/') ? '/' : '') : clean.slice(0, cut);
  };
  // A later read, or a key typed, drops the answer of the one before it.
  let ticket = 0;
  let timer = null;
  let parent = null;
  function browse(path, follow, fallback = false) {
    const mine = ++ticket;
    parent = null;
    up.disabled = true;
    if (!path) { list.replaceChildren(state('Enter a full folder path to browse')); return; }
    list.replaceChildren(el('p', { class: 'pick-state' }, el('span', { class: 'spinner' }), 'Loading folder contents…'));
    const query = connectionId ? `connection=${enc(connectionId)}&path=${enc(path)}` : `path=${enc(path)}`;
    poly.get(`/api/folders?${query}`).then(listing => {
      if (mine !== ticket) return;
      parent = listing.parent;
      up.disabled = !parent;
      if (follow) input.value = listing.path;
      list.replaceChildren(...(listing.folders.length
        ? listing.folders.map(folder => el('button', { type: 'button', class: 'pick-row folder-row', title: join(listing.path, folder), onclick: () => browse(join(listing.path, folder), true) },
          icon('folder'), el('span', { class: 'pick-name' }, folder)))
        : [state('No folders found in this directory.')]));
    }, error => {
      if (mine !== ticket) return;
      if (fallback && path !== '~') {
        const next = parentOf(path);
        browse(next && next !== path ? next : '~', true, next && next !== path && next !== '/');
        return;
      }
      list.replaceChildren(el('p', { class: 'pick-state failed' }, `Unable to load this folder. ${error.message}`));
    });
  }
  input.addEventListener('input', () => {
    ticket += 1;
    clearTimeout(timer);
    timer = setTimeout(() => browse(input.value.trim(), false), 150);
  });
  up.addEventListener('click', () => { if (parent) browse(parent, true); });
  return { body: [el('div', { class: 'folder-path' }, up, input), list], open: () => browse(startPath || '~', true, true), path: () => input.value.trim() };
}

// Choose folder… for a chat whose folder went missing. Uses the native macOS folder panel on this Mac when available;
// falls back to the folder browser dialog in the browser backup and on remote machines.
export async function chooseChatFolder(chatId, currentFolder = '') {
  const connection = poly.state.project?.connection || null;
  if (!connection && poly.app.native && typeof poly.app.pickFolder === 'function') {
    return (await poly.app.pickFolder()) || null;
  }
  const start = currentFolder ? currentFolder.replace(/\/+$/, '').replace(/\/[^/]+$/, '') || '~' : '~';
  const browser = remoteBrowser(connection, start);
  let chosen = null;
  const ok = await shell.dialog({
    title: connection ? connectionLabel(connection, `Choose folder on ${machineName(connection)}`) : 'Choose folder',
    className: 'dialog-wide remote-folder',
    body: browser.body,
    submit: 'Choose folder',
    onOpen: browser.open,
    onSubmit: async () => {
      const value = browser.path();
      if (!value) throw new Error('Choose a folder first.');
      chosen = value;
      return true;
    },
  });
  return ok ? chosen : null;
}
export function addRemoteFolder(connectionId) {
  const name = machineName(connectionId);
  const browser = remoteBrowser(connectionId);
  return shell.dialog({
    title: connectionLabel(connectionId, `Add a folder on ${name}`), className: 'dialog-wide remote-folder', body: browser.body, submit: 'Add',
    onOpen: browser.open,
    onSubmit: async () => {
      const request = { path: browser.path(), connection: connectionId };
      let project;
      try { project = await poly.post('/api/projects', request); }
      catch (error) {
        if (error.code !== 'unavailable' || !error.message.startsWith('There is no folder at ')) throw error;
        if (!await poly.ui.confirm({ title: 'Create missing folder?', body: `Create ${request.path} on ${name} before adding the project?`, confirm: 'Create folder' })) return false;
        project = await poly.post('/api/projects', { ...request, createFolder: true });
      }
      await afterAdding([{ project, known: Boolean(shell.projectById(project.id)) }]);
      return true;
    },
  });
}

// Pick an additional folder on a remote host using the remote folder browser.
function pickRemoteFolder(connectionId) {
  const browser = remoteBrowser(connectionId);
  return shell.dialog({ title: connectionLabel(connectionId, `Add a folder on ${machineName(connectionId)}`), className: 'dialog-wide remote-folder', body: browser.body, submit: 'Add',
    onOpen: browser.open, onSubmit: () => browser.path() || null });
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
      ? el('p', { class: 'pick-state' }, `${cliName(item.agent)} is not installed`)
      : el('div', { class: 'pick-state failed' }, el('span', { class: 'spacer' }, `Couldn't read ${cliName(item.agent)}'s projects. ${item.message || ''}`.trim()),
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

const PROJECT_EMOJIS = ['🚀', '⚡', '🧠', '📦', '🔧', '🎨', '🔒', '🌐', '📱', '🤖', '🔬', '🗂️'];
const PROJECT_EMOJI_RE = /(?:\p{Extended_Pictographic}|\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3)/u;
function isValidProjectEmoji(value) {
  if (!value) return true;
  if (/[<>&\x00-\x1f\x7f]/.test(value) || value.length > 32) return false;
  if (typeof Intl?.Segmenter === 'function') {
    const segments = [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(value)];
    if (segments.length !== 1) return false;
  }
  return PROJECT_EMOJI_RE.test(value);
}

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
  // Project icon, color, and optional emoji matching the sidebar appearance badges.
  const marker = el('select', { class: 'input', 'aria-label': 'Project icon' }, [['folder', 'Folder'], ['code', 'Code Brackets'], ['terminal', 'Terminal'], ['globe', 'Globe'], ['pencil', 'Pencil'], ['branch', 'Branch']].map(([value, label]) => el('option', { value }, label)));
  const color = el('select', { class: 'input', 'aria-label': 'Project color' }, [['default', 'Default'], ['red', 'Red'], ['orange', 'Orange'], ['yellow', 'Yellow'], ['green', 'Green'], ['blue', 'Blue'], ['purple', 'Purple'], ['pink', 'Pink']].map(([value, label]) => el('option', { value }, label)));
  marker.value = project.appearance?.icon || 'folder'; color.value = project.appearance?.color || 'default';
  const emojiField = el('input', { class: 'input project-emoji-input', value: project.appearance?.emoji || '', placeholder: 'Emoji (e.g. 🚀)', maxlength: 32, autocomplete: 'off', 'aria-label': 'Project emoji' });
  emojiField.spellcheck = false;
  const clearEmoji = el('button', { type: 'button', class: 'btn', onclick: () => { emojiField.value = ''; drawMarker(); emojiField.focus(); } }, 'Clear');
  const emojiButtons = PROJECT_EMOJIS.map(glyph => el('button', {
    type: 'button', class: 'icon-btn project-emoji-pick', title: `Use ${glyph}`, 'aria-label': `Use ${glyph}`, 'aria-pressed': 'false',
    onclick: () => { emojiField.value = glyph; drawMarker(); },
  }, glyph));
  const emojiPicks = el('div', { class: 'project-emoji-picks', role: 'group', 'aria-label': 'Quick pick emoji' }, ...emojiButtons);
  const preview = el('span', { class: 'project-mark-preview' });
  const drawMarker = () => {
    const emoji = emojiField.value.trim();
    const hasEmoji = Boolean(emoji);
    const validEmoji = hasEmoji && isValidProjectEmoji(emoji);
    preview.replaceChildren(projectMark({ name: project.name, appearance: { icon: marker.value, color: color.value, ...(validEmoji ? { emoji } : {}) } }));
    color.disabled = validEmoji;
    color.title = validEmoji ? 'Clear emoji to pick an icon color' : '';
    clearEmoji.hidden = !hasEmoji;
    clearEmoji.disabled = !hasEmoji;
    for (const button of emojiButtons) button.setAttribute('aria-pressed', String(emoji === button.textContent));
  };
  marker.addEventListener('change', () => { if (emojiField.value.trim()) emojiField.value = ''; drawMarker(); });
  color.addEventListener('change', drawMarker);
  emojiField.addEventListener('input', drawMarker);
  drawMarker();
  const rows = el('div', { class: 'edit-folders' });
  const pathField = el('input', { class: 'input', placeholder: '~/projects/frontend', autocomplete: 'off', 'aria-label': 'Folder', hidden: true });
  pathField.spellcheck = false;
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
  // Remote projects support additional folders too (passed to CLIs as additional directories), browsed via the remote host
  // when connected.
  const addButton = el('button', {
    type: 'button', class: 'btn', disabled: away, title: away ? `${machine} is not connected` : null,
    onclick: async () => {
      if (remote) { addFolder(await pickRemoteFolder(project.connection)); return; }
      if (poly.app.native) { addFolder(await poly.app.pickFolder()); return; }
      pathField.hidden = false;
      pathField.focus();
    },
  }, icon('plus'), 'Add folder');
  // In a browser, the path is typed: Return adds it, Esc puts the field away and goes no further.
  pathField.addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); addFolder(pathField.value.trim()); pathField.value = ''; pathField.hidden = true; addButton.focus(); }
    else if (event.key === 'Escape') { event.preventDefault(); pathField.value = ''; pathField.hidden = true; addButton.focus(); }
  });
  draw();
  let close = null;
  const removeButton = el('button', { type: 'button', class: 'btn btn-danger', onclick: () => { close?.(null); removeProject(projectId).catch(shell.fail); } }, 'Remove project…');
  return shell.dialog({
    title: connectionLabel(project.connection, remote ? 'Edit remote project' : 'Edit project'), className: 'dialog-wide edit-project',
    body: [
      el('label', { class: 'edit-label' }, 'Name', nameField),
      el('label', { class: 'edit-label' }, 'Icon', el('span', { class: 'order-item' }, preview, marker)),
      el('label', { class: 'edit-label' }, 'Color', color),
      el('div', { class: 'edit-label project-emoji-field' },
        el('span', null, 'Emoji'),
        el('div', { class: 'order-item project-emoji-row' }, emojiField, clearEmoji),
        emojiPicks),
      el('div', { class: 'edit-label' }, 'Source folders'), rows, pathField, el('div', null, addButton),
    ],
    extra: removeButton, submit: 'Save',
    onOpen: (node, finish) => { close = finish; },
    onSubmit: async () => {
      const emoji = emojiField.value.trim();
      if (!isValidProjectEmoji(emoji)) throw new Error('Choose a single emoji for the project icon.');
      const primary = folders.find(folder => folder.primary) || folders[0];
      const patch = { name: nameField.value.trim() || baseName(primary?.path || project.path) };
      Object.assign(patch, { folders: folders.map(folder => folder.path), primary: primary?.path });
      try { await poly.post(`/api/projects/${enc(projectId)}/update`, patch); }
      catch (error) { throw new Error(`Failed to save project\n${error.message}`); }
      // Push a rename undo entry when the project name changed.
      const before = project.name;
      if (patch.name !== before) poly.undo.push({ location: { projectId }, label: 'Project name restored', undo: () => putProject(projectId, { name: before }), redo: () => putProject(projectId, { name: patch.name }) });
      await poly.post(`/api/projects/${enc(projectId)}/appearance`, { icon: marker.value, color: color.value, ...(emoji ? { emoji } : {}) });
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
        return { id: row.dataset.id || crypto.randomUUID(), name: name.value.trim(), command: command.value.trim() };
      }).filter(action => action.name || action.command);
      const incomplete = actions.find(action => !action.name || !action.command);
      if (incomplete) throw new Error('Each action needs a name and a command.');
      await poly.post(`/api/projects/${enc(projectId)}/environment`, { value: { name: envName.value, setup: script.value, cleanup: cleanup.value, actions } });
      await shell.readProjects();
      return true;
    },
  });
}

// Move a chat to another project (from the menu or via drag-and-drop onto a project row), confirming if the target
// project would gain additional folders.
async function moveTo(chatId, project, name) {
  const body = { project };
  let result = await poly.post(`/api/chats/${enc(chatId)}/move-project`, body);
  if (result.folders) {
    if (!await poly.ui.confirm({ title: `Add folders to ${name}?`, body: `All chats in ${name} will gain access to these folders:\n${result.folders.join('\n')}`, confirm: 'Continue' })) return false;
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
  if (to !== undefined) {
    const target = options.find(p => p.id === to);
    if (!target || target.id === summary?.project) return false;
    if (!await moveTo(chatId, target.id, target.name)) return false;
    toast(`Moved to ${target.name}`);
    if (poly.state.chatId === chatId) await poly.openChat(chatId, { reveal: true });
    return true;
  }
  const target = el('select', { class: 'input', 'aria-label': 'Project' }, el('option', { value: '' }, 'No project'), options.map(p => el('option', { value: p.id }, p.name)));
  target.value = options.some(p => p.id === summary?.project) ? summary.project : '';
  return shell.dialog({ title: 'Move chat to project', body: target, submit: 'Move', onSubmit: async () => {
    if (!await moveTo(chatId, target.value || null, options.find(p => p.id === target.value)?.name || 'project')) return false;
    await poly.openChat(chatId, { reveal: true }); return true;
  } });
}
// "Continue in a new chat…" delegates to the unified Fork dialog in fresh-context mode.
export const continueChat = chatId => forkChat(chatId, null, { mode: 'fresh' });
// Unified Fork dialog offering Full history (native fork or switch note from a chosen reply) or Fresh context (an empty
// new chat with a draft referencing this one). Defaults to the newest reply, or `from` when invoked on a specific reply.
export async function forkChat(chatId, from = null, { mode: initialMode = null } = {}) {
  const source = summaryOf(chatId);
  const points = await poly.post(`/api/chats/${enc(chatId)}/branch-points`, {});
  const hasHistory = Array.isArray(points) && points.length > 0;
  if (!hasHistory && source?.empty) { toast('This chat has nothing to fork yet.'); return; }
  const newest = [...points].reverse();
  // The source's selection: the open chat's at hand, another's read with no records (`after` past its last).
  const own = poly.state.chat?.id === chatId ? poly.state.chat.selection
    : (await poly.get(`/api/chats/${enc(chatId)}?after=${Number.MAX_SAFE_INTEGER}`).catch(() => null))?.chat?.selection;
  const base = { agent: own?.agent || source?.agent || newest[0]?.agent || poly.state.settings?.order?.[0] || 'claude', model: own?.model ?? null, effort: own?.effort ?? null };
  // A reply chosen by its own Fork that the source's agent cannot fork (no recorded fork point of its own) stays chosen,
  // on the next agent of the order, which takes it with the conversation so far; the picker shows which, and can be changed.
  const other = agent => (poly.state.settings?.order || []).find(id => id !== agent) || (agent === 'codex' ? 'claude' : 'codex');
  const picked = from ? points.find(p => p.turn === from) : null;
  let choice = picked && picked.agent === base.agent && picked.native === false ? { agent: other(base.agent), model: null, effort: null } : base;
  // The reply chosen by its own Fork, else the newest the chosen agent can fork from (`drawRows`).
  let turn = picked?.turn || null;
  // A point the fork can start from on the chosen agent: any, on another agent; on the reply's own, a native one.
  const usable = point => point.agent !== choice.agent || point.native !== false;
  let mode = initialMode === 'fresh' || !hasHistory ? 'fresh' : 'full';

  const rows = el('div', { class: 'fork-replies', role: 'radiogroup', 'aria-label': 'Reply to fork from' });
  const empty = el('p', { class: 'dialog-body', hidden: true });
  function drawRows() {
    const shown = newest.filter(usable);
    if (!shown.some(point => point.turn === turn)) turn = shown[0]?.turn || null;
    empty.hidden = shown.length > 0;
    empty.textContent = `No reply here has a fork point of ${agentName(choice.agent)}'s own. Choose another agent.`;
    rows.replaceChildren(...shown.map(point => {
      const box = el('input', { type: 'radio', name: 'fork-reply', value: point.turn, checked: point.turn === turn, onchange: () => { turn = point.turn; } });
      return el('label', { class: 'pick-row fork-reply', title: point.text }, box,
        el('span', { class: 'pick-text' }, el('span', { class: 'pick-name' }, point.text || 'Reply'), el('span', { class: 'pick-detail' }, agentName(point.agent))));
    }));
  }
  const pickerHost = el('div', { class: 'fork-agent' });
  const agentField = el('div', { class: 'field' }, el('span', null, 'Continue with'), pickerHost);
  // Keep the dialog focused on choices; explain file-handling and mode behavior via hover tooltips.
  const fromField = el('div', { class: 'field' }, el('span', { title: 'Earlier replies keep the current files; they do not rewind code' }, 'From'), rows, empty);
  const syncMode = () => {
    const full = mode === 'full';
    agentField.hidden = !full;
    fromField.hidden = !full;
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
  return shell.dialog({ title: 'Fork chat', className: 'dialog-wide fork-dialog', body: [
    el('div', { class: 'field' }, el('span', null, 'Context'), modes),
    agentField,
    fromField,
    el('label', { class: 'pick-row' }, worktree, el('span', { class: 'pick-name' }, 'Create a new worktree'))],
  submit: 'Fork chat',
  onOpen: () => {
    if (hasHistory) {
      drawRows();
      control = poly.models?.control?.(pickerHost, { value: choice, onChange: value => { choice = { ...value }; drawRows(); } }) || null;
    }
  },
  onSubmit: async () => {
    if (mode === 'fresh') {
      const made = await poly.post(`/api/chats/${enc(chatId)}/continue-chat`, { worktree: worktree.checked });
      await shell.readProjects(); await poly.openChat(made.id, { reveal: true });
      if (made.draft) poly.composer.fill(made.draft);
      return true;
    }
    if (!turn) throw new Error('Choose a reply to fork from.');
    const made = await poly.post(`/api/chats/${enc(chatId)}/fork`, { turn, worktree: worktree.checked, agent: choice.agent });
    // What the control shows, "Default model" and the CLI's own effort included (null), is the new chat's selection.
    await poly.post(`/api/chats/${enc(made.id)}/select`, { agent: choice.agent, model: choice.model ?? null, effort: choice.effort ?? null });
    await shell.readProjects(); await poly.openChat(made.id, { reveal: true }); return true;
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


// Singleton Projects index tab opened in the current chat's panes: if left open in another chat's hidden panes, close it
// first so `poly.tabs.open` opens it in the active panes instead of focusing an off-screen tab.
export async function openProjects() {
  if (poly.tabs.has('projects-index') && !poly.tabs.list().some(tab => tab.id === 'projects-index')) await poly.tabs.close('projects-index', { forget: true });
  return poly.tabs.open({ id: 'projects-index', kind: 'output', title: 'Projects', reopen: openProjects,
    mount(host) {
      // Projects index table: search and New project bar above a live list (synced via `index` events) with project name,
      // last updated timestamp, Pin, New chat, and the standard project context menu.
      const search = el('input', { class: 'input', type: 'search', placeholder: 'Search projects', 'aria-label': 'Search projects' });
      const list = el('div', { class: 'dialog-scroll' });
      host.append(el('section', { class: 'wb-fill item-tab' }, el('h2', null, 'Projects'),
        el('div', { class: 'pick-row' }, search,
          el('button', { type: 'button', class: 'btn', onclick: () => cloneRepository().catch(shell.fail) }, 'Clone repository…'),
          el('button', { type: 'button', class: 'btn', onclick: () => addProject().catch(shell.fail) }, 'New project')),
        el('div', { class: 'pick-row' }, el('span', { class: 'spacer' }, 'Name'), el('span', null, 'Updated')), list));
      const act = run => () => Promise.resolve(run()).catch(shell.fail);
      function draw() {
        const query = search.value.trim().toLocaleLowerCase();
        const projects = shell.ordered(poly.state.projects).filter(p => !p.standalone && `${p.name} ${p.path}`.toLocaleLowerCase().includes(query));
        list.replaceChildren(...(projects.length ? projects.map(project => el('div', { class: 'pick-row' },
          el('button', { type: 'button', class: 'side-row spacer', title: folderWords(project, project.path), onclick: act(() => poly.openProject(project.id, { reveal: true })) },
            projectMark(project), el('span', { class: 'side-label' }, project.name)),
          el('time', { datetime: project.updatedAt || '', title: project.updatedAt || 'No recorded update' }, project.updatedAt ? poly.ui.time(project.updatedAt) : '—'),
          el('button', { type: 'button', class: 'icon-btn', title: project.pinned ? 'Unpin' : 'Pin', 'aria-label': `${project.pinned ? 'Unpin' : 'Pin'} ${project.name}`, onclick: act(() => pinProject(project.id)) }, icon('pin')),
          el('button', { type: 'button', class: 'icon-btn', title: `New chat in ${project.name}`, 'aria-label': `New chat in ${project.name}`, disabled: !project.available || notConnected(project), onclick: act(() => poly.newChat(project.id, { reveal: true })) }, icon('plus')),
          el('button', { type: 'button', class: 'icon-btn', title: 'More', 'aria-label': `${project.name} options`, 'aria-haspopup': 'menu', onclick: event => projectMenu(event.currentTarget, project.id) }, icon('more'))))
          : [el('p', { class: 'pick-state' }, query ? 'No matching projects.' : 'No projects.')]));
      }
      search.addEventListener('input', draw);
      const off = poly.on('index', draw); draw(); shell.readProjects().catch(shell.fail);
      return off;
    } });
}
