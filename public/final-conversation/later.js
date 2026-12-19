// What the conversation draws or does only when a person asks for it, fetched at that first use (`conversation.js`,
// `later`), as `projects.js` gives its dialogs to `final-projects/dialogs.js`: an image in its own tab, a failed turn's
// diagnostics, a turn's hook stats, the project menu of the empty chat's line, the work of Copy Chat as Markdown, Copy
// Last Code Block and Auto-fix. Each body but the hook stats' and the image tab's is the one `conversation.js` had.
import { poly, shell } from '../core.js';
import { taskNative } from '../notify.js';
import { connectionMark, connectionOf, folderWords, localMark, machineName, machineState, newProject, newStandaloneChat, notConnected, openFolder, projectMark } from '../projects.js';
import { copyImage, createImageStage, registerZoomTarget } from '../workbench.js';

// Its look arrives with it (`later.css`), before anything is drawn.
if (!document.getElementById('conversation-later-style')) {
  const sheet = Object.assign(document.createElement('link'), { id: 'conversation-later-style', rel: 'stylesheet', href: './final-conversation/later.css' });
  document.head.append(sheet);
  await new Promise(resolve => { sheet.onload = sheet.onerror = resolve; });
}

// Error diagnosis (`TurnErrorDetail.diagnosis`, mapped from the CLI's error code): category, one-sentence cause,
// recommended next step, and handoff category. Omits `platform_incident` and OpenAI status-page lines since nothing is
// queried externally.
const DIAGNOSIS = {
  network: ['Network', 'The service could not be reached', 'Check your network, VPN, or proxy, then try again'],
  auth: ['Auth', 'You may need to sign in again or switch workspaces', 'Sign out and back in, then try again from the intended workspace'],
  permissions: ['Permissions', 'This action requires additional access', 'Switch to the intended workspace or ask an admin for the required access'],
  workspace_setup: ['Workspace setup', 'This workspace may need repair', 'Run setup or install the missing dependency, then try again'],
  sandbox_approval: ['Sandbox or approval', 'This action requires approval', 'Request approval for the blocked operation or use a supported non-escalated path'],
  quota_rate_limit: ['Quota or rate limit', 'This may be a usage limit or rate limit', 'Wait for the limit window to reset, reduce request volume, or check usage limits for this workspace'],
  unknown: ['Cause unknown', 'An error was recorded, but the available details don’t identify its cause', 'Copy diagnostic details if this keeps happening', 'Unknown'],
};

// Guided diagnostics dialog for a failed turn: category, one-sentence cause, next step, evidence (the CLI's error code
// and user-visible message), timestamp, agent session, turn id, and "Copy diagnostic details". Everything comes from
// the recorded turn end; nothing is queried from external services.
export function diagnosticsNode(view, turn, chat) {
const { make, button } = view;
  const error = turn.end.error;
  const [category, summary, step, handoffCategory = category] = DIAGNOSIS[error.diagnosis] || DIAGNOSIS.unknown;
  const at = String(turn.end.at || '').replace('T', ' ').replace(/(?:\.\d+)?Z$/, '');
  const session = chat?.agents?.[turn.agent]?.session || 'Unavailable';
  const evidence = `${error.code ? `${error.code}; user-visible error` : 'User-visible error'}: ${error.message}`;
  const panel = make('div', 'diagnostics');
  const head = make('p', 'diagnostics-summary');
  head.append(make('span', 'diagnostics-category', category), ` · ${summary}`);
  const facts = make('dl', 'diagnostics-facts');
  for (const [term, value] of [['Next step', step], ['Evidence checked', evidence], ['Occurred at (UTC)', at || 'Unavailable'], ['Chat/session ID', session], ['Turn ID', turn.id]]) {
    facts.append(make('dt', '', term), make('dd', '', value));
  }
  const stripUrlQueries = text => String(text ?? '')
    .replace(/(?:\b(?:https?|wss?|poly):\/\/[^\s"'<>?#]+|(?<![\w/:])\/api\/[^\s"'<>?#]*)\?[^\s"'<>#]*/gi, match => {
      const tail = /[.,;:!?)}\]]+$/.exec(match)?.[0] || '';
      return `${match.slice(0, match.indexOf('?'))}${tail}`;
    })
    .replace(/([?&]token=)[^&\s"'<>#)]+/gi, (match, prefix) => {
      const tail = /[.,;:!?}\]]+$/.exec(match)?.[0] || '';
      return `${prefix}[redacted]${tail}`;
    });
  const handoff = [
    'Diagnostic handoff', `Diagnostic category: ${handoffCategory}`, `Chat/session ID: ${session}`, `Turn ID: ${turn.id}`,
    `Timestamp (UTC): ${at || 'Unavailable'}`, 'Error details:', ...(error.code ? [`- ${error.code}`] : []),
    `- User-visible error: ${stripUrlQueries(error.message)}`, `Recommended next step: ${step}`,
  ].join('\n');
  const copy = button('btn btn-small', 'Copy diagnostic details', async () => {
    try { await navigator.clipboard.writeText(handoff); view.announce('Copied'); }
    catch (failure) { view.fail(failure); }
  });
  panel.append(head, facts, copy);
  return panel;
}

// Open a conversation image in its own tab, sharing the Files image stage (`workbench.js` `createImageStage`): native
// scrollable zoom (25%–1600%), click-and-drag pan when overflowing, pinch/Ctrl+wheel zoom, double-click Fit ↔ 100%/200%,
// arrow-key pan, ⌃=/⌃-/⌃0 keyboard zoom, dimensions in the footer, and Copy image. `shown`: the image's bytes the chat
// already has (a `Blob`, `conversation.js` `fetchImage`), shown rather than read again, behind an object address of the
// tab's own that goes when the tab does; the tab is still its `address`'s (dragged out, it carries that), and opened
// again reads that.
export function openConversationImage(view, address, title, shown = null) {
  const { poly, make, button, svg } = view;
  const id = `conversation-image:${address}`;
  const reopen = () => { openConversationImage(view, address, title); return id; };
  let stage = null;
  let stageBody = null;
  let stageImage = null;
  const copy = async () => {
    try {
      await copyImage(stageImage);
      view.announce('Copied image');
    } catch (error) { view.fail(error); }
  };
  poly.tabs.open({
    id, kind: 'file', title, reopen,
    focus: () => stageBody?.focus({ preventScroll: true }),
    menu: () => [{ label: 'Copy image', disabled: !stage?.state().loaded, run: copy }],
    mount(host) {
      const box = make('div', 'wb-doc');
      const body = make('div', 'wb-doc-body wb-doc-picture');
      const image = make('img', 'wb-image');
      image.alt = title;
      const foot = make('div', 'wb-foot');
      const facts = make('span', 'wb-foot-facts');
      stageBody = body;
      stageImage = image;

      const zoomOut = button('icon-btn', '', () => stage?.step(-1));
      zoomOut.title = 'Zoom out (⌃-)';
      zoomOut.setAttribute('aria-label', 'Zoom out');
      zoomOut.append(svg('minus'));

      const zoomPct = button('wb-link wb-zoom-badge', 'Fit', () => stage?.toggleActual());
      zoomPct.title = 'Toggle 100% / Fit';

      const zoomIn = button('icon-btn', '', () => stage?.step(1));
      zoomIn.title = 'Zoom in (⌃=)';
      zoomIn.setAttribute('aria-label', 'Zoom in');
      zoomIn.append(svg('plus'));

      const fitBtn = button('wb-link wb-zoom-fit', 'Fit', () => stage?.fit());
      fitBtn.title = 'Fit image to tab (⌃0)';
      fitBtn.setAttribute('aria-pressed', 'true');

      const zoomBar = make('div', 'wb-zoom-ctl');
      zoomBar.setAttribute('role', 'group');
      zoomBar.setAttribute('aria-label', 'Image zoom');
      zoomBar.append(zoomOut, zoomPct, zoomIn, fitBtn);

      const syncControls = state => {
        zoomOut.disabled = !state.canZoomOut;
        zoomIn.disabled = !state.canZoomIn;
        zoomPct.disabled = !state.loaded;
        fitBtn.disabled = !state.loaded;
        zoomPct.textContent = state.loaded ? `${state.pct}%` : 'Fit';
        zoomPct.setAttribute('aria-label', state.loaded ? `Toggle 100% or Fit, now ${state.pct}%` : 'Toggle 100% / Fit');
        fitBtn.setAttribute('aria-pressed', String(!state.loaded || state.mode === 'fit'));
      };

      const more = button('icon-btn', '', () => poly.ui.menu(more, [{ label: 'Copy image', disabled: !stage?.state().loaded, run: copy }]));
      more.title = 'More';
      more.setAttribute('aria-label', 'More');
      more.append(svg('more'));

      image.addEventListener('load', () => {
        facts.textContent = `${image.naturalWidth} × ${image.naturalHeight}`;
      });
      image.addEventListener('error', () => {
        facts.textContent = '';
        body.replaceChildren(make('p', 'wb-held', 'Image failed to load'));
      });

      body.append(image);
      foot.append(facts, zoomBar, more);
      box.append(body, foot);
      host.append(box);

      stage = createImageStage(body, image, { onChange: syncControls });
      const unzoom = registerZoomTarget(poly, id, box, step => stage.step(step));
      const own = shown ? URL.createObjectURL(shown) : null;
      if (own) {
        image.addEventListener('dragstart', event => {
          const original = new URL(address, document.baseURI).href;
          event.dataTransfer?.setData('text/uri-list', original);
          event.dataTransfer?.setData('text/plain', original);
        });
      }
      image.src = own || address;

      return () => {
        if (own) URL.revokeObjectURL(own);
        unzoom();
        stage?.dispose();
        stage = null;
        stageBody = null;
        stageImage = null;
        box.remove();
      };
    },
  });
}

async function fetchConversationRecords(view, id) {
  const records = [];
  let after = 0;
  for (;;) {
    const page = await view.poly.get(`${view.chatPath(id)}?after=${after}&limit=1000`);
    records.push(...page.records);
    if (!page.more) break;
    const next = page.records.at(-1)?.seq;
    if (!(next > after)) throw new Error('Could not read the complete conversation.');
    after = next;
  }
  return records;
}
const escapeSummary = text => String(text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\s+/g, ' ').trim();
function fencedBlock(text, lang = '') {
  const body = String(text || '').replace(/\r\n?/g, '\n').trimEnd();
  let ticks = '```';
  while (body.includes(ticks)) ticks += '`';
  return `${ticks}${lang}\n${body}\n${ticks}`;
}
function formatMessageRecord(view, id, record) {
  const heading = record.from ? record.from.name : record.role === 'user' ? 'You' : record.role === 'assistant' || (record.images?.length && record.generated) ? view.agentName(record.agent) : record.role;
  return [
    `## ${heading}`,
    record.from?.text ?? record.text,
    ...(record.images || []).map(file => `![${file}](attachments/${id}/${file})`),
  ].filter(Boolean).join('\n\n');
}
function formatStepRecord(step, stepView) {
  if (step.kind === 'plan' && Array.isArray(step.steps) && step.steps.length) {
    const done = step.steps.filter(item => item.status === 'done').length;
    const rows = step.steps.map(item => `- [${item.status === 'done' ? 'x' : ' '}] ${item.text}`);
    return `<details>\n<summary>Tasks (${done}/${step.steps.length})</summary>\n\n${rows.join('\n')}\n\n</details>`;
  }
  const shown = stepView ? stepView(step) : null;
  if (!shown || shown.skip) return null;
  if (shown.thought) {
    const body = String(shown.output || '').trim();
    if (!body) return null;
    const quoted = body.split('\n').map(line => (line ? `> ${line}` : '>')).join('\n');
    return `<details>\n<summary>${escapeSummary(shown.verb || 'Thought')}</summary>\n\n${quoted}\n\n</details>`;
  }
  const header = [shown.verb, shown.detail, shown.state ? `(${shown.state})` : '', shown.duration ? `[${shown.duration}]` : ''].filter(Boolean).join(' ');
  const output = String(shown.output || '').trim();
  if (output) {
    const lang = shown.diff ? 'diff' : shown.cmd ? 'sh' : '';
    return `<details>\n<summary>${escapeSummary(header || shown.verb || 'Step')}</summary>\n\n${fencedBlock(output, lang)}\n\n</details>`;
  }
  const files = shown.files?.length ? ` ${shown.files.map(file => `\`${file.path}\``).join(', ')}` : '';
  return `> **${shown.verb || 'Step'}**${shown.detail ? ` ${shown.detail}` : files}${shown.state ? ` (${shown.state})` : ''}`;
}
function formatAnswerRecord(record) {
  const parts = [];
  if (typeof record.choice === 'string' && record.choice) parts.push(record.choice);
  if (typeof record.note === 'string' && record.note.trim()) parts.push(record.note.trim());
  if (Array.isArray(record.answers)) {
    const flat = record.answers.flat().filter(Boolean).join(', ');
    if (flat) parts.push(flat);
  }
  if (!parts.length && typeof record.allow === 'boolean') parts.push(record.allow ? 'Allowed' : 'Denied');
  return parts.length ? `> **Response:** ${parts.join(' — ')}` : null;
}
function formatConversationMarkdown(view, id, records, turnsOf, { full = false, stepView = null } = {}) {
  const targetChat = id === view.poly.state.chatId ? view.chat() : null;
  const entries = turnsOf(records, targetChat);
  if (!full) {
    // The messages as the conversation draws them (`turnsOf`): no hook runs (a turn's fold), a generated image as its
    // agent's (the turn's images).
    const drawn = entries.flatMap(entry => (entry.loose ? [entry.loose] : [entry.prompt, ...entry.items, ...(entry.generated || [])]));
    return drawn.filter(record => record?.type === 'message').map(record => formatMessageRecord(view, id, record)).join('\n\n');
  }
  const blocks = [];
  for (const entry of entries) {
    const items = entry.loose ? [entry.loose] : [entry.prompt, ...entry.items, ...(entry.generated || [])];
    for (const record of items) {
      if (!record) continue;
      if (record.type === 'message') blocks.push(formatMessageRecord(view, id, record));
      else if (record.type === 'step') {
        const formatted = formatStepRecord(record, stepView);
        if (formatted) blocks.push(formatted);
      } else if (record.type === 'answer') {
        const formatted = formatAnswerRecord(record);
        if (formatted) blocks.push(formatted);
      }
    }
  }
  return blocks.join('\n\n');
}
function markdownFileName(view, id, full) {
  const sideTitle = (view.poly.state.projects || []).flatMap(p => p.sides || []).find(s => s.id === id)?.title;
  const raw = shell.chatSummary(id)?.title || sideTitle || (view.chat()?.id === id ? view.chat()?.title : '') || 'chat';
  const clean = String(raw)
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/^\.+|\.+$/g, '')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return `${clean || 'chat'}${full ? '-transcript' : ''}.md`;
}

export async function copyMarkdown(view, id, turnsOf, options = {}) {
  try {
    const records = await fetchConversationRecords(view, id);
    const text = formatConversationMarkdown(view, id, records, turnsOf, options);
    await navigator.clipboard.writeText(text);
    view.announce(options.full ? 'Copied full transcript as Markdown' : 'Copied conversation as Markdown');
  } catch (error) { view.fail(error); }
}

export async function downloadMarkdown(view, id, turnsOf, options = {}) {
  const { poly } = view;
  const full = Boolean(options.full);
  try {
    const records = await fetchConversationRecords(view, id);
    const text = formatConversationMarkdown(view, id, records, turnsOf, options);
    const filename = markdownFileName(view, id, full);
    if (poly.app.native && window.webkit?.messageHandlers?.taskServices) {
      const saved = await taskNative('savePlan', {
        text,
        name: filename,
        title: full ? 'Download Full Transcript' : 'Download Chat as Markdown',
      });
      if (!saved) return false;
      view.announce(full ? 'Saved full transcript as Markdown' : 'Saved conversation as Markdown');
      return true;
    }
    const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
    const link = view.make('a');
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    view.announce(full ? 'Downloaded full transcript as Markdown' : 'Downloaded conversation as Markdown');
    return true;
  } catch (error) { view.fail(error); return false; }
}

// Hook runs for an ended turn appear as an icon in the turn's message actions (the prompt's, or the reply's when there
// is no prompt), highlighted in the warning colour if any run blocked or failed (`conversation.js`, `drawTurn`).
// Clicking it opens the "Hook stats" dialog showing counts (ran, blocked, failed) and run history (status, event, source,
// and expandable output; runs that completed with no output are not expandable). Claude Code runs have no source.
const RUN_STATUS = { completed: 'Completed', success: 'Completed', blocked: 'Blocked', failed: 'Failed', error: 'Failed', stopped: 'Stopped', cancelled: 'Stopped' };
const RUN_SOURCE = { admin: 'Admin', user: 'User', project: 'Project', plugin: 'Plugin', sessionFlags: 'Session' };
export function hookStats(view, runs) {
  const { make, svg } = view;
  const status = run => RUN_STATUS[run.status] || 'Unknown';
  const count = word => runs.filter(run => status(run) === word).length;
  const body = make('div', 'dialog-scroll hook-stats');
  const counts = make('dl', 'hook-counts');
  for (const [term, value] of [['Runs', runs.length], ['Blocked', count('Blocked')], ['Failed', count('Failed')]]) counts.append(make('dt', '', term), make('dd', '', value.toLocaleString()));
  const list = make('ul', 'hook-runs');
  for (const run of runs) {
    const word = status(run);
    // A Codex entry is kept as "{kind}: {text}" (`src/final-conversation/hooks.ts`); its kind is said in the app's word.
    const output = (run.output || '').replace(/^(warning|feedback|error|stop): /gm, (_, kind) => `${{ warning: 'Message', feedback: 'Feedback', error: 'Error', stop: 'Stop reason' }[kind]}: `);
    const said = output || (word === 'Completed' ? '' : word === 'Blocked' ? 'The hook did not provide a reason' : word === 'Failed' ? 'The hook did not provide error details' : 'The hook did not provide a stop reason');
    const head = make('span', 'hook-run');
    head.append(said ? svg('chevron-right') : make('span'), make('span', `hook-run-status${word === 'Blocked' || word === 'Failed' ? ' warn' : ''}`, word),
      make('span', '', run.event ? run.event[0].toUpperCase() + run.event.slice(1) : ''), make('span', 'hook-run-source', run.source ? RUN_SOURCE[run.source] || 'Unknown' : ''));
    const item = make('li');
    if (said) {
      const details = make('details');
      const summary = make('summary');
      summary.append(head);
      details.append(summary, make('p', 'hook-run-output', said));
      item.append(details);
    } else item.append(head);
    list.append(item);
  }
  body.append(counts, make('p', 'hook-stats-label', 'Run history'), list);
  return shell.dialog({ title: 'Hook stats', body, submit: 'Done', cancel: null, className: 'dialog-wide' });
}

// Empty chat heading ("What should we build in {project}?"): searchable, machine-grouped project picker popover with
// duplicate-name path disambiguation, preserving each project's sidebar icon and order. Choosing a project opens a new
// chat in it and carries the composer's draft and selections along (`composer.js`, `moveChat`).
let openProjectPicker = null;
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || !openProjectPicker?.popup?.isConnected) return;
  event.preventDefault();
  event.stopPropagation();
  openProjectPicker.popup.hidePopover();
}, true);
document.addEventListener('pointerdown', event => {
  if (!openProjectPicker?.popup?.isConnected) return;
  if (openProjectPicker.popup.contains(event.target) || openProjectPicker.anchor?.contains?.(event.target)) return;
  openProjectPicker.popup.hidePopover();
}, true);

function shortFolder(raw, name) {
  const clean = String(raw || '').replace(/\/+$/, '').replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~');
  if (!clean) return '';
  const parts = clean.split('/');
  const parent = parts.length > 1 && parts[parts.length - 1].toLowerCase() === String(name || '').toLowerCase()
    ? parts.slice(0, -1).join('/') || '/'
    : clean;
  if (parent.length <= 38) return parent;
  const segments = parent.split('/').filter(Boolean);
  if (segments.length <= 2) return parent;
  const prefix = parent.startsWith('~') ? '~/' : '/';
  return `${prefix}…/${segments.slice(-2).join('/')}`;
}

function projectMatchScore(project, query, machine) {
  const name = String(project.name || '').toLowerCase();
  const path = String(project.path || '').toLowerCase();
  const host = String(machine || 'this mac local').toLowerCase();
  const extra = project.standalone ? 'general no project standalone home ~' : '';
  const at = name.indexOf(query);
  if (at === 0) return { score: 900 - name.length * 0.2, pathHit: false };
  if (at > 0) {
    const boundary = /[^a-z0-9]/i.test(name[at - 1] || '');
    return { score: (boundary ? 780 : 700) - name.length * 0.2, pathHit: false };
  }
  let cursor = 0;
  let subseq = true;
  for (const ch of query) {
    const found = name.indexOf(ch, cursor);
    if (found === -1) { subseq = false; break; }
    cursor = found + 1;
  }
  if (subseq) return { score: 420 - name.length * 0.2, pathHit: false };
  if (extra && extra.includes(query)) return { score: 380, pathHit: false };
  if (path.includes(query)) return { score: 260, pathHit: true };
  if (host.includes(query)) return { score: 200, pathHit: false };
  return null;
}

export function chooseProject(view, anchor) {
  if (openProjectPicker?.anchor === anchor && openProjectPicker.popup?.isConnected) {
    openProjectPicker.popup.hidePopover();
    return;
  }
  if (openProjectPicker?.popup?.isConnected) openProjectPicker.popup.hidePopover();

  const { poly } = view;
  const { el, icon, place } = poly.ui;
  const current = poly.state.project?.id || null;
  const rawProjects = shell.ordered(poly.state.projects);
  // Always surface General (No project · ~) right at the top of the project picker so starting a projectless
  // chat is 1 click away even before any standalone chat exists.
  const existingGeneral = rawProjects.find(project => project.standalone && !project.connection);
  const customGeneralFolder = poly.state.settings?.projectlessFolder || '';
  const generalEntry = existingGeneral || {
    id: 'standalone-local',
    name: 'General',
    path: customGeneralFolder || '~',
    standalone: true,
    available: true,
    connection: null,
    virtualStandalone: true,
  };
  const projects = [generalEntry, ...rawProjects.filter(project => project !== existingGeneral)];
  const connections = poly.state.connections || [];
  const connectedMachines = connections.filter(connection => connection.state === 'connected');
  const hasRemote = projects.some(project => Boolean(project.connection));
  const adding = run => () => Promise.resolve(view.composer.moveChat(run)).catch(error => view.fail(error));

  const popup = el('div', { class: 'project-picker', role: 'dialog', 'aria-label': 'Choose project', popover: 'manual' });
  const searchIcon = icon('search');
  const search = el('input', {
    class: 'project-picker-search', type: 'search', placeholder: 'Search projects',
    autocomplete: 'off', 'aria-label': 'Search projects',
  });
  search.spellcheck = false;
  const searchWrap = el('div', { class: 'project-picker-head' }, el('div', { class: 'project-picker-field' }, searchIcon, search));
  const list = el('div', { class: 'project-picker-list', role: 'listbox', 'aria-label': 'Projects' });
  const foot = el('div', { class: 'project-picker-foot' });

  let query = '';
  let activeId = null;
  let rows = [];

  const isDisabled = project => project.available === false || notConnected(project);
  const close = () => { if (popup.isConnected) popup.hidePopover(); };
  const pickProject = project => {
    if (!project || isDisabled(project)) return;
    close();
    if (project.standalone && !project.connection) {
      if (project.id === current && !project.virtualStandalone) return;
      adding(() => newStandaloneChat())();
      return;
    }
    adding(() => (project.id === current ? null : poly.newChat(project.id)))();
  };

  function sizeAndPlace() {
    if (anchor instanceof Element) {
      const at = anchor.getBoundingClientRect();
      const below = innerHeight - at.bottom - 12;
      const above = at.top - 12;
      const space = below >= 240 || below >= above ? below : above;
      const chrome = searchWrap.offsetHeight + foot.offsetHeight + 12;
      list.style.maxHeight = `${Math.max(120, Math.min(340, space - chrome))}px`;
    }
    place(popup, anchor);
  }

  function updateActive(id, scroll = false) {
    activeId = id;
    for (const entry of rows) {
      const armed = entry.project.id === activeId;
      entry.button.classList.toggle('active', armed);
      entry.button.setAttribute('aria-selected', String(armed));
      if (armed && scroll) entry.button.scrollIntoView({ block: 'nearest' });
    }
  }

  function buildSections() {
    const trimmed = query.trim().toLowerCase();
    if (trimmed) {
      const hits = [];
      projects.forEach((project, order) => {
        const machine = project.connection ? machineName(project.connection) : '';
        const match = projectMatchScore(project, trimmed, machine);
        if (match) hits.push({ project, order, score: match.score, pathHit: match.pathHit });
      });
      hits.sort((a, b) => b.score - a.score || a.order - b.order);
      return [{ key: 'results', heading: null, connectionId: null, items: hits }];
    }
    if (!hasRemote) {
      return [{ key: 'local', heading: null, connectionId: null, items: projects.map(project => ({ project, pathHit: false })) }];
    }
    const local = projects.filter(project => !project.connection);
    const byRemote = new Map();
    for (const connection of connections) byRemote.set(connection.id, []);
    for (const project of projects) {
      if (!project.connection) continue;
      if (!byRemote.has(project.connection)) byRemote.set(project.connection, []);
      byRemote.get(project.connection).push(project);
    }
    const sections = [];
    if (local.length) sections.push({ key: 'local', heading: 'This Mac', connectionId: null, items: local.map(project => ({ project, pathHit: false })) });
    for (const [id, group] of byRemote) {
      if (!group.length) continue;
      sections.push({ key: `remote:${id}`, heading: machineName(id), connectionId: id, items: group.map(project => ({ project, pathHit: false })) });
    }
    return sections;
  }

  function drawList() {
    const sections = buildSections();
    const trimmed = query.trim();
    const nodes = [];
    rows = [];

    // Ambiguous names in a section (e.g. two identically named repos on a remote host) or across search results show their short folder.
    let sectionIndex = 0;
    for (const section of sections) {
      if (!section.items.length) continue;
      if (section.heading) {
        if (sectionIndex > 0) nodes.push(el('div', { class: 'project-picker-sep', role: 'separator' }));
        const connection = section.connectionId ? connectionOf(section.connectionId) : null;
        const status = connection && connection.state !== 'connected' ? machineState(connection) : null;
        nodes.push(el('div', { class: 'project-picker-section', role: 'presentation' },
          section.connectionId ? connectionMark(section.connectionId) : null,
          el('span', { class: 'project-picker-section-name' }, section.heading),
          status ? el('span', { class: `project-picker-section-state tone-${status.tone}` }, status.word) : null));
      }
      sectionIndex += 1;
      const counts = new Map();
      for (const item of section.items) {
        const key = String(item.project.name || '').toLowerCase();
        counts.set(key, (counts.get(key) || 0) + 1);
      }
      for (const item of section.items) {
        const { project, pathHit } = item;
        const disabled = isDisabled(project);
        const isCurrent = project.id === current;
        const ambiguous = (counts.get(String(project.name || '').toLowerCase()) || 0) > 1;
        const short = shortFolder(project.path, project.name);
        const sub = project.standalone
          ? `No project · ${customGeneralFolder || '~'}`
          : project.available === false
            ? (short ? `Folder missing · ${short}` : 'Folder missing')
            : (ambiguous || pathHit) && short ? short : null;
        const glyph = project.standalone ? icon('chat') : project.available === false ? icon('warning') : projectMark(project);
        const tooltip = project.standalone
          ? `General chat (No project · ${customGeneralFolder || '~'})`
          : project.available === false
            ? `Folder missing: ${folderWords(project, project.path)}`
            : notConnected(project)
              ? `${machineName(project.connection)} · ${machineState(connectionOf(project.connection)).word} — ${project.path}`
              : folderWords(project, project.path);
        const endParts = [];
        if (trimmed && project.connection) {
          endParts.push(el('span', { class: 'project-picker-host' }, connectionMark(project.connection), machineName(project.connection)));
        }
        if (isCurrent) endParts.push(el('span', { class: 'project-picker-check', 'aria-hidden': 'true' }, icon('check')));

        const row = el('button', {
          type: 'button',
          class: `project-picker-row${project.available === false ? ' missing' : ''}`,
          role: 'option',
          'aria-selected': 'false',
          'data-current': isCurrent ? 'true' : null,
          disabled,
          title: tooltip,
          onpointerenter: () => { if (!disabled) updateActive(project.id); },
          onclick: () => pickProject(project),
        },
        el('span', { class: 'project-picker-icon', 'aria-hidden': 'true' }, glyph),
        el('span', { class: 'project-picker-text' },
          el('span', { class: 'project-picker-name' }, project.name),
          sub ? el('span', { class: 'project-picker-path' }, sub) : null),
        endParts.length ? el('span', { class: 'project-picker-end' }, ...endParts) : null);

        rows.push({ project, button: row, disabled });
        nodes.push(row);
      }
    }

    if (!rows.length) {
      nodes.push(el('p', { class: 'project-picker-empty' }, trimmed ? 'No projects found' : 'No projects yet'));
    }
    list.replaceChildren(...nodes);

    const enabled = rows.filter(entry => !entry.disabled);
    const keep = enabled.find(entry => entry.project.id === activeId)?.project.id;
    const preferred = !trimmed ? enabled.find(entry => entry.project.id === current)?.project.id : null;
    updateActive(keep || preferred || enabled[0]?.project.id || null, false);
  }

  // Open Folder… and New Project… at its foot, as Codex's composer has them: on this Mac at once while no machine is
  // connected, else each asks which machine (this Mac first) in a menu where the row stood.
  function drawFooter() {
    const row = (glyph, label, run) => el('button', {
      type: 'button', class: 'project-picker-add', 'aria-haspopup': connectedMachines.length ? 'menu' : null,
      onclick: event => {
        if (!connectedMachines.length) { close(); adding(() => run(null))(); return; }
        const at = event.currentTarget.getBoundingClientRect();
        close();
        poly.ui.menu({ x: at.left, y: at.top }, [
          { label: 'This Mac', mark: localMark(), run: () => adding(() => run(null))() },
          ...connectedMachines.map(connection => ({ label: connection.name, mark: connectionMark(connection.id), run: () => adding(() => run(connection.id))() })),
        ]);
      },
    }, el('span', { class: 'project-picker-icon', 'aria-hidden': 'true' }, icon(glyph)), el('span', { class: 'project-picker-name' }, label));
    foot.replaceChildren(row('folder', 'Open Folder…', openFolder), row('plus', 'New Project…', newProject));
  }

  search.addEventListener('input', () => {
    query = search.value;
    activeId = null;
    drawList();
  });
  popup.addEventListener('keydown', event => {
    const enabled = rows.filter(entry => !entry.disabled);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!enabled.length) return;
      event.preventDefault();
      const index = enabled.findIndex(entry => entry.project.id === activeId);
      const next = index === -1
        ? (event.key === 'ArrowDown' ? 0 : enabled.length - 1)
        : (index + (event.key === 'ArrowDown' ? 1 : -1) + enabled.length) % enabled.length;
      updateActive(enabled[next].project.id, true);
    } else if (event.key === 'Enter' && document.activeElement === search) {
      const target = enabled.find(entry => entry.project.id === activeId) || enabled[0];
      if (!target) return;
      event.preventDefault();
      pickProject(target.project);
    }
  });

  popup.addEventListener('toggle', event => {
    if (event.newState !== 'closed') return;
    if (anchor instanceof Element) anchor.setAttribute('aria-expanded', 'false');
    if (anchor instanceof Element && (popup.contains(document.activeElement) || document.activeElement === document.body)) {
      anchor.focus({ preventScroll: true });
    }
    popup.remove();
    if (openProjectPicker?.popup === popup) openProjectPicker = null;
  });

  drawList();
  drawFooter();
  popup.append(searchWrap, list, foot);

  const from = anchor instanceof Element ? anchor : anchor?.target instanceof Element ? anchor.target : null;
  let modal = null;
  try { modal = from?.closest('dialog:modal') || null; } catch { modal = from?.closest('dialog[open]') || null; }
  (modal || document.body).append(popup);
  popup.showPopover();
  openProjectPicker = { popup, anchor };
  if (anchor instanceof Element) anchor.setAttribute('aria-expanded', 'true');
  sizeAndPlace();
  const currentRow = rows.find(entry => entry.project.id === current);
  if (currentRow) currentRow.button.scrollIntoView({ block: 'nearest' });
  search.focus({ preventScroll: true });
}

// Auto-fix: opens a new chat for the project in a fresh worktree without running the setup script
// (`CreateChatOptions.noSetup`), pre-filled with a repair request draft in the message box (`conversation.js`,
// `autoFix`): instructions, the project's setup script (from `projects.json`), the failure summary, and the tail of the
// chat's "Setup" terminal (`GET /api/terminals/:id`), with ANSI escape sequences stripped (`ansi-regex` 6.1 pattern),
// carriage-return rewrites resolved, and truncated to the last 20,000 characters to stay well within message size
// limits. If the setup tab is unavailable (closed or from before a restart), no terminal output is attached. The failed
// chat stays untouched, and nothing is sent to a model until the user submits the draft.
const ESCAPES = /[\u001b\u009b][[\]()#;?]*(?:(?:(?:(?:;[-a-zA-Z\d\/#&.:=?%@~_]+)*|[a-zA-Z\d]+(?:;[-a-zA-Z\d\/#&.:=?%@~_]*)*)?(?:\u0007|\u001b\\|\u009c))|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g;
export function plainOutput(data) {
  const text = String(data || '').replace(ESCAPES, '').replace(/\r+\n/g, '\n').split('\n')
    .map(line => line.slice(line.lastIndexOf('\r') + 1)).join('\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').trimEnd();
  return text.length > 20000 ? text.slice(Math.max(text.length - 20000, text.indexOf('\n', text.length - 20000) + 1)) : text;
}
// The first paragraph uses the user's `fix-setup` prompt configured in Settings › Prompts for `agent` (their skill
// command if enabled, otherwise their custom text), falling back to this default text; failure details follow below.
const REPAIR_WORDS = "This project's setup script failed when a worktree was made for it. Find out why and fix it here: this worktree was made without running the script, and paths in the script's output are the failed worktree's.";
export const repairPrompt = (script, error, output, agent = null) => [
  poly.prompts?.message?.('fix-setup', agent, REPAIR_WORDS) ?? REPAIR_WORDS,
  script.trim() && `Setup script:\n\`\`\`sh\n${script.trimEnd()}\n\`\`\``,
  error && `Error: ${error}`,
  output && `Output:\n\`\`\`text\n${output}\n\`\`\``,
].filter(Boolean).join('\n\n');
